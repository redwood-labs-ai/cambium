// RED-393 phase 2: framework built-in providers.
//
// The three providers Cambium ships with — expressed as `CambiumProvider`s so
// the runner dispatches them through the same registry path app providers use.
// `omlx` and `anthropic` dogfood the Tier-1 factories; `ollama` is bespoke
// (`defineProvider`) because its API isn't OpenAI-shaped — two distinct
// endpoints (`/api/generate` for text, `/api/chat` for tools) and a
// non-standard usage field.
//
// Zero new dependencies: every provider is raw `fetch`.

import { ProviderRegistry, defineProvider } from './registry.js';
import { openaiCompatible, anthropicCompatible } from './factories.js';
import { ProviderHttpError, ProviderConnectionError, ProviderStreamFormatError, normalizeStopReason } from './types.js';
import type { GenerateTextOpts } from './types.js';
import { redactErrorBody } from './redact.js';
import { normalizeOmlxBaseUrl, validateProviderBaseUrl } from './base-url-validator.js';
import { buildOllamaChatRequest, normalizeOllamaChatResponse } from './ollama.js';
import { TYPESAFE_DEFAULT_BASEURL, buildTypesafeRequest, normalizeTypesafeResponse } from './typesafe.js';

/** oMLX server (OpenAI-compatible), with the vLLM/Qwen quirks the bare
 *  OpenAI shape doesn't need. */
export const omlxProvider = openaiCompatible({
  name: 'omlx',
  supportsDocuments: false,
  errorLabel: 'oMLX',
  fetchFailureHint:
    'oMLX fetch failed. Check CAMBIUM_OMLX_BASEURL (default http://localhost:8080) and server status.',
  baseUrl: () => {
    const b = normalizeOmlxBaseUrl(process.env.CAMBIUM_OMLX_BASEURL ?? 'http://localhost:8080');
    validateProviderBaseUrl('oMLX (CAMBIUM_OMLX_BASEURL)', b);
    return b;
  },
  auth: () => process.env.CAMBIUM_OMLX_API_KEY,
  thinkingSuppression: true,
  structuredOutputs: () => (process.env.CAMBIUM_OMLX_STRUCTURED_OUTPUTS ?? '1') === '1',
  responseFormat: () => (process.env.CAMBIUM_OMLX_RESPONSE_FORMAT ?? '0') === '1',
  // #353: stream single-shot completions — llama.cpp returns SSE headers in
  // ~0.2s and emits `:` keep-alives every ~30s through long prefills, so
  // undici's 300s headersTimeout/bodyTimeout never fires even for 58k-token
  // prompts (PR #351's CI review died at exactly 300.8s on a 528s prefill).
  // `CAMBIUM_OMLX_STREAMING=0` restores the buffered behavior.
  streaming: () => (process.env.CAMBIUM_OMLX_STREAMING ?? '1') !== '0',
  reasoningContentFallback: true,
});

/** Anthropic Messages API. Native document input supported; prompt caching on
 *  by default via the builder. */
export const anthropicProvider = anthropicCompatible({
  name: 'anthropic',
  supportsDocuments: true,
  errorLabel: 'Anthropic',
  fetchFailureHint:
    'Anthropic fetch failed. Check ANTHROPIC_API_KEY and network reachability to api.anthropic.com.',
  baseUrl: () => {
    const b = process.env.CAMBIUM_ANTHROPIC_BASEURL ?? 'https://api.anthropic.com';
    validateProviderBaseUrl('Anthropic (CAMBIUM_ANTHROPIC_BASEURL)', b);
    return b;
  },
  apiKey: () => process.env.CAMBIUM_ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY,
  missingKeyMessage: 'Anthropic: ANTHROPIC_API_KEY (or CAMBIUM_ANTHROPIC_API_KEY) is required.',
});

// #345 review: the malformed-NDJSON error below is the shared
// `ProviderStreamFormatError` (types.ts) — the deterministic
// contract-violation taxonomy shared by the anthropic and ollama
// consumers (not a local class per provider). The openai-compatible
// factory deliberately classifies a corrupt buffered body as
// `ProviderConnectionError` on BOTH its batch and streaming paths
// (pre-existing #353 behavior; transient is defensible there because a
// different backend may serve a healthy body) — pinned by the symmetry
// test in factories.test.ts. Per-factory consistency is the invariant,
// not cross-factory uniformity. Socket-level deaths inside the read loop
// still wrap as `ProviderConnectionError` — those are transient.
// #345: text-request body builder shared by the batch and streaming paths —
// they differ ONLY in `stream`. NOTE: the text endpoint is hardcoded to
// localhost (no env override), preserving pre-RED-393 behavior; only the
// tool path reads CAMBIUM_OLLAMA_BASEURL.
const buildOllamaTextBody = (opts: GenerateTextOpts, stream: boolean) => ({
  model: opts.model,
  prompt: `${opts.system}\n\n${opts.prompt}`,
  stream,
  options: {
    temperature: opts.temperature ?? 0.2,
    num_predict: opts.max_tokens ?? 1200,
  },
});

const postOllamaText = async (body: unknown): Promise<Response> => {
  let res: Response;
  try {
    res = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (fetchErr) {
    throw new ProviderConnectionError(
      `Ollama connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
    );
  }
  if (!res.ok) {
    const errBody = redactErrorBody(await res.text().catch(() => ''));
    throw new ProviderHttpError(res.status, `Ollama error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
  }
  return res;
};

// Shared usage mapping — the counts live on the done line (streaming) or
// the done body (batch).
const ollamaTextUsage = (json: any) =>
  json?.prompt_eval_count != null
    ? {
        prompt_tokens: json.prompt_eval_count ?? 0,
        completion_tokens: json.eval_count ?? 0,
        total_tokens: (json.prompt_eval_count ?? 0) + (json.eval_count ?? 0),
      }
    : undefined;

/** Ollama — bespoke because the API isn't OpenAI-shaped. */
export const ollamaProvider = defineProvider({
  name: 'ollama',
  supportsDocuments: false,
  fetchFailureHint: 'Ollama fetch failed. Start Ollama (`ollama serve`).',

  async generateText(opts) {
    const res = await postOllamaText(buildOllamaTextBody(opts, false));
    const json: any = await res.json();
    return {
      text: json.response as string,
      // RED-174: Ollama sets done_reason: "length" when num_predict caps it.
      stopReason: normalizeStopReason(json?.done_reason),
      usage: ollamaTextUsage(json),
    };
  },

  /**
   * #345 (part 1): streaming variant — the same body as `generateText`
   * plus `stream: true`. Ollama streams NDJSON: each line is a JSON object
   * with a `response` fragment (emitted to `onDelta` as it arrives) and a
   * final `done: true` line carrying `done_reason` + eval counts. A stream
   * that closes without the done line is truncated — surfaced as an error
   * (untyped = deterministic), never as a silently-short answer.
   */
  async generateTextStream(opts, onDelta) {
    const res = await postOllamaText(buildOllamaTextBody(opts, true));
    const reader = res.body?.getReader?.();
    if (!reader) {
      // minimal/stubbed Response without a body stream — buffered fallback,
      // single emission (invariant: the one delta carries the whole answer).
      const json: any = await res.json();
      const text = (json?.response ?? '') as string;
      if (text) onDelta(text);
      return {
        text,
        stopReason: normalizeStopReason(json?.done_reason),
        usage: ollamaTextUsage(json),
      };
    }
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let doneJson: any;
    const consumeLine = (line: string): void => {
      if (!line) return;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        throw new ProviderStreamFormatError(
          `Ollama stream: unparseable NDJSON line: ${line.slice(0, 120)}`,
        );
      }
      if (typeof obj?.response === 'string' && obj.response.length > 0) {
        text += obj.response;
        onDelta(obj.response);
      }
      if (obj?.done === true) doneJson = obj;
    };
    try {
      for (;;) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          consumeLine(line);
          if (doneJson) break;
        }
        if (doneJson) break;
      }
      // unterminated final line (no trailing newline) — same tolerance as
      // the OpenAI-compatible consumer.
      if (!doneJson) consumeLine(buf.trim());
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        /* best-effort cleanup */
      }
      if (err instanceof ProviderConnectionError || err instanceof ProviderStreamFormatError) throw err;
      throw new ProviderConnectionError(`Ollama connection failed: ${(err as Error).message ?? String(err)}`);
    }
    if (!doneJson) {
      // A clean close with no done line means the answer is truncated —
      // erroring beats returning a silently-short text.
      throw new Error('Ollama stream ended without a done line — answer truncated');
    }
    return {
      text,
      stopReason: normalizeStopReason(doneJson.done_reason),
      usage: ollamaTextUsage(doneJson),
    };
  },

  async generateWithTools(opts) {
    // RED-208: Ollama's /api/chat accepts OpenAI-format tools. Request/response
    // shaping lives in ./ollama.js so it's unit-testable without a live server.
    const baseUrl = process.env.CAMBIUM_OLLAMA_BASEURL ?? 'http://localhost:11434';
    validateProviderBaseUrl('Ollama (CAMBIUM_OLLAMA_BASEURL)', baseUrl);
    const url = `${baseUrl.replace(/\/$/, '')}/api/chat`;
    const body = buildOllamaChatRequest({
      model: opts.model,
      messages: opts.messages,
      tools: opts.tools,
      max_tokens: opts.max_tokens,
      temperature: opts.temperature,
    });
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (fetchErr) {
      throw new ProviderConnectionError(
        `Ollama connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
      );
    }
    if (!res.ok) {
      const errBody = redactErrorBody(await res.text().catch(() => ''));
      throw new ProviderHttpError(res.status, `Ollama error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
    }
    const json: any = await res.json();
    const normalized = normalizeOllamaChatResponse(json);
    // Inline tool-call markup parsing is applied by the dispatcher.
    return {
      message: { content: normalized.message.content, tool_calls: normalized.message.tool_calls },
      usage: normalized.usage,
      // RED-174: ollama.ts stays dependency-free and passes done_reason
      // through raw; the mapping lives here, single-sourced in types.ts.
      stopReason: normalizeStopReason(normalized.doneReason),
    };
  },
});

/** TypeSafe AI (Jev) — the `mode :decision` provider (#275). Bespoke like
 *  Ollama: not OpenAI- or Anthropic-shaped (RESEARCH-275). `decide` is its
 *  only working method — Jev does not generate text, so
 *  `generateText`/`generateWithTools` throw a plain, deterministic Error
 *  naming the fix (and never fan out — a plain Error is DEC-A's
 *  deterministic class). Request/response shaping lives in ./typesafe.js,
 *  pure and unit-testable without a live server, mirroring the ollama.ts
 *  split. Ships as a built-in so `mode :decision` works in a fresh
 *  `cambium new` workspace with no app provider; an `app/providers/typesafe.ts`
 *  still shadows it (the standard override hook). */
export const typesafeProvider = defineProvider({
  name: 'typesafe',
  supportsDocuments: false,
  fetchFailureHint: 'TypeSafe fetch failed. Check CAMBIUM_TYPESAFE_BASEURL and TYPESAFE_API_KEY.',

  async generateText() {
    throw new Error('typesafe: Jev does not generate text — declare `mode :decision` on this gen.');
  },

  async generateWithTools() {
    throw new Error('typesafe: Jev does not generate text — declare `mode :decision` on this gen.');
  },

  async decide(opts) {
    const key = process.env.CAMBIUM_TYPESAFE_API_KEY ?? process.env.TYPESAFE_API_KEY;
    if (!key) {
      throw new Error('TypeSafe: TYPESAFE_API_KEY (or CAMBIUM_TYPESAFE_API_KEY) is required.');
    }
    const baseUrl = process.env.CAMBIUM_TYPESAFE_BASEURL ?? TYPESAFE_DEFAULT_BASEURL;
    validateProviderBaseUrl('TypeSafe (CAMBIUM_TYPESAFE_BASEURL)', baseUrl);
    const url = `${baseUrl.replace(/\/$/, '')}/v1/systemone`;
    const body = buildTypesafeRequest(opts);

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
    } catch (fetchErr) {
      throw new ProviderConnectionError(
        `TypeSafe connection failed: ${(fetchErr as Error).message ?? String(fetchErr)}`,
      );
    }
    if (!res.ok) {
      const errBody = redactErrorBody(await res.text().catch(() => ''));
      throw new ProviderHttpError(res.status, `TypeSafe error: HTTP ${res.status}${errBody ? ` — ${errBody}` : ''}`);
    }
    const json: any = await res.json();
    return normalizeTypesafeResponse(json, opts.questions);
  },
});

/**
 * Build a registry pre-loaded with the framework built-ins. Register order
 * doesn't matter among built-ins (distinct names); app providers register
 * AFTER these in phase 3 so a same-named app provider shadows the built-in.
 */
export function buildBuiltinRegistry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  reg.register(anthropicProvider);
  reg.register(omlxProvider);
  reg.register(ollamaProvider);
  reg.register(typesafeProvider);
  return reg;
}
