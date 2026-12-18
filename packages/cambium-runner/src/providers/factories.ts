// RED-393 phase 2: Tier-1 authoring factories.
//
// Most providers are "an OpenAI-compatible (or Anthropic-compatible) HTTP
// endpoint at a different base URL with a different auth header." These two
// factories compose the framework's existing request-build / fetch /
// normalize logic into a full `CambiumProvider` from ~4 lines of config, so
// app authors don't re-implement the wire protocol.
//
//   export default openaiCompatible({
//     name: 'openrouter',
//     baseUrl: 'https://openrouter.ai/api',
//     auth: () => process.env.OPENROUTER_API_KEY,
//   })
//
// The built-in `omlx` and `anthropic` providers are themselves built via
// these factories (dogfood) — oMLX passes the extra quirk knobs
// (thinking-suppression, structured-output gates, reasoning_content
// fallback, upstream-error-body surfacing) that a vanilla OpenAI endpoint
// doesn't need; the defaults give a clean OpenAI gateway.

import type {
  CambiumProvider,
  GenerateResult,
  GenerateTextOpts,
  GenerateWithToolsOpts,
  GenerateWithToolsResult,
} from './types.js';
import { ProviderHttpError, ProviderConnectionError, normalizeStopReason } from './types.js';
import { redactErrorBody } from './redact.js';
import { normalizeModelName, type ModelNameTransform } from './registry.js';
import {
  buildAnthropicMessagesRequest,
  consumeAnthropicSse,
  normalizeAnthropicMessagesResponse,
} from './anthropic.js';

function mapOpenAIUsage(usage: any): GenerateResult['usage'] {
  return usage
    ? {
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        total_tokens: usage.total_tokens ?? 0,
      }
    : undefined;
}

export type OpenAICompatibleConfig = {
  /** Registry key = model-id prefix. */
  name: string;
  /** Native document input support. Generic OpenAI endpoints can't take
   *  base64 PDF/image envelopes, so this defaults to false. */
  supportsDocuments?: boolean;
  /** Appended to fetch-failure errors by the registry dispatcher. */
  fetchFailureHint?: string;
  /** Base URL (string or env-resolving callback). The callback is the place
   *  to normalize + validate (SSRF guard) — the factory calls it verbatim. */
  baseUrl: string | (() => string);
  /** Bearer-token callback. Secrets resolve from env at call time; returning
   *  undefined sends no Authorization header (some local servers need none). */
  auth?: () => string | undefined;
  /** Cambium model name → wire id transform (Azure-deployment sugar etc).
   *  Identity by default. */
  modelName?: ModelNameTransform;
  /** Label used in HTTP-error messages ("<label> error: HTTP 500"). Defaults
   *  to `name`. */
  errorLabel?: string;
  // --- quirk knobs (off by default → vanilla OpenAI behavior) ---
  /** When the resolved `disable_thinking` is true, inject `/no_think` into the
   *  prompts and send `chat_template_kwargs: { enable_thinking: false }`
   *  (Qwen-on-vLLM thinking suppression). */
  thinkingSuppression?: boolean;
  /** Gate for vLLM `extra_body.structured_outputs` when a jsonSchema is set. */
  structuredOutputs?: () => boolean;
  /** Gate for OpenAI-style `response_format` when a jsonSchema is set. */
  responseFormat?: () => boolean;
  /** Fall back to `message.reasoning_content` when `content` is empty (thinking
   *  models that leak the final answer into the reasoning channel). */
  reasoningContentFallback?: boolean;
  /**
   * Stream single-shot completions (`generateText`) via SSE and assemble the
   * response client-side (#353).
   *
   * Why: a buffered (non-streaming) OpenAI-compatible response withholds its
   * response headers until the entire completion exists, and Node's fetch
   * gives up waiting for headers after 300s (undici's default
   * `headersTimeout`). On a ~110 tok/s prefill box that kills every prompt
   * over ~33k tokens — PR #351's 58,088-token analyze prompt needed ~528s
   * of prefill and died at exactly 300.8s. SSE mode returns headers in ~0.2s
   * and the server emits keep-alive (`:` comment lines) through prefill, so
   * neither of undici's 300s timers fires regardless of prompt size.
   *
   * Servers that ignore `stream:` and answer with the buffered JSON body keep
   * working — the consumer sniffs the first chunk and accepts both shapes.
   * Default: off (vanilla OpenAI behavior). The `omlx` built-in turns it on,
   * env-gated by `CAMBIUM_OMLX_STREAMING` (`=0` disables). The tools path is
   * never streamed — assembling indexed tool-call fragments is a distinct
   * problem with its own failure modes, and no in-tree CI path uses tools.
   */
  streaming?: boolean | (() => boolean);
};

/**
 * Build a full `CambiumProvider` for an OpenAI-compatible chat-completions
 * endpoint (`POST {baseUrl}/v1/chat/completions`).
 */
// #317: RED-325's declared vocabulary (low|medium|high|xhigh|max) mapped
// onto the OpenAI-compatible `reasoning_effort` wire vocabulary; the two
// extra levels clamp to the wire's ceiling.
const REASONING_EFFORT: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
};

/**
 * #345: single-emission helper for buffered (non-SSE) bodies — the whole
 * answer arrives at once, so the streaming invariant ("deltas delivered
 * `text` exactly once, in order") still holds with one delta. The Anthropic
 * consumer in anthropic.ts has the equivalent buffered path.
 */
function emitBufferedContent(json: any, onDelta?: (delta: string) => void): void {
  if (!onDelta) return;
  const c = json?.choices?.[0]?.message?.content;
  if (typeof c === 'string' && c.length > 0) onDelta(c);
}

/**
 * Consume an OpenAI-compatible completion response that may be SSE or plain
 * JSON (#353). With `streaming` on, the provider requested `stream: true`;
 * a spec-following server answers `text/event-stream`, but an OpenAI-
 * compatible server may also ignore `stream:` and answer with the buffered
 * JSON body — so this sniffs the first chunk instead of trusting headers.
 *
 * In SSE mode, deltas are accumulated into the same
 * `{choices:[{message, finish_reason}], usage}` shape the non-streaming path
 * already normalizes, so every downstream rule (content/reasoning fallback,
 * usage mapping, stop-reason normalization) is untouched. `:` comment lines
 * (llama.cpp's prefill keep-alives) are skipped, `data: [DONE]` terminates,
 * and `usage` is read from the final chunk — llama.cpp sends one, verified
 * in #353. Mid-stream read failures propagate to the caller, which wraps
 * them as a connection error (headers arrived, body died — same class as a
 * fetch-level failure).
 *
 * #345: when `onDelta` is given (streaming Fn only), visible content deltas
 * are emitted as they accumulate — per `delta.content` in SSE mode, as a
 * single emission on either buffered-JSON path (server ignored `stream:`, or
 * a minimal Response without a body stream). Reasoning-channel text is never
 * emitted here: if it becomes the answer it comes via the caller's
 * reasoning-fallback tail, which emits it exactly once (invariant holds).
 */
async function consumeChatResponse(
  res: Response,
  streaming: boolean,
  onDelta?: (delta: string) => void,
): Promise<any> {
  if (!streaming) {
    const json = await res.json();
    emitBufferedContent(json, onDelta);
    return json;
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    // minimal/stubbed Response without a body stream
    const json = await res.json();
    emitBufferedContent(json, onDelta);
    return json;
  }
  const decoder = new TextDecoder();
  let buf = '';
  let mode: 'sse' | 'json' | undefined;
  let content = '';
  let reasoning = '';
  let usage: any;
  let finishReason: any;
  const assemble = (): any => ({
    choices: [
      {
        message: reasoning ? { content, reasoning_content: reasoning } : { content },
        finish_reason: finishReason ?? null,
      },
    ],
    usage,
  });
  const handleDataLine = (line: string): 'done' | 'continue' => {
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') return 'done';
    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return 'continue'; // non-JSON data payload — nothing to accumulate
    }
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined;
    const delta = choice?.delta;
    if (typeof delta?.content === 'string') {
      if (delta.content.length > 0) onDelta?.(delta.content); // #345: emit as it arrives
      content += delta.content;
    }
    if (typeof delta?.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (chunk?.usage) usage = chunk.usage;
    return 'continue';
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (mode === undefined) {
        // Classify from the first meaningful bytes. SSE traffic opens with a
        // `:` comment line (llama.cpp's prefill keep-alive) or a `data:`/
        // `event:` field; a buffered JSON body opens with `{`/`[` (leading
        // whitespace is not a signal either way). A whitespace-only first
        // chunk decides nothing — wait for more bytes. NOTE: never strip the
        // `:` in the probe; the first sniff that did misread llama.cpp's
        // keep-alive-first stream as JSON (#353 review).
        const head = buf.replace(/^\s+/, '');
        if (head !== '') {
          mode =
            head.startsWith(':') || head.startsWith('data:') || head.startsWith('event:')
              ? 'sse'
              : 'json';
          if (mode === 'json') {
            // The server ignored `stream:` — drain the buffered body and parse.
            let rest = buf;
            for (;;) {
              const nx = await reader.read();
              if (nx.done) break;
              rest += decoder.decode(nx.value, { stream: true });
            }
            const parsed = JSON.parse(rest + decoder.decode());
            emitBufferedContent(parsed, onDelta); // #345: single-emission fallback
            return parsed;
          }
        }
      }
      // Line-wise SSE processing; incomplete trailing lines stay in `buf`.
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue; // `:` keep-alives, blank lines, event:/id: fields
        if (handleDataLine(line) === 'done') {
          buf = '';
          return assemble();
        }
      }
    }
    buf += decoder.decode(); // flush any multi-byte tail
    const tail = buf.trim();
    if (tail.startsWith('data:')) handleDataLine(tail); // unterminated final line
    // Residual (tracked in #359, folded into #345 part 2's serve-transport
    // design): a clean close that never saw `[DONE]`/`finish_reason`
    // resolves with whatever accumulated — no terminal-signal gating. The
    // ollama consumer errors on a missing `done` line; gating here would
    // assume every openai-compatible gateway (llama.cpp, vLLM, omlx,
    // third-party) emits finish_reason faithfully. Part 2 decides the wire
    // semantics for truncation once, instead of each consumer guessing.
    return assemble();
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

export function openaiCompatible(config: OpenAICompatibleConfig): CambiumProvider {
  const toWire = normalizeModelName(config.modelName);
  const errorLabel = config.errorLabel ?? config.name;
  const resolveBaseUrl = () =>
    typeof config.baseUrl === 'function' ? config.baseUrl() : config.baseUrl;

  const authHeaders = (): Record<string, string> => {
    const token = config.auth?.();
    return token ? { authorization: `Bearer ${token}` } : {};
  };

  const url = () => `${resolveBaseUrl().replace(/\/$/, '')}/v1/chat/completions`;

  const errBodyOf = async (res: Response): Promise<string> =>
    redactErrorBody(await res.text().catch(() => ''));

  /**
   * #345 (part 1): the single-shot text completion core — shared by
   * `generateText` and `generateTextStream` so the two can never diverge
   * in wire format, auth, error mapping, or tail semantics (#299's lesson:
   * two copies of a request builder drift apart, and the silent one is
   * always invisible). `forceStream` pins the transport to SSE even when
   * the server-side knob is off; `onDelta` receives visible content as it
   * arrives — the batch path leaves it undefined, so buffered
   * request/response handling stays byte-identical to pre-#345.
   */
  const runChatCompletion = async (
    opts: GenerateTextOpts,
    forceStream = false,
    onDelta?: (delta: string) => void,
  ): Promise<GenerateResult> => {
    const disableThinking = config.thinkingSuppression && !!opts.modelOptions?.disable_thinking;
    const systemContent = disableThinking ? `/no_think\n${opts.system}` : opts.system;
    // `?? ''` per AUD-R2-001: same template-literal coercion class as the
    // handleGenerate sites — a nullish `prompt` would render the literal
    // text "null" ahead of the /no_think token. Not reachable from the
    // in-tree handlers (they normalize first), but this is one
    // capability-flag change away from being a live path, and the branch
    // that skips the template literal already passes the value through.
    const userContent = disableThinking ? `${opts.prompt ?? ''}\n/no_think` : opts.prompt;

    const body: any = {
      model: toWire(opts.model),
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.max_tokens ?? 1200,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent },
      ],
    };
    // #317: `effort` steers reasoning on OpenAI-compatible servers too
    // (llama.cpp `reasoning_effort` — strict 400 on junk values, reasoning
    // channel toggles). xhigh/max clamp to high: the wire vocabulary is
    // low|medium|high.
    if (opts.effort) body.reasoning_effort = REASONING_EFFORT[opts.effort];
    if (disableThinking) body.chat_template_kwargs = { enable_thinking: false };
    if (opts.jsonSchema && config.structuredOutputs?.()) {
      body.extra_body = { structured_outputs: { json: opts.jsonSchema } };
    }
    if (opts.jsonSchema && config.responseFormat?.()) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: opts.jsonSchema?.$id ?? 'Schema', schema: opts.jsonSchema },
      };
    }
    // #353: request SSE streaming when the knob is on — see config.streaming
    // for why (buffered responses die on undici's 300s headersTimeout for
    // prompts whose prefill outlasts it).
    // #345: `generateTextStream` (forceStream) pins it on regardless of knob.
    const streamingOn =
      forceStream ||
      (typeof config.streaming === 'function' ? !!config.streaming() : config.streaming === true);
    if (streamingOn) body.stream = true;

    const target = url();
    const reqHeaders = { 'content-type': 'application/json', ...authHeaders() };
    let res: Response;
    try {
      res = await fetch(target, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(body),
      });
    } catch (fetchErr) {
      throw new ProviderConnectionError(
        `${errorLabel} connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
      );
    }
    if (!res.ok) {
      const errBody = await errBodyOf(res);
      throw new ProviderHttpError(res.status, `${errorLabel} error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
    }
    // #353: SSE when streamed, plain JSON otherwise — the consumer sniffs
    // the first chunk, so a server that ignores `stream:` still works.
    // Mid-stream failures are wrapped below as connection errors.
    let json: any;
    try {
      json = await consumeChatResponse(res, streamingOn, onDelta);
    } catch (consumeErr) {
      // #357 review note: corrupt buffered bodies classify as connection
      // errors HERE on BOTH paths — the batch !streaming branch's res.json()
      // runs inside this same try, so openai is internally consistent
      // (transient: a different backend may serve a healthy body). The
      // anthropic factory is consistent the other way (its batch res.json()
      // is bare → untyped/deterministic, and consumeAnthropicSse now matches
      // it with ProviderStreamFormatError). Per-factory consistency is the
      // invariant; cross-factory taxonomy differences predate #345.
      throw new ProviderConnectionError(
        `${errorLabel} connection failed: ${(consumeErr as Error).message ?? String(consumeErr)}`,
      );
    }
    const message = json?.choices?.[0]?.message;
    let content = message?.content;
    if (!content && config.reasoningContentFallback && typeof message?.reasoning_content === 'string') {
      process.stderr.write(
        `[cambium] ${errorLabel}: empty content but reasoning_content present (${message.reasoning_content.length} chars). ` +
        `Falling back to reasoning_content. Consider \`model "<id>", disable_thinking: true\` to address at the source.\n`,
      );
      content = message.reasoning_content;
      // #345: the rescue answer still reaches stream consumers exactly once
      // — invariant: deltas delivered `text` exactly once on normal resolve.
      if (onDelta && content) onDelta(content);
    }
    if (!content) {
      const bodyPreview = JSON.stringify(json).slice(0, 1500);
      throw new Error(`${errorLabel}: missing choices[0].message.content — ${bodyPreview}`);
    }
    return {
      text: content as string,
      usage: mapOpenAIUsage(json?.usage),
      // RED-174: `length` here means the ceiling truncated the output.
      stopReason: normalizeStopReason(json?.choices?.[0]?.finish_reason),
    };
  };

  return {
    name: config.name,
    supportsDocuments: config.supportsDocuments ?? false,
    fetchFailureHint: config.fetchFailureHint,

    async generateText(opts: GenerateTextOpts): Promise<GenerateResult> {
      return runChatCompletion(opts);
    },

    /**
     * #345 (part 1): streaming variant — pins the transport to SSE
     * regardless of the server-side knob and emits visible content
     * deltas to `onDelta` as they arrive. Full contract (exactly-once
     * invariant, single-emission fallbacks, mid-stream failure
     * semantics): `CambiumProvider.generateTextStream` in types.ts.
     */
    async generateTextStream(
      opts: GenerateTextOpts,
      onDelta: (delta: string) => void,
    ): Promise<GenerateResult> {
      return runChatCompletion(opts, true, onDelta);
    },

    async generateWithTools(opts: GenerateWithToolsOpts): Promise<GenerateWithToolsResult> {
      const disableThinking = config.thinkingSuppression && !!opts.modelOptions?.disable_thinking;

      let messages = opts.messages;
      if (disableThinking) {
        const lastUser = opts.messages.findLastIndex((m) => m.role === 'user');
        const firstSystem = opts.messages.findIndex((m) => m.role === 'system');
        messages = opts.messages.map((m, i) => {
          if (m.role === 'user' && i === lastUser) {
            return { ...m, content: (m.content ?? '') + '\n/no_think' };
          }
          if (m.role === 'system' && i === firstSystem) {
            return { ...m, content: `/no_think\n${m.content ?? ''}` };
          }
          return m;
        });
      }

      const body: any = {
        model: toWire(opts.model),
        temperature: opts.temperature ?? 0.2,
        max_tokens: opts.max_tokens ?? 1200,
        messages,
      };
      // #317: same forwarding as the single-shot body — see above.
      if (opts.effort) body.reasoning_effort = REASONING_EFFORT[opts.effort];
      if (disableThinking) body.chat_template_kwargs = { enable_thinking: false };
      if (opts.tools.length > 0) {
        body.tools = opts.tools;
      } else {
        // The model has seen tools in earlier turns and will keep calling them
        // unless explicitly told not to.
        body.tool_choice = 'none';
      }

      const target = url();
      const reqHeaders = { 'content-type': 'application/json', ...authHeaders() };
      let res: Response;
      try {
        res = await fetch(target, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(body),
        });
      } catch (fetchErr) {
        throw new ProviderConnectionError(
          `${errorLabel} connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
        );
      }
      if (!res.ok) {
        const errBody = await errBodyOf(res);
        throw new ProviderHttpError(res.status, `${errorLabel} error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
      }
      // #353 scope pin: the agentic (tools) path stays buffered even when
      // generateText streams — tool-call deltas arrive as indexed fragments
      // (arguments spread across many chunks) and assembling them is a
      // distinct problem with its own failure modes. No in-tree CI path uses
      // tools; revisit with its own issue if one ever needs it.
      const json: any = await res.json();
      const msg = json?.choices?.[0]?.message;
      if (!msg) {
        const bodyPreview = JSON.stringify(json).slice(0, 1500);
        throw new Error(`${errorLabel}: missing choices[0].message — ${bodyPreview}`);
      }

      let content = msg.content ?? null;
      if (!content && config.reasoningContentFallback && typeof msg.reasoning_content === 'string') {
        process.stderr.write(
          `[cambium] ${errorLabel} (agentic): empty content but reasoning_content present (${msg.reasoning_content.length} chars). ` +
          `Falling back to reasoning_content.\n`,
        );
        content = msg.reasoning_content;
      }

      // NOTE: inline tool-call markup parsing (parseInlineToolCalls) is applied
      // by the registry dispatcher uniformly across all providers — not here.
      return {
        message: { content, tool_calls: msg.tool_calls ?? undefined },
        usage: mapOpenAIUsage(json?.usage),
        stopReason: normalizeStopReason(json?.choices?.[0]?.finish_reason),
      };
    },
  };
}

export type AnthropicCompatibleConfig = {
  name: string;
  supportsDocuments?: boolean;
  fetchFailureHint?: string;
  /** Base URL (string or callback). Callback normalizes + validates. */
  baseUrl: string | (() => string);
  /** API key callback (`x-api-key` header). Returning undefined trips the
   *  missing-key error below. */
  apiKey: () => string | undefined;
  /** Error thrown when `apiKey()` returns undefined. */
  missingKeyMessage?: string;
  /** `anthropic-version` header. Defaults to the pinned framework value. */
  anthropicVersion?: string;
  modelName?: ModelNameTransform;
  errorLabel?: string;
  /** Apply provider-level prompt caching. Default true. Covers every marker
   *  `buildAnthropicMessagesRequest` emits: the system block, the last tool,
   *  the last document, the cacheable user-prompt prefix, and — on the
   *  agentic (tools) path — the top-level AUTOMATIC breakpoint (#228).
   *  `false` turns all of them off, and also flips
   *  `supportsPromptCacheControl` false so the runner flattens the prefix
   *  upstream and this provider only ever sees a single string. */
  cache?: boolean;
};

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

/**
 * Build a full `CambiumProvider` for an Anthropic-Messages-compatible endpoint
 * (`POST {baseUrl}/v1/messages`). HTTP-error messages include the upstream body,
 * redacted of credential-shaped content, for legible diagnostics.
 */
export function anthropicCompatible(config: AnthropicCompatibleConfig): CambiumProvider {
  const toWire = normalizeModelName(config.modelName);
  const errorLabel = config.errorLabel ?? config.name;
  const version = config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
  const resolveBaseUrl = () =>
    typeof config.baseUrl === 'function' ? config.baseUrl() : config.baseUrl;
  const url = () => `${resolveBaseUrl().replace(/\/$/, '')}/v1/messages`;

  const headers = (): Record<string, string> => {
    const key = config.apiKey();
    if (!key) {
      throw new Error(config.missingKeyMessage ?? `${errorLabel}: API key is required.`);
    }
    return {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': version,
    };
  };

  // #345: single-shot text request builder — batch and streaming differ ONLY
  // in the `stream: true` flag; nothing else may drift between them.
  const buildTextBody = (opts: GenerateTextOpts, stream: boolean): any => {
    const body: any = buildAnthropicMessagesRequest({
      model: toWire(opts.model),
      messages: [
        { role: 'system', content: opts.system },
        { role: 'user', content: opts.prompt },
      ],
      max_tokens: opts.max_tokens,
      temperature: opts.temperature,
      effort: opts.effort,
      cache: config.cache,
      documents: opts.documents ?? [],
      cacheUserPrefix: opts.cachedPrefix,
    });
    if (stream) body.stream = true;
    return body;
  };

  // #345: the one fetch + error-mapping path shared by all three methods —
  // extracted when generateTextStream became the third caller. Connection
  // death → ProviderConnectionError (transient, fallback-eligible); non-2xx →
  // ProviderHttpError with a redacted body (deterministic unless 5xx/429).
  // Semantics identical to the inline blocks it replaces.
  const postMessages = async (body: any): Promise<Response> => {
    const target = url();
    const h = headers();
    let res: Response;
    try {
      res = await fetch(target, { method: 'POST', headers: h, body: JSON.stringify(body) });
    } catch (fetchErr) {
      throw new ProviderConnectionError(
        `${errorLabel} connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
      );
    }
    if (!res.ok) {
      const errBody = redactErrorBody(await res.text().catch(() => ''));
      throw new ProviderHttpError(res.status, `${errorLabel} error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
    }
    return res;
  };

  return {
    name: config.name,
    supportsDocuments: config.supportsDocuments ?? false,
    // cache_control on a user-message prefix block needs Anthropic's
    // multi-block content shape. Other Anthropic-Messages-compatible
    // endpoints accept the same shape too, so the flag tracks `cache`
    // (the only switch that disables the marker emission). When `cache`
    // is off the runner flattens upstream so this provider sees a single
    // string — keep the flag honest with that.
    supportsPromptCacheControl: config.cache !== false,
    // The Messages API takes `tool_choice: {type: 'none'}` alongside `tools`.
    supportsToolChoiceNone: true,
    fetchFailureHint: config.fetchFailureHint,

    async generateText(opts: GenerateTextOpts): Promise<GenerateResult> {
      const res = await postMessages(buildTextBody(opts, false));
      const json: any = await res.json();
      const normalized = normalizeAnthropicMessagesResponse(json);
      // RED-174: the normalizer has always produced `stop_reason`; both
      // return sites here used to drop it on the floor.
      return {
        text: normalized.message.content ?? '',
        usage: normalized.usage,
        stopReason: normalizeStopReason(normalized.stop_reason),
      };
    },

    /**
     * #345 (part 1): streaming variant — the same request as `generateText`
     * plus `stream: true`. `text_delta` blocks are emitted to `onDelta` as
     * they arrive; `thinking_delta` blocks are deliberately NOT emitted (the
     * batch normalizer ignores thinking blocks — "don't leak them into
     * user-visible content" — and reasoning capture is #346's job). The
     * response is assembled into the non-streaming shape and run through the
     * SAME normalizer, so batch and streaming cannot drift in
     * content/usage/stop_reason semantics.
     */
    async generateTextStream(
      opts: GenerateTextOpts,
      onDelta: (delta: string) => void,
    ): Promise<GenerateResult> {
      const res = await postMessages(buildTextBody(opts, true));
      // #345: the consumer types its own failures — connection deaths wrap
      // as ProviderConnectionError (transient, fallback-eligible); `error`
      // events surface as AnthropicStreamError (deterministic); the buffered-
      // JSON fallback emits one delta. Nothing is re-wrapped here.
      const json = await consumeAnthropicSse(res, onDelta);
      const normalized = normalizeAnthropicMessagesResponse(json);
      // RED-174: same normalization tail as the batch path.
      return {
        text: normalized.message.content ?? '',
        usage: normalized.usage,
        stopReason: normalizeStopReason(normalized.stop_reason),
      };
    },

    async generateWithTools(opts: GenerateWithToolsOpts): Promise<GenerateWithToolsResult> {
      const body = buildAnthropicMessagesRequest({
        model: toWire(opts.model),
        messages: opts.messages,
        tools: opts.tools,
        max_tokens: opts.max_tokens,
        temperature: opts.temperature,
        effort: opts.effort,
        cache: config.cache,
        documents: opts.documents ?? [],
        cacheUserPrefix: opts.cachedPrefix,
        toolChoice: opts.toolChoice,
      });
      const res = await postMessages(body);
      const json: any = await res.json();
      const normalized = normalizeAnthropicMessagesResponse(json);
      // Inline tool-call markup parsing is applied by the dispatcher.
      return {
        message: {
          content: normalized.message.content,
          tool_calls: normalized.message.tool_calls,
        },
        usage: normalized.usage,
        stopReason: normalizeStopReason(normalized.stop_reason),
      };
    },
  };
}
