/**
 * RED-321: Anthropic Messages API provider.
 *
 * Builds /v1/messages requests and normalizes responses into the same shape
 * the oMLX/Ollama paths produce. Runner wires these helpers with fetch +
 * error handling; this module is pure so it's unit-testable without network.
 *
 * Anthropic's API differs from OpenAI/oMLX in four ways the runner cares about:
 *   1. System prompt is top-level `system`, not a message role.
 *   2. Assistant output is a `content[]` array of typed blocks — `text` blocks
 *      for prose, `tool_use` blocks for function calls. We flatten text blocks
 *      into a single string and translate tool_use → the runner's ToolCallMessage.
 *   3. Tool results go back as a user message with `content: [{type:'tool_result',
 *      tool_use_id, content}]`, not `{role:'tool', tool_call_id, content}`.
 *   4. Prompt caching — opt-in per-block via `cache_control: {type:'ephemeral'}`.
 *      We enable it by default on the system block and the last tool (which
 *      caches the whole tools array up to that point). Anthropic allows four
 *      breakpoints total. #228 pins the agentic (tools-path) allocation at
 *      exactly four: system + tools[last] + the user-prompt prefix + the
 *      AUTOMATIC breakpoint, which is a top-level `cache_control` field the
 *      API advances through the transcript on its own. A fifth explicit
 *      marker is an HTTP 400, so the redundant last-document marker is
 *      suppressed on that path — see `suppressDocumentMarker` below.
 *
 * Token usage is `{input_tokens, output_tokens}` plus optional
 * `cache_creation_input_tokens` / `cache_read_input_tokens`. We map the core
 * counts into the runner's `{prompt,completion,total}_tokens` shape and
 * preserve cache stats as optional fields on the same usage object.
 */

import { ProviderConnectionError, ProviderStreamFormatError } from './types.js';

type Message = { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string };
type TokenUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

// RED-323 native document input. Mirrors the shape in documents.ts; the
// provider module deliberately restates the type to keep it a leaf-level
// dependency (unit tests don't need to pull in the whole documents module).
type AnthropicDocumentBlock = {
  key: string;
  kind: 'base64_pdf' | 'base64_image';
  data: string;
  media_type: string;
};

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicMessagesResult = {
  message: {
    content: string | null;
    tool_calls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
  };
  usage?: TokenUsage;
  stop_reason?: string;
};

export type AnthropicMessagesRequestOpts = {
  model: string;           // just the model name, no "anthropic:" prefix
  messages: Message[];     // includes system + user + assistant (with tool_calls) + tool (results)
  tools?: any[];           // OpenAI-format tool definitions; translated to Anthropic shape
  max_tokens?: number;
  temperature?: number;
  /** RED-325: `effort` is the replacement control for models that dropped
   *  sampling params (Opus 4.7+, Fable 5, Mythos 5). Sent alongside
   *  `thinking: { type: 'adaptive' }`. Must NOT be sent to models that
   *  still accept `temperature` — the two are mutually exclusive. */
  effort?: EffortLevel;
  cache?: boolean;         // default true — apply cache_control to system block + last tool + last document
  documents?: AnthropicDocumentBlock[];  // RED-323: emitted as content blocks on the FIRST user message
  /** Shared payload emitted as a cache_control:ephemeral text block ahead
   *  of the first user message's content (4th breakpoint: system + last
   *  tool + last document + this). Below MIN_USER_CACHE_CHARS the marker
   *  would be a no-op so the prefix is inlined as
   *  `<prefix>\n\n<user content>` instead. Cache-disabled callers never
   *  reach this — the runner concatenates upstream. */
  cacheUserPrefix?: string;
  /** `'none'` sends `tool_choice: {type: 'none'}` with the tools, so the
   *  tools block stays in the cached prefix on a turn that may not call a
   *  tool. Ignored when no tools are sent. */
  toolChoice?: 'none';
};

// Cache-floor threshold for the user-prompt prefix. Anthropic's minimum
// cacheable prefix is 1024 tokens (Sonnet/Haiku) — ~4 chars/token gives a
// conservative client-side gate so we don't ship a cache marker the
// server would silently refuse.
export const MIN_USER_CACHE_CHARS = 4096;

/**
 * Returns true for Anthropic model ids that accept sampling parameters
 * (temperature, top_p, top_k). Newer models (Opus 4.7+, Fable 5, Mythos 5)
 * removed these fields entirely — sending them produces HTTP 400.
 *
 * Accept-list rather than deny-list: an unknown/future model id falls through
 * to `false` and the parameter is omitted, which is always safe. The model
 * uses its own default sampling; we never 400.
 *
 * Model ids arrive as bare wire names with no "anthropic:" prefix
 * (e.g. "claude-sonnet-4-6", "claude-haiku-4-5-20251001").
 */
const TEMPERATURE_ACCEPT_PREFIXES = [
  'claude-3',         // claude-3-opus-*, claude-3-sonnet-*, claude-3-haiku-*, claude-3-5-*
  'claude-opus-4-6',  // NOT claude-opus-4-7, claude-opus-4-8
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
];

export function acceptsSamplingParams(model: string): boolean {
  return TEMPERATURE_ACCEPT_PREFIXES.some((p) => model.startsWith(p));
}

/**
 * Returns true for Anthropic model ids that use the `effort` parameter
 * instead of sampling params (temperature, top_p, top_k). These are the
 * inverse set of `acceptsSamplingParams` — Opus 4.7+, Fable 5, Mythos 5.
 *
 * On effort-models, Anthropic expects `output_config.effort` of
 * `'low'|'medium'|'high'|'xhigh'|'max'` alongside
 * `thinking: { type: 'adaptive' }` for output-steering control.
 * The two param families are mutually exclusive — never send both.
 *
 * Unknown/future models return `true` so the connector defaults to the
 * effort path (safe omission if `effort` isn't provided by the caller).
 */
export function acceptsEffortParams(model: string): boolean {
  return !acceptsSamplingParams(model);
}

/**
 * Build the request body for Anthropic's POST /v1/messages endpoint.
 *
 * Extracts the `system` message (if any) to the top-level `system` field,
 * translates assistant tool_calls → content blocks, translates tool-result
 * messages → user messages with `tool_result` content blocks, and (when
 * `cache` is not explicitly false) marks the system block + last tool as
 * `cache_control: ephemeral` so prompt caching kicks in automatically.
 */
export function buildAnthropicMessagesRequest(
  opts: AnthropicMessagesRequestOpts,
): Record<string, any> {
  const useCache = opts.cache !== false;

  // Extract system text from any message with role === 'system'.
  // We concatenate rather than taking only the first so a caller that puts
  // multiple system chunks in the message list (e.g., memory + base prompt)
  // still lands them all in the top-level system field.
  const systemParts: string[] = [];
  const conversation: Message[] = [];
  for (const m of opts.messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content);
    } else {
      conversation.push(m);
    }
  }
  const systemText = systemParts.join('\n\n');

  // #228: `tools` is only ever set by `generateWithTools` — the agentic
  // dispatch. `generateText` leaves it undefined, including on the forced
  // final turn where the agentic loop passes an EMPTY array (still the
  // tools path, still the same allocation). Everything gated on this flag
  // therefore cannot move a single byte of a `generateText` body (C-1).
  const toolsPath = opts.tools !== undefined;

  // Hoisted out of the message loop below: the document-block builder needs
  // to know whether a prefix marker is coming before it decides on its own.
  const cacheUserPrefix = opts.cacheUserPrefix;
  const userPrefixEligible =
    useCache && !!cacheUserPrefix && cacheUserPrefix.length >= MIN_USER_CACHE_CHARS;

  // DEC-003 + DEC-004 (#228). Anthropic allows FOUR cache breakpoints, and
  // the automatic (top-level) one consumes a slot: a request that already
  // carries four explicit block-level markers is answered with HTTP 400.
  // The agentic allocation is therefore exactly
  //   system + tools[last] + user-prefix + automatic = 4
  // and the document marker has to go. It is redundant anyway: blocks are
  // ordered documents-then-prefix inside the same first user message and a
  // cache region extends BACKWARD from its marker, so the documents already
  // sit inside the prefix marker's region. Suppressed only when the prefix
  // marker is actually emitted, and only on the tools path — `generateText`
  // keeps marking documents, unchanged.
  const suppressDocumentMarker = toolsPath && userPrefixEligible;

  // RED-323: document blocks go on the FIRST user-role message in the
  // ORIGINAL conversation (before tool_result turns translated into
  // role:'user'). Tracked with a flag so only the initial prompt carries
  // them; Anthropic's cache_control on the last doc block means
  // subsequent agentic turns hit cache at ~10% cost without repeating
  // the block list.
  const documents = opts.documents ?? [];
  let documentsConsumed = false;
  const buildDocumentBlocks = (): any[] => {
    if (documents.length === 0) return [];
    return documents.map((d, i) => {
      const base: any = {
        type: d.kind === 'base64_pdf' ? 'document' : 'image',
        source: {
          type: 'base64',
          media_type: d.media_type,
          data: d.data,
        },
      };
      // cache_control on the last document caches the whole document
      // block stack up through it — one-shot cache for all docs. Dropped
      // when a later prefix marker already covers them; see
      // `suppressDocumentMarker`.
      if (useCache && i === documents.length - 1 && !suppressDocumentMarker) {
        base.cache_control = { type: 'ephemeral' };
      }
      return base;
    });
  };

  // Translate the conversation into Anthropic's message + content-block shape.
  const translatedMessages: any[] = [];
  for (const m of conversation) {
    if (m.role === 'assistant') {
      // Assistant turn may be text, tool calls, or both.
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          let input: any = {};
          try {
            input = JSON.parse(tc.function.arguments);
          } catch {
            // Leave as empty object — matches how step-handlers.ts treats
            // unparseable arguments on the tool-dispatch side.
            input = {};
          }
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input,
          });
        }
      }
      // An assistant turn with no text and no tool calls is an empty message —
      // Anthropic rejects this. Callers shouldn't produce it, but skip if they do.
      if (blocks.length === 0) continue;
      translatedMessages.push({ role: 'assistant', content: blocks });
      continue;
    }

    if (m.role === 'tool') {
      // Tool-result turn. Anthropic wants this as a user-role message with a
      // tool_result content block. Multiple consecutive tool-result messages
      // would ideally be merged into a single user message with multiple blocks,
      // but the runner's loop emits one tool_call per loop iteration so this
      // is usually 1:1. Merging is a future optimization.
      translatedMessages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: m.content ?? '',
        }],
      });
      continue;
    }

    // Default: role === 'user' or any other role — pass through.
    // RED-323 + cacheUserPrefix: a first user message gets special handling
    // whenever documents OR a cacheUserPrefix are present. Both anchor on
    // the first user-role message (`documentsConsumed` gates both for the
    // same reason — they belong to the original prompt, not later
    // tool_result turns).
    const userText = m.content ?? '';
    if (
      m.role === 'user' &&
      !documentsConsumed &&
      (documents.length > 0 || cacheUserPrefix)
    ) {
      const docBlocks = documents.length > 0 ? buildDocumentBlocks() : [];
      const blocks: any[] = [...docBlocks];
      if (cacheUserPrefix) {
        if (userPrefixEligible) {
          // 4th breakpoint, prefix-first ordering so the cached region
          // extends backward through (documents +) the prefix.
          blocks.push({
            type: 'text',
            text: cacheUserPrefix,
            cache_control: { type: 'ephemeral' },
          });
          // AUD-003: omit the trailing instruction block when empty — Anthropic
          // rejects requests with empty text content blocks (HTTP 400).
          if (userText) blocks.push({ type: 'text', text: userText });
        } else {
          // Below the cache floor: skip the marker — keep prefix-first
          // order so the caller's intent (and any non-Anthropic fallback
          // ordering) stays consistent across the cached/uncached split.
          blocks.push({ type: 'text', text: `${cacheUserPrefix}\n\n${userText}` });
        }
      } else {
        blocks.push({ type: 'text', text: userText });
      }
      translatedMessages.push({ role: 'user', content: blocks });
      documentsConsumed = true;
      continue;
    }
    translatedMessages.push({
      role: m.role,
      content: m.content ?? '',
    });
  }

  // If documents OR a cacheUserPrefix were provided but no user message
  // appeared in the conversation to attach them to, that's a caller bug
  // — silently dropping a large cached payload would mask the wiring
  // mistake. Fail explicit, same rationale as the documents-orphan case.
  if (!documentsConsumed && (documents.length > 0 || opts.cacheUserPrefix)) {
    if (documents.length > 0) {
      throw new Error('Anthropic: documents provided but no user message found to attach them to');
    }
    throw new Error('Anthropic: cacheUserPrefix provided but no user message found to attach it to');
  }

  // Translate OpenAI-format tools → Anthropic format.
  //   OpenAI: {type:'function', function:{name, description, parameters}}
  //   Anthropic: {name, description, input_schema}
  // cache_control on the last tool caches the whole tools array up to and
  // including that tool — one-shot cache for the whole block.
  const translatedTools = opts.tools && opts.tools.length > 0
    ? opts.tools.map((t, i) => {
        const fn = t?.function ?? t;
        const base: any = {
          name: fn.name,
          description: fn.description ?? '',
          input_schema: fn.parameters ?? fn.input_schema ?? { type: 'object', properties: {} },
        };
        if (useCache && i === opts.tools!.length - 1) {
          base.cache_control = { type: 'ephemeral' };
        }
        return base;
      })
    : undefined;

  const body: Record<string, any> = {
    model: opts.model,
    // `max_tokens` is required on every Anthropic model — there is no
    // per-model rename. (RED-325 shipped a `max_output_tokens` alias on
    // effort-models; no such field exists, so those requests 400 on the
    // missing required `max_tokens` before anything else is looked at.)
    max_tokens: opts.max_tokens ?? 1200,
    messages: translatedMessages,
  };
  if (acceptsSamplingParams(opts.model)) {
    body.temperature = opts.temperature ?? 0.2;
  } else if (opts.effort) {
    // effort is the steering control for models that dropped sampling
    // params. It nests inside `output_config`, not at the top level, and
    // is sent with thinking: { type: 'adaptive' }. Never sent to
    // sampling-models (mutually exclusive with `temperature`).
    body.output_config = { ...(body.output_config ?? {}), effort: opts.effort };
    body.thinking = { type: "adaptive" };
  }

  if (systemText) {
    body.system = useCache
      ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
      : systemText;
  }

  if (translatedTools) {
    body.tools = translatedTools;
    // A tool_choice change keeps the tools, system and messages cache on
    // Claude Opus 5.5 (measured 2026-12-01: a `none` request and an `auto`
    // request with the same prefix read each other's 23k cached tokens).
    // Dropping the tools instead changes the first block of the prefix and
    // misses every level of the cache.
    if (opts.toolChoice === 'none') body.tool_choice = { type: 'none' };
  }

  // DEC-004 (#228): the automatic cache breakpoint. Anthropic applies it to
  // the last cacheable block and moves it forward itself as the transcript
  // grows, so each agentic turn's frozen tail is cached without any marker
  // bookkeeping here — and without the risk of a hand-placed marker falling
  // out of the 20-block lookback window on a long loop. Tools path only:
  // this field must never appear on a `generateText` body (C-1), and it is
  // pointless there anyway (nothing accumulates between calls).
  if (useCache && toolsPath) {
    body.cache_control = { type: 'ephemeral' };
  }

  return body;
}

/**
 * Normalize Anthropic's /v1/messages response into the shape the runner expects.
 *
 * Flattens text blocks into a single string (joined by '' — Anthropic rarely
 * splits prose across blocks but joining without separator matches the
 * model's intended output). Translates tool_use blocks → ToolCallMessage,
 * stringifying the `input` object since the runner's dispatch JSON.parses it.
 */
export function normalizeAnthropicMessagesResponse(
  json: any,
): AnthropicMessagesResult {
  const contentBlocks = json?.content;
  if (!Array.isArray(contentBlocks)) {
    throw new Error('Anthropic: missing content array in response');
  }

  const textParts: string[] = [];
  const toolCalls: AnthropicMessagesResult['message']['tool_calls'] = [];

  for (const block of contentBlocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string') textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? ''),
        type: 'function',
        function: {
          name: String(block.name ?? ''),
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
    // Ignore other block types (e.g., 'thinking' from extended-thinking models)
    // — they're not surfaced through the runner's current interface. If we
    // want to trace them later, add a dedicated trace step; don't leak them
    // into user-visible content.
  }

  const content = textParts.length > 0 ? textParts.join('') : null;
  const rawUsage = json?.usage;
  const usage: TokenUsage | undefined = rawUsage
    ? {
        prompt_tokens: Number(rawUsage.input_tokens ?? 0),
        completion_tokens: Number(rawUsage.output_tokens ?? 0),
        total_tokens: Number(rawUsage.input_tokens ?? 0) + Number(rawUsage.output_tokens ?? 0),
        ...(rawUsage.cache_creation_input_tokens != null
          ? { cache_creation_input_tokens: Number(rawUsage.cache_creation_input_tokens) }
          : {}),
        ...(rawUsage.cache_read_input_tokens != null
          ? { cache_read_input_tokens: Number(rawUsage.cache_read_input_tokens) }
          : {}),
      }
    : undefined;

  return {
    message: {
      content,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    },
    usage,
    stop_reason: json?.stop_reason,
  };
}


// --- #345 (part 1): Anthropic SSE streaming consumer ------------------------

/** A mid-stream `error` event from Anthropic (`type: "error"` payloads).
 *  Typed so the dispatcher's fallback classifier can tell an API-side
 *  stream failure (deterministic — retrying another candidate won't help)
 *  from a socket-level death (ProviderConnectionError — transient).
 *
 *  Deliberately deterministic even though the same upstream overload can
 *  arrive as a transient HTTP 529 on the batch path — the classification
 *  thus depends on when the failure surfaces (#357 review S3, answered):
 *  the error-event vocabulary mixes transient types (`overloaded_error`)
 *  with permanent ones (`invalid_request_error`, `authentication_error`),
 *  so a selective transient mapping would be a classification table that
 *  drifts with the upstream API — deliberately NOT built (maintainer
 *  posture: no new Anthropic-specific machinery). The dispatcher's
 *  zero-delta rule already blocks fallback where double-emission is
 *  dangerous; forgoing fallback on a zero-delta overload is an accepted
 *  trade-off, revisited only on field data. */
export class AnthropicStreamError extends Error {}

/** Emitted content-block text from a buffered (non-streamed) JSON body —
 *  the single-emission fallback path for servers that ignore `stream:`.
 *  Mirrors the batch normalizer's text-block join exactly (other block
 *  types ignored — thinking blocks stay out of user-visible content). */
function bufferedTextBlocks(json: any): string {
  if (!Array.isArray(json?.content)) return '';
  return json.content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('');
}

/**
 * Consume an Anthropic Messages response that may be SSE (`stream: true`
 * honored) or buffered JSON (server ignored the flag), emitting visible
 * text deltas to `onDelta` as they arrive. Returns the same
 * `{content: [...], usage, stop_reason}` shape the batch path produces, so
 * `normalizeAnthropicMessagesResponse` stays the single normalization
 * authority for both paths.
 *
 * Event vocabulary handled (everything else — `ping`, `message_stop`,
 * `content_block_start/stop`, `thinking_delta`, `input_json_delta`,
 * `signature_delta` — is skipped):
 *   - `message_start`   → usage baseline (`input_tokens`, cache counters)
 *   - `content_block_delta` with `delta.type === "text_delta"` → emit +
 *     accumulate `delta.text`. `thinking_delta` is deliberately NOT
 *     emitted: the batch path ignores thinking blocks ("don't leak them
 *     into user-visible content"), and reasoning capture is #346's job.
 *   - `message_delta`   → `delta.stop_reason` + cumulative
 *     `usage.output_tokens` (the final count replaces the baseline's)
 *   - `error`           → throws `AnthropicStreamError` (deterministic)
 *
 * Invariant (mirrors `CambiumProvider.generateTextStream`): on normal
 * resolution the emitted deltas delivered the returned text content
 * exactly once, in order — per-`text_delta` for SSE, single-emission for
 * the buffered-JSON fallback. A socket-level read failure wraps as
 * `ProviderConnectionError` (transient, fallback-eligible); an `error`
 * event does not (deterministic).
 */
export async function consumeAnthropicSse(
  res: Response,
  onDelta?: (delta: string) => void,
): Promise<any> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    // Minimal/stubbed Response without a body stream — buffered path.
    const json = await res.json();
    const text = bufferedTextBlocks(json);
    if (text && onDelta) onDelta(text);
    return json;
  }
  const decoder = new TextDecoder();
  let buf = '';
  let mode: 'sse' | 'json' | undefined;
  let content = '';
  let usageIn: any;
  let usageOutFinal: number | undefined;
  let stopReason: string | undefined;
  const assemble = (): any => ({
    content: content ? [{ type: 'text', text: content }] : [],
    usage: usageIn
      ? {
          input_tokens: usageIn.input_tokens ?? 0,
          output_tokens: usageOutFinal ?? usageIn.output_tokens ?? 0,
          ...(usageIn.cache_creation_input_tokens != null
            ? { cache_creation_input_tokens: usageIn.cache_creation_input_tokens }
            : {}),
          ...(usageIn.cache_read_input_tokens != null
            ? { cache_read_input_tokens: usageIn.cache_read_input_tokens }
            : {}),
        }
      : undefined,
    stop_reason: stopReason,
  });
  const handleEvent = (parsed: any): void => {
    switch (parsed?.type) {
      case 'message_start':
        if (parsed.message?.usage) usageIn = parsed.message.usage;
        return;
      case 'content_block_delta': {
        const delta = parsed.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          content += delta.text;
          onDelta?.(delta.text);
        }
        return;
      }
      case 'message_delta':
        if (typeof parsed.delta?.stop_reason === 'string') stopReason = parsed.delta.stop_reason;
        if (parsed.usage?.output_tokens != null) usageOutFinal = Number(parsed.usage.output_tokens);
        return;
      case 'error':
        throw new AnthropicStreamError(
          `Anthropic stream error: ${parsed.error?.type ?? 'unknown'}: ${parsed.error?.message ?? '(no message)'}`,
        );
      default:
        return; // ping / message_stop / content_block_start / content_block_stop / other delta kinds
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (mode === undefined) {
        // Classify from the first meaningful bytes, same discipline as the
        // OpenAI-compatible consumer: `:`/`data:`/`event:` prefixes are SSE;
        // anything else is a buffered JSON body — where a parse failure is a
        // ProviderStreamFormatError, NOT a silent empty resolve (#357 review
        // round 4: the old `{`/`[`-only predicate sent e.g. a 200-with-HTML
        // body down the SSE path, matched no data: lines, and resolved with
        // empty content where the batch path errors).
        const head = buf.replace(/^\s+/, '');
        if (head !== '') {
          mode =
            head.startsWith(':') || head.startsWith('data:') || head.startsWith('event:')
              ? 'sse'
              : 'json';
          if (mode === 'json') {
            let rest = buf;
            for (;;) {
              const nx = await reader.read();
              if (nx.done) break;
              rest += decoder.decode(nx.value, { stream: true });
            }
            let json: any;
            try {
              json = JSON.parse(rest + decoder.decode());
            } catch (parseErr) {
              // #345 review: a corrupt buffered body is a contract violation,
              // deterministic (the batch path's res.json() SyntaxError is
              // untyped) — NOT a transient connection failure.
              throw new ProviderStreamFormatError(
                `Anthropic stream: unparseable buffered JSON body: ${(parseErr as Error).message ?? String(parseErr)}`,
              );
            }
            const text = bufferedTextBlocks(json);
            if (text && onDelta) onDelta(text);
            return json;
          }
        }
      }
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue; // event:/id: lines, `:` comments, blanks
        const payload = line.slice('data:'.length).trim();
        if (!payload) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue; // non-JSON data payload — nothing to accumulate
        }
        handleEvent(parsed);
      }
    }
    buf += decoder.decode();
    const tail = buf.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice('data:'.length).trim();
      if (payload) {
        // #345 review: parse OUTSIDE the tolerance try — an unparseable
        // unterminated line is skipped like the in-loop ones, but an
        // `error` EVENT's data payload in the tail must still throw (a
        // bare catch around handleEvent swallowed it, resolving with
        // partial content — a silently-short answer).
        // Tail-shape invariant: the loop above consumed every
        // \n-terminated line (event:/id:/comment lines skipped THERE), so
        // this tail is at most ONE unterminated line. A multi-line event
        // (`event: error\ndata: {...}`, no trailing newline) therefore
        // leaves the data line HERE — and it throws. A tail starting
        // `event:` means the stream closed mid-event-line: the payload
        // never arrived, there is nothing parseable, and the accumulated
        // content resolves as-is.
        let parsed: any;
        try {
          parsed = JSON.parse(payload);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) handleEvent(parsed);
      }
    }
    // Residual (tracked in #359, folded into #345 part 2's serve-transport
    // design): a clean close BEFORE `message_stop` resolves with whatever
    // accumulated — no terminal-signal gating, unlike the ollama consumer's
    // missing-`done` rule. Deliberate for part 1: gating on `message_stop`
    // would assume every Anthropic-compatible gateway emits it.
    return assemble();
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      /* best-effort cleanup */
    }
    if (err instanceof AnthropicStreamError) throw err; // deterministic — do NOT mask as connection
    if (err instanceof ProviderStreamFormatError) throw err; // deterministic — corrupt wire data
    if (err instanceof ProviderConnectionError) throw err;
    throw new ProviderConnectionError(
      `Anthropic connection failed: ${(err as Error).message ?? String(err)}`,
    );
  }
}
