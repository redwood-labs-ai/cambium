import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

// Framework-builtin tools live next to this file, so their path is
// pinned to the runner's module directory. Using process.cwd() would
// break when the runner is invoked from a subdirectory — app tools stay
// cwd-relative because they're project-local by definition.
const RUNNER_DIR = dirname(fileURLToPath(import.meta.url));
import Ajv from 'ajv';
import { ToolRegistry } from './tools/registry.js';
import {
  handleAgenticGenerate,
  handleCorrect,
  handleDecisionGenerate,
  handleGenerate,
  handleRepair,
  handleValidate,
  NO_JSON_REASK_DIRECTIVE,
  type GenerateTextDispatchOpts,
  type GenerateTextFn,
  type JsonExtractSink,
} from './step-handlers.js';
import { extractSignals } from './signals.js';
import { evaluateTriggers } from './triggers.js';
import { ActionRegistry } from './actions/registry.js';
import { runReview, runConsensus } from './compound.js';
import { resolveEnrichmentInput, runEnrichment } from './enrich.js';
import { parseBudget, trackBudgetFromTraceStep } from './budget.js';
import type { Budget } from './budget.js';
import {
  parseInlineToolCalls,
  stripInlineToolCalls,
  type ToolCallMessage,
} from './inline-tool-calls.js';
import { buildBuiltinRegistry } from './providers/builtins.js';
import { ProviderRegistry } from './providers/registry.js';
import { ProviderHttpError } from './providers/types.js';
import type { CambiumProvider } from './providers/types.js';
import {
  planMemory,
  readMemoryForRun,
  commitMemoryWrites,
  closeBackends,
  type MemoryPlan,
} from './memory/runner-integration.js';
import { parseMemoryKeys, resolveSessionId, validateScheduleId, validateSafeSegment } from './memory/keys.js';
import type { SqliteMemoryBackend } from './memory/backend.js';
import {
  findRetroAgentFile,
  buildRetroContext,
  invokeRetroAgent,
  applyRetroWrites,
} from './memory/retro-agent.js';
import { findGenfileDir, resolveGenfileContracts, loadContractsFromGenfile } from './genfile.js';
import { loadAppCorrectors } from './correctors/app-loader.js';
import { builtinCorrectors, _getLegacyAppCorrectors } from './correctors/index.js';
import { numbersEqual } from './correctors/tool_values.js';
import type { CorrectorContext, CorrectorFn } from './correctors/types.js';
import { builtinLogSinks, emitLogEvent, loadAppLogSinks, buildRunLogEvent, classifyRunOutcome } from './log/index.js';
import type { LogSink, LogDestination } from './log/index.js';
import { getGroundingDocument } from './context.js';
import { mockOutputText } from './mock-output.js';
import { deriveGroundingText } from './grounding-text.js';
import { resolveAppRoot } from './app-root.js';
import { resolveEngineDir, findEngineDirFromCwd } from './engine-root.js';
import { mechanicalTypoRenames, mechanicalTypeCoercions, isRepairFragment, mergeFragment } from './mechanical-repair.js';

// #195 DEC-005: name of the Genfile `runGenFromIr` checks for under an
// explicit `opts.appRoot` before it's trusted as the tier-1 workspace.
// Each module that resolves a Genfile path defines this locally rather
// than importing a shared export (matches `genfile.ts` / `gen-catalog.ts`).
const GENFILE_NAME = 'Genfile.toml';

// Road to 1.0 — Gate 1 ("IR is Arel").
//
// `IR` is an **opaque, phantom-branded** handle. Consumers obtain IR
// objects by calling `cambium compile` (or `runGen` / `runGenFromIr`),
// and pass them back to runner functions — they do NOT read fields off
// the type. The TS type deliberately encodes that contract: field access
// on a value typed as `IR` is a compile error.
//
// Consumer path (unchanged at runtime):
//   const ir: IR = JSON.parse(irText);   // JSON.parse → any → IR  ✓
//   await runGen({ ir, schemas });        // passes through opaque  ✓
//
// The IR *JSON shape* is the promised, golden-pinned data contract —
// documented in `docs/GenDSL Docs/C - IR (Intermediate Representation).md`.
// The exported *TypeScript type* is the unpromised opaque handle; Gate 6's
// compatibility document will formalize the distinction.
//
// Internally, the runner reads IR fields through `IRInternal` (= any),
// cast once at each public-boundary entry. `IRInternal` is exported
// from this module but intentionally NOT re-exported from `src/index.ts`,
// so it is package-private (Node blocks deep imports of `dist/runner.js`
// via the package `exports` map).
declare const IR_BRAND: unique symbol;
export type IR = { readonly [IR_BRAND]: never };

// Package-private internal alias. Used by runner.ts, pipeline.ts, and
// serve/serve.ts to read IR fields after casting from the public opaque
// type at the public-boundary entry point. MUST NOT appear in index.ts.
export type IRInternal = any;

type Args = {
  irPath: string;
  traceOut?: string;
  outputOut?: string;
  mock?: boolean;
  memoryKeys: string[];
  firedBy?: string;
};

function parseArgs(argv: string[]): Args {
  let irPath: string | null = null;
  let traceOut: string | undefined;
  let outputOut: string | undefined;
  let mock = false;
  const memoryKeys: string[] = [];
  let firedBy: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ir') irPath = argv[++i];
    else if (a === '--trace') traceOut = argv[++i];
    else if (a === '--out') outputOut = argv[++i];
    else if (a === '--mock') { mock = true; process.env.CAMBIUM_ALLOW_MOCK = '1'; }
    else if (a === '--memory-key') memoryKeys.push(argv[++i]);
    else if (a === '--fired-by') firedBy = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.error(`
Cambium Runner — step-graph executor

Usage:
  node --import tsx src/runner.ts --ir <path|-> [--trace <path>] [--out <path>] [--mock]
                                                [--memory-key <name>=<value> ...]

Flags:
  --ir <path>               IR JSON file, or '-' for stdin
  --trace <path>            Write trace JSON to <path> (default: runs/<id>/trace.json)
  --out <path>              Write output JSON to <path> (default: runs/<id>/output.json)
  --mock                    Use deterministic mock instead of live LLM
  --memory-key <name>=<val> Value for a keyed_by slot on a memory/pool (repeatable)
  --help, -h                Show this help

Examples:
  node --import tsx src/runner.ts --ir gen.ir.json
  node --import tsx src/runner.ts --ir - --trace trace.json --out result.json
  echo '{"..."}' | node --import tsx src/runner.ts --ir - --mock
`);
      process.exit(0);
    }
    else throw new Error(`Unknown flag: ${a}\nRun 'node --import tsx src/runner.ts --help' for usage.`);
  }
  if (!irPath) throw new Error('Missing --ir\nRun "node --import tsx src/runner.ts --help" for usage.');
  // RED-305: env-var fallback for --fired-by. Crontab entries often
  // can't cleanly pass CLI flags; env vars are the portable alternative.
  if (!firedBy && process.env.CAMBIUM_FIRED_BY) {
    firedBy = process.env.CAMBIUM_FIRED_BY;
  }
  return { irPath, traceOut, outputOut, mock, memoryKeys, firedBy };
}

function nowId() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function parseModelId(modelId: string): { provider: string; name: string } {
  const m = modelId.match(/^([a-zA-Z0-9_-]+):(.*)$/);
  if (!m) return { provider: 'ollama', name: modelId };
  return { provider: m[1], name: m[2] };
}

type TokenUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };
type GenerateResult = { text: string; usage?: TokenUsage };

// RED-325 Part 3: one-time stderr note for auto-detected disable_thinking.
const _autoDisableThinkingWarned = new Set<string>();
function resolveDisableThinking(modelName: string, modelOptions?: { disable_thinking?: boolean }): boolean {
  if (modelOptions?.disable_thinking !== undefined) return modelOptions.disable_thinking;
  // Auto-detect Qwen3.x — they ship with thinking on by default and
  // produce huge reasoning_content blobs that break our parsing
  // and blow token budgets. Safe assumption that a Cambium gen using
  // Qwen3 wants the JSON output, not the chain-of-thought.
  if (/qwen3/i.test(modelName)) {
    if (!_autoDisableThinkingWarned.has(modelName)) {
      _autoDisableThinkingWarned.add(modelName);
      process.stderr.write(
        `[cambium] auto-detected Qwen3 model "${modelName}"; defaulting to disable_thinking: true. ` +
        `Set \`model "${modelName}", disable_thinking: false\` in your gen if you want thinking enabled.\n`
      );
    }
    return true;
  }
  return false;
}

// RED-393 phase 2/3: provider dispatch goes through a registry. The two
// dispatchers below own the cross-cutting concerns — model-id prefix parse,
// Qwen thinking auto-detect, native-document support gate, `--mock`
// short-circuit, fetch-failure hinting, and (for tools) inline tool-call
// markup parsing — and delegate the raw build→fetch→normalize to the
// resolved `CambiumProvider`.
//
// RED-393 phase 3: the registry is built per-`runGen` (built-ins, then
// app-supplied `app/providers/*.ts`, then engine siblings — last write wins,
// so app/engine providers shadow built-ins). `makeGenerateText` /
// `makeGenerateWithTools` close over that per-run registry; runGen creates the
// concrete dispatchers and threads them into the step handlers. Building
// per-run (not once at module scope) gives long-lived engine-mode hosts the
// same App-A-can't-leak-into-App-B isolation the corrector registry has
// (RED-299).

// RED-421 (DEC-C/D): the transient HTTP status set. 5xx (server-side), 429
// (rate limited), 408 (Request Timeout — server-side connection timeout) and
// 425 (Too Early — server refused to risk replaying early-data TLS) are all
// retry-worthy on the next candidate. Status 0 is the DEC-D sentinel for a
// connection-level failure (ECONNREFUSED / DNS / TLS — no HTTP response
// received); built-in providers wrap those in `ProviderConnectionError` which
// hardcodes `super(0, message)`. Every other status (4xx bad request, auth,
// not-found) is deterministic: the same request fails on every provider.
function isTransientStatus(status: number): boolean {
  return (
    status === 0 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

// RED-421 (DEC-A): classify a provider error as transient (trigger fallback)
// or deterministic (fail fast). Built-in providers throw a typed
// `ProviderHttpError` carrying the HTTP status, so the classifier reads the
// status directly instead of regex-sniffing the message string.
//
// CRITICAL (DEC-A sub-decision): an untyped error — a plain `Error`,
// `TypeError`, anything that is NOT a `ProviderHttpError` — is classified
// DETERMINISTIC (returns false, no fan-out). This is the safe default: a
// custom-provider author who doesn't know about `ProviderHttpError` produces
// controlled failure rather than a cost-blowing fan-out to every fallback.
// Custom providers that want retry-on-transient must throw `ProviderHttpError`.
export function isTransientProviderError(err: unknown): boolean {
  if (err instanceof ProviderHttpError) return isTransientStatus(err.status);
  return false;
}

// Exported so cached-prefix.test.ts can assert the runner-level flatten
// (providers without `supportsPromptCacheControl` receive
// `<prompt>\n\n<cachedPrefix>` and no `cachedPrefix` field) without
// standing up the full runGen pipeline.
export function makeGenerateText(providerRegistry: ProviderRegistry, traceSteps: any[]) {
 return async function generateText(opts: {
  model: string;
  system: string;
  prompt: string;
  max_tokens?: number;
  temperature?: number;
  // #299: the steering control for Anthropic models that dropped sampling
  // params. Declared here because it is FORWARDED below — the dispatcher
  // omitting it is what made `effort` a no-op from 0.10 through 0.13: the
  // call sites are typed against `GenerateTextFn`, which does declare it, and
  // a narrower closure is structurally assignable to a wider signature, so
  // nothing flagged the dropped field.
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  jsonSchema?: any;
  documents?: any[];
  modelOptions?: { disable_thinking?: boolean };
  fallbacks?: string[];
  cachedPrefix?: string;
}): Promise<GenerateResult & { modelUsed?: string }> {
  const documents = opts.documents ?? [];

  // RED-323 / RED-421 (DEC-B / AUD-421-3): the native-document gate runs for
  // the PRIMARY provider BEFORE the mock short-circuit, so `--mock` can't
  // green-light a document-bearing config that would fail in production (the
  // cambium-security RED-323 finding). Mock bypasses provider dispatch
  // entirely, so this primary gate must run here, not inside the loop. The
  // per-candidate gate below covers fallback providers.
  if (documents.length > 0) {
    const { provider: primaryPrefix } = parseModelId(opts.model);
    const primaryProvider = providerRegistry.get(primaryPrefix);
    // Only gate a resolvable provider. An unknown prefix is left for the
    // candidate loop to surface as the "unknown provider" error as before.
    if (primaryProvider && !primaryProvider.supportsDocuments) {
      const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
      throw new Error(
        `Provider "${primaryPrefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }
  }

  // Force-mock path: `--mock` on the CLI sets CAMBIUM_ALLOW_MOCK=1, which
  // MUST mean "use the deterministic stub, do not contact any model
  // backend." Runs after the primary document gate above so `--mock`
  // short-circuits the fallback chain — no real providers are consulted,
  // no fallback trace steps are emitted.
  if (process.env.CAMBIUM_ALLOW_MOCK === '1') {
    // AUD-001: reconstruct the full prompt the way a non-cache-capable provider
    // sees it so mock fidelity matches production (and the pre-split layout).
    const mockPrompt = opts.cachedPrefix
      ? `${opts.prompt}\n\n${opts.cachedPrefix}`
      : opts.prompt;
    return { text: mockGenerate(mockPrompt, opts.jsonSchema) };
  }

  // RED-421: build the ordered list of model ids to try: primary first,
  // then fallbacks. On each attempt, dispatch through the same per-run
  // ProviderRegistry. No stickiness — each generation attempt walks fresh.
  const candidates = [opts.model, ...(opts.fallbacks ?? [])];
  let lastErr: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    const { provider: prefix, name } = parseModelId(modelId);
    const disableThinking = resolveDisableThinking(name, opts.modelOptions);

    const provider = providerRegistry.get(prefix);
    if (!provider) {
      throw new Error(
        `Unknown model provider "${prefix}". Known providers: ${providerRegistry.names().join(', ')}.`,
      );
    }

    // RED-323: fail fast if a gen with native document input hits a
    // provider that doesn't support it. Silently JSON.stringifying a
    // 30 KB+ base64 blob into the prompt would be a token bomb and
    // produce a useless response.
    //
    // RED-421: this per-candidate gate covers the FALLBACK providers. A
    // fallback that also doesn't support documents fails the same way — we
    // don't silently drop documents to enable fallback. The PRIMARY provider
    // is gated earlier (before the mock short-circuit, DEC-B); the i === 0
    // case here is redundant with that gate but harmless.
    if (documents.length > 0 && !provider.supportsDocuments) {
      const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
      throw new Error(
        `Provider "${prefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }

    // RED-421: emit a ModelFallback trace step BEFORE trying a fallback so
    // the trace is readable in order: ModelFallback(primary failed) → success
    // on fallback. Not emitted for the primary attempt (i === 0).
    if (i > 0) {
      traceSteps.push({
        type: 'ModelFallback',
        ok: true,
        meta: {
          attempted: candidates[i - 1],
          fallback_to: modelId,
          error_class: isTransientProviderError(lastErr) ? 'transient' : 'deterministic',
          reason: lastErr instanceof Error ? lastErr.message.slice(0, 300) : String(lastErr),
        },
      });
    }

    // Providers that can't emit a user-prompt cache breakpoint see a
    // single concatenated prompt. Flatten as `<prompt>\n\n<prefix>` —
    // legacy ordering — so a grounded gen running against a non-Anthropic
    // fallback shows the model the prompt it was tuned against pre-split.
    // The cache-aware provider receives the structured split unchanged and
    // emits prefix-first (cached) ordering itself.
    const rawPrefix = opts.cachedPrefix;
    const passPrefix = rawPrefix && provider.supportsPromptCacheControl;
    const effectivePrompt = passPrefix
      ? opts.prompt
      : (rawPrefix ? `${opts.prompt}\n\n${rawPrefix}` : opts.prompt);

    try {
      const result = await provider.generateText({
        model: name,
        system: opts.system,
        prompt: effectivePrompt,
        max_tokens: opts.max_tokens,
        temperature: opts.temperature,
        // #299: forwarded unconditionally, exactly like `temperature`.
        // Undeclared `effort` is undefined, `buildAnthropicMessagesRequest`
        // gates on a truthy value, and `openaiCompatible` never reads the
        // field — so every gen that does not declare it keeps a byte-identical
        // request body. The Anthropic-only restriction is enforced at compile
        // time (compile.rb), not here.
        effort: opts.effort,
        jsonSchema: opts.jsonSchema,
        documents,
        modelOptions: { disable_thinking: disableThinking },
        cachedPrefix: passPrefix ? rawPrefix : undefined,
      });
      // Surface which model actually produced the result so Generate meta can
      // reflect the fallback (model_used != ir.model.id when a fallback ran).
      return { ...result, modelUsed: modelId };
    } catch (err: any) {
      lastErr = err;
      // Only try the next fallback on transient errors. A deterministic 4xx
      // (bad request, auth failure, etc.) will fail on every provider — fail
      // fast rather than wasting calls. Connection errors (ProviderConnectionError,
      // status 0) and 5xx/429/408/425 are worth retrying on the next candidate.
      if (i < candidates.length - 1 && isTransientProviderError(err)) {
        // Continue to the next candidate.
        continue;
      }
      // No more candidates or deterministic error: surface the error.
      // AUD-F2: preserve the typed error as `cause` so callers can still
      // `instanceof ProviderHttpError` to read the status — matches
      // generateWithTools which re-throws err raw.
      const hint = provider.fetchFailureHint ?? `${prefix} fetch failed.`;
      throw new Error(`${hint}\nOriginal error: ${err?.message ?? String(err)}`, { cause: err });
    }
  }

  // Should not be reachable: the loop always throws or returns.
  throw new Error('[cambium] generateText: exhausted all model candidates without returning');
 };
}

/**
 * #345 (part 1): the streaming dispatch counterpart of `makeGenerateText`.
 * Mirrors its skeleton — document gates, mock short-circuit, RED-421
 * candidate loop, ModelFallback trace steps, cached-prefix folding, the
 * forwarded provider opts — so the two cannot drift. The differences are
 * all streaming-specific:
 *
 *   1. `onDelta` receives the visible answer content as it dispatches.
 *      Providers implementing `generateTextStream` stream natively;
 *      providers that don't fall back to batch `generateText` and emit the
 *      full text as a single delta — same result, minus the increments.
 *      (Unlike `decide` — #275 DEC-006 errors on the missing method — batch
 *      `generateText` is the exact semantics here, so there is no silent
 *      downgrade to prevent.)
 *   2. Fallback eligibility gains the zero-delta rule: once a delta has
 *      reached the caller it cannot be retracted, so a candidate that
 *      emitted anything is terminal on failure — retrying would interleave
 *      two answers into one stream. Pre-stream failures (zero deltas) fall
 *      back exactly as the batch path does.
 *   3. The forwarded provider opts are built from the shared
 *      `GenerateTextDispatchOpts` type — a field added to the dispatch
 *      contract cannot go unforwarded in one Fn while the other keeps it
 *      (#299's failure mode, made structural).
 *
 * Pipeline steps and serve mode stay BATCH in part 1: streaming gets wired
 * end-to-end (serve transport → dispatcher → provider) in part 2, per #345's
 * scoping decision — only the final generate step streams, so
 * `contract_check`'s parse-retry and `policy_check`'s verdict-merge remain
 * single-shot.
 */
export function makeGenerateTextStream(providerRegistry: ProviderRegistry, traceSteps: any[]) {
  return async function generateTextStream(
    opts: GenerateTextDispatchOpts,
    onDelta: (delta: string) => void,
  ): Promise<GenerateResult & { modelUsed?: string }> {
    const documents = opts.documents ?? [];

    // RED-427 follow-up: mirror of the batch path's primary document gate —
    // runs BEFORE the mock short-circuit so `--mock` cannot green-light a
    // document-bearing config that would fail in production (RED-323).
    if (documents.length > 0) {
      const { provider: primaryPrefix } = parseModelId(opts.model);
      const primaryProvider = providerRegistry.get(primaryPrefix);
      // Only gate a resolvable provider; unknown prefixes surface as the
      // "unknown model provider" error in the candidate loop.
      if (primaryProvider && !primaryProvider.supportsDocuments) {
        const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
        throw new Error(
          `Provider "${primaryPrefix}" does not support native document input (kinds: ${kinds}). ` +
          `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
        );
      }
    }

    // Mock short-circuit: same prompt reconstruction as the batch path
    // (AUD-001). The mock answer arrives in one piece — one delta (#345 pin).
    if (process.env.CAMBIUM_ALLOW_MOCK === '1') {
      const mockPrompt = opts.cachedPrefix
        ? `${opts.prompt}\n\n${opts.cachedPrefix}`
        : opts.prompt;
      const text = mockGenerate(mockPrompt, opts.jsonSchema);
      if (text) onDelta(text);
      return { text };
    }

    const candidates = [opts.model, ...(opts.fallbacks ?? [])];
    let lastErr: unknown;

    for (let i = 0; i < candidates.length; i++) {
      const modelId = candidates[i];
      const { provider: prefix, name } = parseModelId(modelId);
      const disableThinking = resolveDisableThinking(name, opts.modelOptions);

      const provider = providerRegistry.get(prefix);
      if (!provider) {
        throw new Error(
          `Unknown model provider "${prefix}". Known providers: ${providerRegistry.names().join(', ')}.`,
        );
      }

      // RED-323/RED-421: per-candidate document gate — mirrors batch; a
      // fallback that doesn't support documents fails the same way rather
      // than silently dropping them.
      if (documents.length > 0 && !provider.supportsDocuments) {
        const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
        throw new Error(
          `Provider "${prefix}" does not support native document input (kinds: ${kinds}). ` +
          `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
        );
      }

      // RED-421: ModelFallback trace step BEFORE trying a fallback — same
      // shape as the batch path so trace readers cannot tell them apart.
      if (i > 0) {
        traceSteps.push({
          type: 'ModelFallback',
          ok: true,
          meta: {
            attempted: candidates[i - 1],
            fallback_to: modelId,
            error_class: isTransientProviderError(lastErr) ? 'transient' : 'deterministic',
            reason: lastErr instanceof Error ? lastErr.message.slice(0, 300) : String(lastErr),
          },
        });
      }

      // Cached-prefix folding — byte-identical to the batch path: cache-aware
      // providers get the structured split; everyone else gets the legacy
      // `<prompt>\n\n<prefix>` concatenation.
      const rawPrefix = opts.cachedPrefix;
      const passPrefix = rawPrefix && provider.supportsPromptCacheControl;
      const effectivePrompt = passPrefix
        ? opts.prompt
        : (rawPrefix ? `${opts.prompt}\n\n${rawPrefix}` : opts.prompt);

      const providerOpts = {
        model: name,
        system: opts.system,
        prompt: effectivePrompt,
        max_tokens: opts.max_tokens,
        temperature: opts.temperature,
        // #299: forwarded unconditionally, exactly like the batch path.
        effort: opts.effort,
        jsonSchema: opts.jsonSchema,
        documents,
        modelOptions: { disable_thinking: disableThinking },
        cachedPrefix: passPrefix ? rawPrefix : undefined,
      };

      // #345: the zero-delta rule — `emitted` counts delivered content;
      // once positive this candidate is terminal on failure (see doc).
      let emitted = 0;
      const countingOnDelta = (delta: string): void => {
        emitted += delta.length;
        onDelta(delta);
      };

      try {
        const result = provider.generateTextStream
          ? await provider.generateTextStream(providerOpts, countingOnDelta)
          : await (async () => {
              // #345: no streaming method — batch semantics, single delta.
              // Routed through countingOnDelta so `emitted` stays honest:
              // harmless today (nothing can fail after this emission), but a
              // future post-emission failure path would otherwise slip past
              // the zero-delta rule (#357 review nit).
              const batch = await provider.generateText(providerOpts);
              if (batch.text) countingOnDelta(batch.text);
              return batch;
            })();
        // Surface which model actually produced the result — mirrors batch.
        return { ...result, modelUsed: modelId };
      } catch (err: any) {
        lastErr = err;
        // #345: fallback only when NOTHING was delivered AND the failure is
        // transient — the zero-delta rule gates the batch path's condition.
        // A deterministic error, an exhausted candidate list, or any already-
        // emitted delta all fall through to the terminal throw below.
        if (emitted === 0 && i < candidates.length - 1 && isTransientProviderError(err)) {
          continue;
        }
        // AUD-F2: preserve the typed error as `cause` — mirrors batch.
        const hint = provider.fetchFailureHint ?? `${prefix} fetch failed.`;
        throw new Error(`${hint}\nOriginal error: ${err?.message ?? String(err)}`, { cause: err });
      }
    }

    // Should not be reachable: the loop always throws or returns.
    throw new Error('[cambium] generateTextStream: exhausted all model candidates without returning');
  };
}

// ── #345 (part 2, slice 2): static streaming eligibility ────────────────

/** Inputs for `isStreamEligibleFinalStep`. Everything the predicate needs
 *  is statically known BEFORE the step loop runs — eligibility never
 *  depends on runtime model behavior. */
export interface StreamEligibilityInput {
  ir: { mode?: string; policies?: any; steps?: any[] };
  /** RED-312 replay: Generate never fires (the candidate is seeded from a
   *  prior run), so there is nothing to stream. */
  isReplay: boolean;
  /** Whether the caller passed a `streamDeltas` hook. */
  hasStreamHook: boolean;
  /** Resolved corrector-declaration count (`ir.policies.correctors`). */
  correctorDeclCount: number;
}

/**
 * #345 (part 2): may the FINAL Generate step of this IR stream deltas?
 *
 * Conservative rule (issue #345 scoping, decision (a)): stream only when
 * nothing downstream can replace the step's output. Deltas are irrevocable
 * (part 1's invariant), so emitting deltas for an attempt that repair or
 * correctors then discard would violate "deltas for the final accepted
 * attempt only" — and whether an attempt is accepted is a runtime fact, so
 * the rule is static: every disqualifier is knowable from the IR before
 * execution, and validate outcomes are never consulted.
 *
 * Disqualifiers (each maps to a mechanism that can replace/adjust output):
 *  - no hook, replay run, or agentic/decision mode (different dispatch)
 *  - repair budget > 0 (DEFAULT 2): repair regeneration and the #273
 *    no-JSON re-ask can replace the first attempt's output
 *  - compound constraints / consistency extra passes: post-validation LLM
 *    machinery rewrites or adjusts the output
 *  - corrector decls: mutating correctors update `parsed` (RED-298 sweeps)
 *  - grounding.require_citations: the citations corrector mutates `parsed`
 *  - grounding.verify === 'field_values': runs regardless of require_citations
 *    (RED-392; the DSL defaults require_citations to false) — the implicit
 *    field_values corrector mutates `parsed` and fv errors drive a full
 *    repair regeneration (`parsed = repair.parsed`)
 *
 * When this returns false and the caller passed a hook, the run stays
 * fully batch — the hook simply never fires. A gen opts into streaming by
 * declaring `max_repair_attempts: 0` (or `repair.max_attempts: 0`) and none
 * of the other machinery.
 */
export function isStreamEligibleFinalStep(inp: StreamEligibilityInput): boolean {
  if (!inp.hasStreamHook) return false;
  if (inp.isReplay) return false;
  const ir = inp.ir;
  // Mirrors the dispatch branches exactly: agentic and decision have their
  // own handlers; everything else reaches handleGenerate.
  if (ir.mode === 'agentic' || ir.mode === 'decision') return false;
  if (!Array.isArray(ir.steps) || ir.steps.length === 0) return false;
  const finalStep = ir.steps[ir.steps.length - 1];
  if (!finalStep || finalStep.type !== 'Generate') return false;
  const policies = ir.policies ?? {};
  // Same resolution order as the repair loop's own policy read.
  const maxAttempts = policies.repair?.max_attempts ?? policies.max_repair_attempts ?? 2;
  if (maxAttempts !== 0) return false;
  if (policies.constraints?.compound !== undefined) return false;
  if (policies.constraints?.consistency !== undefined) return false;
  if (inp.correctorDeclCount > 0) return false;
  if (policies.grounding?.require_citations === true) return false;
  if (policies.grounding?.verify === 'field_values') return false; // RED-392: mutates + repair-regenerates without require_citations
  return true;
}

type Message = { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string };


type GenerateWithToolsResult = {
  message: { content: string | null; tool_calls?: ToolCallMessage[] };
  usage?: TokenUsage;
};

/** #228: fold `cachedPrefix` back into the FIRST user message, the way
 *  `generateText` folds it into `prompt`. Providers without
 *  `supportsPromptCacheControl` see exactly the single combined string they
 *  saw before the agentic split, in the same legacy `<prompt>\n\n<prefix>`
 *  order (C-3). Non-mutating: the agentic loop reuses one `messages` array
 *  across turns, so writing through it would corrupt the transcript. */
function foldCachedPrefixIntoMessages(messages: Message[], cachedPrefix: string): Message[] {
  const i = messages.findIndex(m => m.role === 'user');
  // No user message to attach to is a caller bug the Anthropic builder
  // throws on; here there is nothing to fold, so pass through untouched.
  if (i === -1) return messages;
  const folded = messages.slice();
  folded[i] = { ...folded[i], content: `${folded[i].content ?? ''}\n\n${cachedPrefix}` };
  return folded;
}

// Exported for the same reason `makeGenerateText` is (#228): the agentic
// runner-level flatten — providers without `supportsPromptCacheControl`
// receive the prefix folded into the first user message and no
// `cachedPrefix` field — has to be assertable without standing up runGen.
export function makeGenerateWithTools(providerRegistry: ProviderRegistry, traceSteps: any[]) {
 return async function generateWithTools(opts: {
  model: string;
  messages: Message[];
  tools: any[];
  max_tokens?: number;
  temperature?: number;
  // #299: same omission, same fix as generateText above — every agentic turn
  // ran at the model's default effort.
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  documents?: any[];
  modelOptions?: { disable_thinking?: boolean };
  fallbacks?: string[];
  // #205 (DEC-004): mock-only, see GenerateWithToolsFn's comment. Never
  // forwarded to `provider.generateWithTools` below.
  jsonSchema?: any;
  // #228: cacheable head of the first user message. Same gate + flatten as
  // generateText — see foldCachedPrefixIntoMessages above.
  cachedPrefix?: string;
  // A turn that may not call a tool. See GenerateWithToolsOpts.toolChoice.
  toolChoice?: 'none';
}): Promise<GenerateWithToolsResult & { modelUsed?: string }> {
  const documents = opts.documents ?? [];

  // RED-323 / RED-421 (DEC-B / AUD-421-3): primary-provider native-document
  // gate, BEFORE the mock short-circuit (same posture as generateText). Mock
  // bypasses provider dispatch, so the primary gate must run here; the
  // per-candidate gate below covers fallback providers.
  if (documents.length > 0) {
    const { provider: primaryPrefix } = parseModelId(opts.model);
    const primaryProvider = providerRegistry.get(primaryPrefix);
    if (primaryProvider && !primaryProvider.supportsDocuments) {
      const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
      throw new Error(
        `Provider "${primaryPrefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }
  }

  // RED-375 / RED-421: Force-mock path. Return a single turn of mock text
  // with no tool_calls so the agentic loop terminates immediately — short-
  // circuits the entire fallback chain (same reasoning as generateText mock).
  // Runs after the primary document gate above.
  if (process.env.CAMBIUM_ALLOW_MOCK === '1') {
    const lastUser = [...opts.messages].reverse().find(m => m.role === 'user');
    const promptText = typeof lastUser?.content === 'string' ? lastUser.content : '';
    // #228, same posture as the generateText mock (AUD-001): reconstruct the
    // prompt the way a non-cache-capable provider sees it, so --mock keeps
    // seeing the document the agentic split moved into `cachedPrefix`.
    const mockPrompt = opts.cachedPrefix
      ? `${promptText}\n\n${opts.cachedPrefix}`
      : promptText;
    return {
      message: { content: mockGenerate(mockPrompt, opts.jsonSchema), tool_calls: [] },
    };
  }

  // RED-421: walk candidates in order (primary then fallbacks).
  const candidates = [opts.model, ...(opts.fallbacks ?? [])];
  let lastErr: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    const { provider: prefix, name } = parseModelId(modelId);
    const disableThinking = resolveDisableThinking(name, opts.modelOptions);

    const provider = providerRegistry.get(prefix);
    if (!provider) {
      throw new Error(
        `Agentic mode: unknown provider "${prefix}". Known providers: ${providerRegistry.names().join(', ')}.`,
      );
    }

    // RED-323: fail fast if a gen with native document input hits a
    // provider that doesn't support it. Same posture as generateText.
    // RED-421: this per-candidate gate covers the FALLBACK providers; the
    // PRIMARY is gated before the mock short-circuit above (DEC-B).
    if (documents.length > 0 && !provider.supportsDocuments) {
      const kinds = [...new Set(documents.map(d => d.kind))].join(', ');
      throw new Error(
        `Provider "${prefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }

    // RED-421: emit ModelFallback trace step before trying a fallback.
    if (i > 0) {
      traceSteps.push({
        type: 'ModelFallback',
        ok: true,
        meta: {
          attempted: candidates[i - 1],
          fallback_to: modelId,
          error_class: isTransientProviderError(lastErr) ? 'transient' : 'deterministic',
          reason: lastErr instanceof Error ? lastErr.message.slice(0, 300) : String(lastErr),
        },
      });
    }

    // #228 (DEC-006): the SAME gate generateText applies above — one policy
    // for "can this provider mark a user-prompt cache breakpoint", not two.
    // When it can't, the prefix is folded back into the first user message
    // and the provider never sees a `cachedPrefix` field, so oMLX/Ollama
    // request bodies are byte-identical to pre-#228 (C-3).
    const rawPrefix = opts.cachedPrefix;
    const passPrefix = rawPrefix && provider.supportsPromptCacheControl;
    const messagesForCall = !rawPrefix || passPrefix
      ? opts.messages
      : foldCachedPrefixIntoMessages(opts.messages, rawPrefix);

    // A turn that may not call a tool keeps its tools listed only where the
    // provider can forbid the call. Everywhere else it sends no tools, which
    // is what every such turn sent before `toolChoice` existed.
    const keepToolsListed = opts.toolChoice === 'none' && provider.supportsToolChoiceNone === true;
    const toolsForCall = opts.toolChoice === 'none' && !keepToolsListed ? [] : opts.tools;

    try {
      const result = await provider.generateWithTools({
        model: name,
        messages: messagesForCall,
        tools: toolsForCall,
        ...(keepToolsListed ? { toolChoice: 'none' as const } : {}),
        max_tokens: opts.max_tokens,
        temperature: opts.temperature,
        // #299: see the generateText forward above for the byte-identity
        // argument — it holds verbatim on this path.
        effort: opts.effort,
        documents,
        modelOptions: { disable_thinking: disableThinking },
        cachedPrefix: passPrefix ? rawPrefix : undefined,
      });

      // RED-393: inline tool-call markup parsing, lifted out of the per-provider
      // branches (all three built-ins applied it identically). Some models emit
      // tool calls as markup in `content` rather than structured tool_calls
      // (RED-142 for Gemma on oMLX, same for Ollama/Anthropic). Triggers only
      // when the provider returned no structured tool_calls.
      let content = result.message.content;
      let toolCalls = result.message.tool_calls;
      if ((!toolCalls || toolCalls.length === 0) && content) {
        const parsed = parseInlineToolCalls(content);
        if (parsed.length > 0) {
          toolCalls = parsed;
          content = stripInlineToolCalls(content);
        }
      }

      return {
        message: { content, tool_calls: toolCalls },
        usage: result.usage,
        modelUsed: modelId,
      };
    } catch (err: any) {
      lastErr = err;
      if (i < candidates.length - 1 && isTransientProviderError(err)) {
        continue;
      }
      throw err;
    }
  }

  throw new Error('[cambium] generateWithTools: exhausted all model candidates without returning');
 };
}

// #275 DEC-007: makeDecide mirrors makeGenerateText's skeleton (primary-
// provider document gate before the --mock short-circuit, fallback walk,
// ModelFallback trace step) for the mode :decision request/response shape
// (`DecideOpts`/`DecideResult`, providers/types.ts DEC-006). No separate
// startup check — this dispatch is the first thing the Generate step does
// in decision mode.
export function makeDecide(providerRegistry: ProviderRegistry, traceSteps: any[]) {
 return async function decide(opts: {
  model: string;
  state: unknown;
  questions: Record<string, any>;
  documents?: any[];
  fallbacks?: string[];
 }): Promise<{ answers: Record<string, any>; usage?: TokenUsage; modelUsed?: string }> {
  const documents = opts.documents ?? [];

  // Same posture as generateText/generateWithTools (DEC-B): the PRIMARY
  // provider's document gate runs before the --mock short-circuit, so
  // --mock can't green-light a document-bearing config that would fail
  // in production. Jev is text-only (supportsDocuments: false).
  if (documents.length > 0) {
    const { provider: primaryPrefix } = parseModelId(opts.model);
    const primaryProvider = providerRegistry.get(primaryPrefix);
    if (primaryProvider && !primaryProvider.supportsDocuments) {
      const kinds = [...new Set(documents.map((d) => d.kind))].join(', ');
      throw new Error(
        `Provider "${primaryPrefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }
  }

  // #275 AUD-001/DEC-007a: primary-provider capability gate — same posture
  // as the document gate above. --mock must not green-light a config that
  // cannot run in production: a decision gen wired to a provider with no
  // decide() (e.g. an `omlx:`/`ollama:`/`anthropic:` text model) would
  // otherwise pass its golden and fail every real run, defeating the only
  // safety net decision mode has. Gate only a *resolvable* provider — an
  // unknown prefix keeps today's behaviour and optsTestProviders fakes are
  // unaffected — matching DEC-017's "runtime dispatch is the gate" now that
  // the gate also runs under mock.
  const { provider: decisionPrimaryPrefix } = parseModelId(opts.model);
  const decisionPrimaryProvider = providerRegistry.get(decisionPrimaryPrefix);
  if (decisionPrimaryProvider && !decisionPrimaryProvider.decide) {
    throw new Error(
      `Provider "${decisionPrimaryPrefix}" does not support mode :decision (no decide()). ` +
      `Declare mode :decision with a provider that implements decide (built-in: "typesafe").`
    );
  }

  // DEC-014: --mock is question-derived, deterministic, and schema-
  // consistent — never calls mockGenerate/mockOutputText. Per question:
  // choice → the first declared option key (confidence 1, that option's
  // probability 1, every other 0); boolean → probability 0 (→ false).
  // This is byte-identical to what deriveMockFromSchema(returnSchema)
  // would derive for the same fields (enum[0], boolean → false), so a
  // golden minted under mock reads as the schema mock would.
  if (process.env.CAMBIUM_ALLOW_MOCK === '1') {
    const answers: Record<string, any> = {};
    for (const [name, q] of Object.entries(opts.questions)) {
      if ((q as any).kind === 'choice') {
        const optionKeys = Object.keys((q as any).options ?? {});
        // #275 AUD-006: build on a null-prototype object so an option key
        // named "__proto__" becomes a real own property instead of a
        // silent no-op assignment to the prototype (which AJV's `required`
        // check then reads through, reporting ok:true on an output that
        // violates its own returnSchema).
        const probabilities: Record<string, number> = Object.create(null);
        optionKeys.forEach((k, i) => { probabilities[k] = i === 0 ? 1 : 0; });
        answers[name] = { kind: 'choice', choice: optionKeys[0], confidence: 1, probabilities };
      } else {
        answers[name] = { kind: 'boolean', probability: 0 };
      }
    }
    return { answers, modelUsed: opts.model };
  }

  // RED-421-style fallback walk: primary first, then fallbacks in order,
  // through the same per-run ProviderRegistry. No stickiness.
  const candidates = [opts.model, ...(opts.fallbacks ?? [])];
  let lastErr: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    const { provider: prefix, name } = parseModelId(modelId);

    const provider = providerRegistry.get(prefix);
    if (!provider) {
      throw new Error(
        `Unknown model provider "${prefix}". Known providers: ${providerRegistry.names().join(', ')}.`,
      );
    }

    // Per-candidate document gate — covers fallback providers (the primary
    // is gated above, before the mock short-circuit).
    if (documents.length > 0 && !provider.supportsDocuments) {
      const kinds = [...new Set(documents.map((d) => d.kind))].join(', ');
      throw new Error(
        `Provider "${prefix}" does not support native document input (kinds: ${kinds}). ` +
        `Switch to an anthropic: model, or pre-extract text and pass it as a plain string.`
      );
    }

    // DEC-007: a provider that doesn't implement `decide` cannot serve
    // mode :decision at all. A plain Error is deterministic (DEC-A) — it
    // stops the walk here, same as the unknown-provider/document-gate
    // checks above, rather than trying further candidates.
    if (!provider.decide) {
      throw new Error(
        `Provider "${prefix}" does not support mode :decision (no decide()). ` +
        `Declare mode :decision with a provider that implements decide (built-in: "typesafe").`
      );
    }

    // Emit a ModelFallback trace step BEFORE trying a fallback, same
    // ordering as makeGenerateText/makeGenerateWithTools.
    if (i > 0) {
      traceSteps.push({
        type: 'ModelFallback',
        ok: true,
        meta: {
          attempted: candidates[i - 1],
          fallback_to: modelId,
          error_class: isTransientProviderError(lastErr) ? 'transient' : 'deterministic',
          reason: lastErr instanceof Error ? lastErr.message.slice(0, 300) : String(lastErr),
        },
      });
    }

    try {
      const result = await provider.decide({
        model: name,
        state: opts.state,
        questions: opts.questions as any,
      });
      return { ...result, modelUsed: modelId };
    } catch (err: any) {
      lastErr = err;
      if (i < candidates.length - 1 && isTransientProviderError(err)) {
        continue;
      }
      const hint = provider.fetchFailureHint ?? `${prefix} fetch failed.`;
      throw new Error(`${hint}\nOriginal error: ${err?.message ?? String(err)}`, { cause: err });
    }
  }

  throw new Error('[cambium] decide: exhausted all model candidates without returning');
 };
}

// #205: the deterministic --mock text generator. Schema-derivation logic
// (canned framework ids → default-if-it-fits → schema-derived) lives in
// mock-output.ts, which is unit-tested in isolation; this stays a
// one-line delegate so every call site above keeps calling `mockGenerate`.
function mockGenerate(prompt: string, schema?: { $id?: string }): string {
  return mockOutputText(prompt, schema);
}

function stripThinkingTokens(text: string): string {
  // Strip <think>...</think> blocks (Qwen 3.x thinking mode artifacts)
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export function extractJsonObject(text: string, sink?: JsonExtractSink): any {
  // Strip thinking tokens first, then any non-JSON preamble.
  const cleaned = stripThinkingTokens(text);

  // Candidate start positions. The old heuristic preferred `{"` over `{\n`
  // "to skip stray braces in markdown" — but that picks an INNER object
  // whenever the top-level object is pretty-printed (`{\n  "ticker"...`),
  // slicing from the first inner `{"` to the last `}` and guaranteeing a
  // parse failure (Ornith-1.5-122B agentic run, 2026-11-03: the final
  // output began `{\n  "ticker": "MU"` and died at line 19). Try every
  // candidate in order of appearance; first parse that works wins.
  const candidates: number[] = [];
  for (const needle of ['{"', '{\n', '{']) {
    const i = cleaned.indexOf(needle);
    if (i !== -1 && !candidates.includes(i)) candidates.push(i);
  }
  candidates.sort((a, b) => a - b);
  const end = cleaned.lastIndexOf('}');
  if (candidates.length === 0 || end === -1) throw new Error('No JSON object found in model output');

  let firstErr: any;
  for (const start of candidates) {
    if (end <= start) continue;

    // #348 primary path: balanced-brace scan from this candidate. The old
    // cut-to-last-`}` slice swallowed any trailing text holding a brace —
    // a second object, a note with a `}` — and JSON.parse died with
    // "Unexpected non-whitespace character after JSON"; the runner then
    // sent ReaskForJson, which resent the WHOLE prompt (Amazon Ergo
    // Bedrock run, 2026-12: 2 of 8 attempts, ~100k prompt tokens per
    // re-ask, ~18% of the run's cost). The scan skips string contents and
    // backslash escapes, so it finds the end of the first complete object;
    // when several complete objects appear, the first one wins.
    const balancedEnd = findBalancedObjectEnd(cleaned, start);
    if (balancedEnd !== -1) {
      const res = tryParseJsonSlice(cleaned.slice(start, balancedEnd + 1));
      if (res.ok) {
        if (sink) {
          const tail = cleaned.slice(balancedEnd + 1).trim();
          if (tail.length > 0) sink.trailingChars = tail.length;
        }
        return res.value;
      }
      if (!firstErr) firstErr = res.err;
    }

    // Fallback: the legacy cut-to-last-`}` slice. It still rescues a
    // TRUNCATED response — the model never closed the top-level object,
    // and the last `}` in the fragment closes a nested one, leaving a
    // valid prefix (RED-174's ceiling gate exists because that rescue can
    // under-report content; the rescue stays, the gate owns the risk).
    // No sink report here: nothing was dropped — the model never finished.
    const res = tryParseJsonSlice(cleaned.slice(start, end + 1));
    if (res.ok) return res.value;
    if (!firstErr) firstErr = res.err;
  }
  throw firstErr ?? new Error('No JSON object found in model output');
}

/** #348: index of the `}` that closes the object starting at `start`
 *  (which must be `{`), counting brace depth while skipping string
 *  contents and backslash escapes — a `}` inside a string value does not
 *  close the object. Returns -1 when no balanced close exists before the
 *  end of the text (truncated output — the caller falls back to the
 *  legacy cut). */
function findBalancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Strict parse, then the trailing-comma lenient retry (#348: factored
 *  out of the candidate loop so both the balanced slice and the legacy
 *  cut share it). Returns the parse, or the STRICT error when both fail —
 *  the lenient failure is never the more informative one. */
function tryParseJsonSlice(slice: string): { ok: true; value: any } | { ok: false; err: any } {
  try {
    return { ok: true, value: JSON.parse(slice) };
  } catch (strictErr: any) {
    // Trailing commas before a closer are the most common LLM JSON defect —
    // strict JSON.parse rejects them and the whole run dies at the parse
    // gate. Retry the same slice with structural `,<ws>}` / `,<ws>]`
    // commas stripped (string contents are never touched).
    const lenient = stripStructuralTrailingCommas(slice);
    if (lenient !== slice) {
      try {
        return { ok: true, value: JSON.parse(lenient) };
      } catch { /* lenient also failed — report the strict error */ }
    }
    return { ok: false, err: strictErr };
  }
}

/** Remove commas that sit immediately before a `}`/`]` at JSON structure
 *  depth (string contents masked out). Returns the input unchanged when no
 *  structural trailing comma exists. */
function stripStructuralTrailingCommas(text: string): string {
  const removals: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') removals.push(i);
    }
  }
  if (removals.length === 0) return text;
  let out = '';
  let prev = 0;
  for (const r of removals) {
    out += text.slice(prev, r);
    prev = r + 1;
  }
  return out + text.slice(prev);
}

// ── runGen: programmatic library entry point (RED-243) ────────────────
//
// Replaces the all-in-one main() with a function that:
//   - takes a parsed IR + caller-injected schemas (no `import()` of any
//     contracts file from a hardcoded path)
//   - returns { ok, output, trace, runId, schemaId, ir } instead of writing
//     trace.json / output.json to disk
//   - never calls process.exit
//
// The CLI's main() (further down) reads argv, parses the IR, imports the
// app-mode contracts.ts, calls runGen, then handles the file I/O + exit
// code + stdout/stderr printing. Engine-mode callers import runGen from
// '@redwood-labs/cambium-runner' and pass their own schemas object.

export interface RunGenOptions {
  /** Pre-parsed IR (the JSON the Ruby compiler emitted). */
  ir: IR;
  /** Schemas keyed by `$id` — must contain `ir.returnSchemaId`. App-mode
   *  callers: the CLI resolves this from the app's Genfile.toml
   *  `[types].contracts` list (RED-274) — searching first by walking up
   *  from `ir.entry.source` for the nearest `Genfile.toml`, then falling
   *  back to cwd, then to `packages/cambium/src/contracts.ts` relative
   *  to cwd. Engine-mode callers pass their sibling `schemas.ts` module
   *  directly. */
  schemas: Record<string, any>;
  /** Force the deterministic mock generator instead of a live LLM.
   *
   *  ⚠️  Concurrency caveat: `mock` is bridged to the process-global
   *  `CAMBIUM_ALLOW_MOCK` env var inside `runGen` and restored in a
   *  `finally`. Two overlapping `runGen` calls — one with `mock: true`,
   *  one without — can observe each other's env-var state between the
   *  set and the restore, causing the live call to silently take the
   *  mock path. Safe for sequential callers; engine-mode hosts that
   *  need true concurrency with mixed mock settings should serialize
   *  their `runGen` calls until `mock` is threaded through to
   *  `generateText` as an explicit parameter. */
  mock?: boolean;
  /** Values for `keyed_by` slots on memory pools. Each entry is `name=value`. */
  memoryKeys?: string[];
  /** RED-287: Explicit engine-folder override. When set, the tool /
   *  action / corrector discovery scans this dir (treating its
   *  contents as siblings of the gen) in addition to the app-mode
   *  paths. When omitted, engine mode is auto-detected by walking up
   *  from `ir.entry.source` looking for `cambium.engine.json`.
   *
   *  Pass this explicitly when the IR was compiled elsewhere but the
   *  host knows which engine folder the gen came from — e.g. a host
   *  bundling a pre-compiled IR without its source tree. */
  engineDir?: string;
  /** RED-391: Override for app-root resolution. When set, `resolveAppRoot`
   *  walks up from this directory instead of `process.cwd()`. Required
   *  for pipeline sub-gen dispatch: the pipeline runner knows the
   *  workspace root, but `runGen` would otherwise resolve from
   *  whatever the host's cwd happens to be (e.g. a CI checkout for
   *  a consuming repo). Tool/action discovery under `app/tools/`
   *  needs the correct root to find custom tools. */
  appRoot?: string;
  /** RED-312: Replay checkpoint. When set, runGen SKIPS the Generate
   *  (and agentic tool-loop) step entirely and seeds the post-Generate
   *  candidate from this value, then runs the cheap/deterministic tail
   *  (validate → repair → correct → grounding) against it. This is the
   *  load-bearing primitive behind `cambium replay`: the expensive step
   *  stays paid-for; you iterate only on the tail. `undefined` (the
   *  default) means a normal run. A resolved candidate from any prior
   *  run's `output.json` (or a `--from-step` checkpoint) flows in here. */
  resumeCandidate?: unknown;
  /** RED-312: Trace annotation for the checkpoint the candidate came
   *  from (`output` by default, or a trace step type via `--from-step`).
   *  The runner does not resolve the checkpoint itself — the replay
   *  loader reads the prior trace and passes the resolved candidate in
   *  `resumeCandidate`; this string is recorded on the `ReplayResume`
   *  step for observability only. */
  resumeFromStep?: string;
  /** RED-312: Lineage. When this run is a replay of a prior run, its id
   *  is recorded as `trace.parent_run_id` so the replay chain is walkable
   *  (`run_A → run_B(parent=A) → run_C(parent=B)`). */
  parentRunId?: string;
  /** RED-287: Root for run artifacts (memory sqlite buckets live at
   *  `<runsRoot>/memory/<scope>/<key>/<name>.sqlite`). Defaults to
   *  `<engineDir>/runs` when engine mode is detected, else
   *  `<process.cwd()>/runs`. Host wrappers that centralize runs
   *  across many engines override this. */
  runsRoot?: string;
  /** RED-287: Explicit session id for memory `:session` scope. Wins
   *  over `CAMBIUM_SESSION_ID`. Defaults to auto-generated. */
  sessionId?: string;
  /** RED-299: Per-`runGen` corrector map. Merged over framework
   *  built-ins (`builtinCorrectors`) — entries
   *  here override built-ins by name, same precedence rule as
   *  pre-RED-299 `registerAppCorrectors`. Prefer this over the
   *  deprecated global register path: isolation between concurrent
   *  or sequential `runGen` calls in one process only holds when
   *  correctors are scoped per-call.
   *
   *  App-mode CLI path: `cli/cambium.mjs` loads `app/correctors/*`
   *  via `loadAppCorrectors` and passes the merged map through. Most
   *  callers never set this directly.
   *
   *  Engine-mode: host wrapper passes its own correctors map; the
   *  runner additionally scans the engine folder for sibling
   *  `*.corrector.ts` and merges those on top. */
  correctors?: Record<string, CorrectorFn>;
  /** RED-302: Per-`runGen` log-sink map (parallel to `correctors`).
   *  Merged over framework built-ins (`stdout`, `http_json`, `datadog`).
   *  App plugin sinks under `app/logs/*.log.ts` are auto-discovered
   *  and merged on top. Host wrappers set this to inject a custom
   *  backend (e.g. Honeycomb, Sentry) without a file-based plugin. */
  logSinks?: Record<string, LogSink>;
  /** #345 (part 2, slice 2): optional streaming-delta hook. When set AND
   *  the final Generate step passes `isStreamEligibleFinalStep` (static —
   *  no runtime surprises), that step dispatches via
   *  `makeGenerateTextStream` and each visible content fragment is delivered
   *  here as it arrives; on resolution the hook has delivered the step's
   *  `result.text` exactly once, in order (part 1's invariant). Every other
   *  step stays batch; an ineligible run never fires the hook. Slice 3 wires
   *  this to serve's SSE frames; library callers can pass it directly. */
  streamDeltas?: (delta: string) => void;
  /** RED-305: Declares this invocation is a scheduled fire of the
   *  named schedule declaration. Shape: `schedule:<id>[@<iso_ts>]`
   *  — e.g. `schedule:morning_digest.analyze.daily@2026-04-22T09:00:00Z`.
   *  When absent, the run is interactive.
   *
   *  The schedule id MUST match an entry in `ir.policies.schedules[]`;
   *  unknown ids fail fast at runner startup. The timestamp is
   *  optional — omit to stamp with `Date.now()` at runner start.
   *
   *  Semantic unlocks when set:
   *    - `memory :x, scope: :schedule` resolves to a per-schedule-id
   *      bucket (`runs/memory/schedule/<id>/<name>.sqlite`)
   *    - `trace.fired_by` carries the value
   *    - `ctx.fire_id` on action handlers gets `<id>:<ts>`
   *    - `log` events gain a `fired_by:schedule` ddtag */
  firedBy?: string;
  /** RED-330: explicit run id to use for this invocation. When omitted,
   *  runGen generates one (`run_<UTC>_<rand>`). Hoisted to the options
   *  so callers can emit the run dir / trace path on stderr before
   *  invoking runGen — useful for `runGenFromIr` (the CLI path) which
   *  wants every exit path to leave a discoverable artifact location.
   *  Library callers typically omit this. */
  runId?: string;
  /** RED-381 Phase E: pipeline run id for the parent pipeline when this
   *  gen is dispatched as a sub-gen of a Pipeline. Memory decls with
   *  scope: :pipeline_run use this as the bucket key. Set automatically
   *  by runPipelineFromIr; direct library callers running a gen that
   *  declares :pipeline_run memory must pass this themselves. */
  pipelineRunId?: string;
  /** RED-420: When true, persist run artifacts (ir.json, trace.json,
   *  output.json) under runs/<runId>/ before returning. Default false
   *  (opt-in). Write failures emit a trace warning and never fail the
   *  run — same stance as log sink failures. Library callers that want
   *  artifact persistence without the full runGenFromIr wrapper use this. */
  persistRun?: boolean;
  /** RED-421, TEST-ONLY: provider instances to inject into the per-run
   *  registry AFTER the built-ins and AFTER app-provider discovery (so an
   *  injected provider wins — same precedence as an app provider shadowing
   *  a built-in). Keys are model-id prefixes. Used by the multi-provider
   *  fallback integration tests to drive real ordered-failover coverage
   *  without a live network target. NOT part of the public contract and may
   *  be removed without notice; deliberately not exported in index.ts. */
  _testProviders?: Map<string, CambiumProvider>;
  /** #219: explicit path to `ruby/cambium/compile.rb`, forwarded to
   *  `enrich.ts`'s sub-agent compile spawn so it doesn't depend on
   *  `process.cwd()`. Same role as `RunPipelineFromIrOptions.compileRb`
   *  (pipeline.ts) and `invokeRetroAgent`'s `cambiumCli` (retro-agent.ts).
   *  When omitted, `runEnrichment` falls back to `CAMBIUM_COMPILE_RB`,
   *  then module-location resolution — see `compile-rb.ts#resolveCompileRb`
   *  (#242: shared by `enrich.ts`, `pipeline.ts`, `serve.ts`). */
  compileRb?: string;
}

export interface RunGenResult {
  /** Final success after validation + repair. */
  ok: boolean;
  /** Validated output (null when !ok). */
  output: any;
  /** Trace object — always present, even on failure. */
  trace: any;
  /** Generated run id. The CLI uses this to scope `runs/<id>/`. */
  runId: string;
  /** Schema $id used for validation (mirrors `ir.returnSchemaId`). */
  schemaId: string;
  /** Possibly-mutated IR (enrichments add `<field>_enriched` entries). */
  ir: IR;
  /** Human-readable failure reason (budget exceeded, validation failed). */
  errorMessage?: string;
  /** Typed failure category when `ok` is false (RED-360). Lets callers
   *  branch on the *kind* of failure without string-matching errorMessage.
   *  Other ok:false paths (document extraction, etc.) leave it undefined. */
  failureKind?: 'validation' | 'budget' | 'output_ceiling';
}

class BudgetExceededError extends Error {
  constructor(public violation: any) {
    super(`Budget exceeded: ${violation.message}`);
  }
}

// ── #274: the tool-result grounding corpus ────────────────────────────

/**
 * Collect every number the run's tools returned, from the `AgenticTurn` rows.
 *
 * DEC-004: a result contributes iff `meta.output !== undefined`. That single
 * rule separates the three cases without a policy check, because the shapes
 * already do it — a successful dispatch carries `meta: { tool, operation, input,
 * output }` (`handleToolCall`), a failed call carries `meta: { tool, input }`,
 * and a RED-184 exact-duplicate carries `meta: { tool, input, duplicate: true }`
 * with its echo under `previous_result` as a string. Only successes are data.
 *
 * Also builds the labelled scalar index DEC-007 hands to the repair pass: the
 * checker compared against these numbers, so repair is shown exactly those
 * rather than 229 KB of raw tool output — which matters more here than
 * elsewhere because agentic repair cannot ride the prompt cache (#232), so
 * every evidence byte is a fresh read.
 */
/** DEC-007: upper bound on the tool-result evidence handed to a repair prompt. */
/** SEC-F5: recursion ceiling for the tool-result walk. */
export const MAX_TOOL_WALK_DEPTH = 512;

export const MAX_TOOL_EVIDENCE_CHARS = 60000;

export function collectToolNumbers(traceSteps: any[]): {
  numbers: number[];
  evidence: string;
  stats: { dispatched: number; successful: number; failed: number; observed: number };
} {
  const numbers: number[] = [];
  const lines: string[] = [];
  const stats = { dispatched: 0, successful: 0, failed: 0, observed: 0 };
  // DEC-007 (AUD-F2): the repair evidence is capped so a tool returning a huge
  // numeric array (the ticket cites 229 KB of tool results in one turn) can't
  // blow the repair prompt up on every attempt. The cap bounds the EVIDENCE
  // TEXT ONLY — `numbers` stays complete on purpose: truncating the corpus
  // would report grounded values as ungrounded, and a false failure here buys
  // a repair that can hard-fail the run. Cost is what's bounded, not truth.
  let evidenceChars = 0;
  let evidenceTruncated = false;

  // SEC-F5: `collectToolNumbers` is called outside any try, so an unbounded
  // recursion here takes the whole run down with an opaque RangeError instead
  // of emitting a trace row. A 20 000-deep tool result parses fine — JSON.parse
  // handles it — and then kills the run. Degrade instead of crash: past the cap
  // the branch is skipped and counted, which can only under-report the corpus
  // (never invent a value).
  const walk = (
    node: any,
    path: string,
    onLeaf: (n: number, leafPath: string) => void,
    depth = 0,
  ): void => {
    if (node == null) return;
    if (depth > MAX_TOOL_WALK_DEPTH) {
      stats.observed++;
      return;
    }
    if (typeof node === 'number') {
      if (Number.isFinite(node)) onLeaf(node, path);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`, onLeaf, depth + 1));
      return;
    }
    if (typeof node === 'object') {
      for (const key of Object.keys(node)) {
        walk(node[key], path ? `${path}.${key}` : key, onLeaf, depth + 1);
      }
    }
    // Strings are deliberately not collected: DEC-002 verifies numbers only.
  };

  for (const ts of traceSteps ?? []) {
    if (ts?.type !== 'AgenticTurn') continue;
    for (const r of ts.meta?.results ?? []) {
      stats.observed++;
      // A RED-184 duplicate is answered from memory and never dispatches — that
      // is the guard's whole point — so it must not be counted as one.
      if (r?.duplicate) continue;
      stats.dispatched++;
      if (r?.output === undefined) { stats.failed++; continue; }
      stats.successful++;

      const tool = String(r.tool ?? 'tool');
      const inputPreview = JSON.stringify(r.input ?? {}).slice(0, 200);
      const found: string[] = [];
      walk(r.output, '', (n, leafPath) => {
        numbers.push(n);
        found.push(`${leafPath}: ${n}`);
      });
      if (found.length > 0) {
        // Budget the line itself, not just the count of lines: one tool call can
        // return tens of thousands of leaves, and gating only on "have already hit
        // the cap" would let a single oversized line through in full.
        const remaining = MAX_TOOL_EVIDENCE_CHARS - evidenceChars;
        if (remaining <= 0) {
          evidenceTruncated = true;
        } else {
          let line = `- ${tool}(${inputPreview}) \u2192 ${found.join(', ')}`;
          if (line.length > remaining) {
            line = line.slice(0, remaining);
            evidenceTruncated = true;
          }
          lines.push(line);
          evidenceChars += line.length;
        }
      }
    }
  }

  if (evidenceTruncated) lines.push('\u2026(truncated)');

  return { numbers, evidence: lines.join('\n'), stats };
}

/**
 * DEC-014: does a tool's declared `outputSchema` have any numeric-typed property?
 *
 * Every tool must declare one (`ToolRegistry.loadFromDir` throws otherwise), so
 * groundability is statically knowable per tool — which is what turns AUD-001's
 * silent vacuity into an actionable statement instead of a skip nobody can act
 * on. Diagnostics: a missing schema degrades to "not groundable", never a throw.
 */
export function schemaHasNumericLeaf(schema: any): boolean {
  if (schema == null || typeof schema !== 'object') return false;
  if (Array.isArray(schema)) return schema.some(schemaHasNumericLeaf);

  const t = schema.type;
  if (typeof t === 'string' && (t === 'number' || t === 'integer')) return true;
  if (Array.isArray(t) && t.some((x: any) => x === 'number' || x === 'integer')) return true;

  // Composed schemas.
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    const branch = schema[combinator];
    if (Array.isArray(branch) && branch.some(schemaHasNumericLeaf)) return true;
  }

  if (schema.properties && typeof schema.properties === 'object') {
    for (const key of Object.keys(schema.properties)) {
      if (schemaHasNumericLeaf(schema.properties[key])) return true;
    }
  }
  if (schema.items) return schemaHasNumericLeaf(schema.items);

  return false;
}

export async function runGen(opts: RunGenOptions): Promise<RunGenResult> {
  // Cast the public opaque IR to the package-private internal alias so
  // field reads below compile. One cast at the public boundary; the rest
  // of the function body is untyped-field-access-friendly via IRInternal.
  const ir: IRInternal = opts.ir as IRInternal;
  const {
    schemas: contractsMod,
    mock: mockFlag = false,
    memoryKeys = [],
    engineDir: engineDirOpt,
    appRoot: appRootOpt,
    resumeCandidate: resumeCandidateOpt,
    resumeFromStep: optsFromStep,
    parentRunId: parentRunIdOpt,
    runsRoot: runsRootOpt,
    sessionId: sessionIdOpt,
    correctors: optsCorrectors,
    logSinks: optsLogSinks,
    firedBy: optsFiredBy,
    runId: optsRunId,
    pipelineRunId: optsPipelineRunId,
    persistRun: optsPersistRun = false,
    _testProviders: optsTestProviders,
  } = opts;

  // Plumb opts.mock through to the deterministic-mock branch in
  // generateText. That branch is gated on CAMBIUM_ALLOW_MOCK=1 — the CLI
  // sets that env var directly, but a library caller passing `mock: true`
  // would otherwise hit the live LLM path. Restore the previous value
  // when runGen returns so concurrent callers and the surrounding
  // process aren't affected. Note: the env var is process-global, so
  // truly concurrent runGen() calls with conflicting mock settings can
  // race — engine-mode hosts that need that should serialize calls or
  // wait for opts.mock to be threaded down explicitly. Surfaced by
  // the RED-220 POC.
  const previousMockEnv = process.env.CAMBIUM_ALLOW_MOCK;
  if (mockFlag) process.env.CAMBIUM_ALLOW_MOCK = '1';

  // RED-330 / RED-353 follow-up (security review): a library-caller-supplied
  // `runId` joins into `runs/<runId>/...` for the eager mkdir + stderr emit
  // and into per-step trace refs. `node:path.join` normalizes `..` silently,
  // so a hostile runId like `../../etc/foo` would resolve outside the runs
  // root. Reuse the same SAFE_VALUE_RE / 128-char guard as `--memory-key`
  // and `CAMBIUM_SESSION_ID` (RED-215 phase 3). The auto-generated shape
  // trivially passes; legitimate callers are unaffected.
  if (optsRunId !== undefined) {
    validateSafeSegment('runId', optsRunId, 'opts.runId');
  }
  const runId = optsRunId ?? `run_${nowId()}_${Math.random().toString(16).slice(2, 8)}`;

  // ── Parse --fired-by / CAMBIUM_FIRED_BY (RED-305) ───────────────────
  // Shape: `schedule:<id>[@<iso_ts>]`. Absent → interactive run.
  // Unknown id against ir.policies.schedules[] → hard error.
  //
  // We validate the id eagerly so typos in cron manifests fail at the
  // CLI, not silently as unexpected memory scope behavior later.
  // The id ALSO runs through validateScheduleId (memory/keys.ts) so
  // path-traversal-via-cron-manifest is structurally impossible —
  // same belt-and-suspenders as --memory-key / CAMBIUM_SESSION_ID.
  let firedBy: { scheduleId: string; timestamp: string; fireId: string } | null = null;
  if (optsFiredBy) {
    // Strict regex: the id must be `snake.case.chunks` (no .. segments),
    // and the timestamp must not contain whitespace or control chars.
    // ISO 8601 timestamps are ≤ 30 chars; cap at 64 to leave headroom
    // for timezone offsets while rejecting pathological values that
    // would blow up DD tag limits.
    const m = String(optsFiredBy).match(
      /^schedule:([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)(?:@([^\s]{1,64}))?$/,
    );
    if (!m) {
      throw new Error(
        `Invalid --fired-by value: ${JSON.stringify(optsFiredBy)}. ` +
        `Expected shape: schedule:<id>[@<iso_timestamp>].`,
      );
    }
    const scheduleId = m[1];
    validateScheduleId(scheduleId, '--fired-by');
    const timestamp = m[2] ?? new Date().toISOString();
    const declared: any[] = ir.policies?.schedules ?? [];
    if (declared.length === 0) {
      throw new Error(
        `--fired-by was set but ${ir.entry?.class ?? 'this gen'} declares no cron schedules. ` +
        `Either remove --fired-by or declare a \`cron :...\` on the gen.`,
      );
    }
    const known = declared.find((s) => s.id === scheduleId);
    if (!known) {
      const ids = declared.map((s) => s.id).join(', ');
      throw new Error(
        `--fired-by schedule id "${scheduleId}" is not declared on ${ir.entry?.class ?? 'this gen'}. ` +
        `Known schedule ids: ${ids}.`,
      );
    }
    firedBy = {
      scheduleId,
      timestamp,
      fireId: `${scheduleId}:${timestamp}`,
    };
  }

  const trace: any = {
    run_id: runId,
    version: ir.version,
    entry: ir.entry,
    model: ir.model,
    steps: [],
    started_at: new Date().toISOString(),
  };
  if (firedBy) trace.fired_by = optsFiredBy;
  // RED-312: replay lineage. A replayed run records the run it resumed
  // from so the chain is walkable.
  if (parentRunIdOpt) trace.parent_run_id = parentRunIdOpt;
  const isReplay = resumeCandidateOpt !== undefined;

  // ── Load contracts (caller-injected, RED-243) ───────────────────────
  // RED-419 C2: a block-form `returns do … end` gen carries its schema
  // inline in the IR (`ir.returnSchema`); the symbol form name-refs into
  // the injected contracts module (`ir.returnSchemaId`). Inline wins when
  // present — the two are mutually exclusive (compile.rb emits one or the
  // other). The inline schema carries its own `$id` (stamped by compile.rb).
  // Own-property lookup only (#195 security gate F1): on a plain-object
  // contracts module, `contractsMod['__proto__']` is `Object.prototype` —
  // truthy, and AJV compiles it into a validator that accepts anything.
  // A reserved name must read as "not found", on every path the module
  // reaches this line by (Genfile-merged object, ESM namespace, fallback).
  const schema =
    ir.returnSchema ??
    (typeof ir.returnSchemaId === 'string' &&
    Object.prototype.hasOwnProperty.call(contractsMod, ir.returnSchemaId)
      ? contractsMod[ir.returnSchemaId]
      : undefined);
  if (!schema) {
    throw new Error(
      `Schema not found in injected schemas for id: ${ir.returnSchemaId}. ` +
      `Provide it via opts.schemas — app-mode CLI resolves from Genfile.toml ` +
      `[types].contracts; packages/cambium/src/contracts.ts is used only ` +
      `when no Genfile is found at all (A-002).`,
    );
  }

  const ajv = new Ajv({ allErrors: true, strict: false });
  ajv.addSchema(schema, schema.$id);
  const validate = ajv.getSchema(schema.$id);
  if (!validate) throw new Error(`AJV schema not registered: ${schema.$id}`);

  // ── Resolve tool/action discovery roots (RED-286, RED-287) ──────────
  // Engine mode (RED-287): the gen lives inside a folder marked by
  // `cambium.engine.json`. Tools, actions, and correctors live as
  // **siblings** of the gen file, not under an app/<type>/ convention.
  // Detect and scan the engine dir directly.
  //
  // App mode (RED-286): layout-aware lookup of the app-package root.
  // [workspace] Genfile → <root>/packages/cambium; [package] Genfile
  // → <root>. Falls back to the legacy <cwd>/packages/cambium when no
  // Genfile is found.
  //
  // Both roots can be present — the runner scans the engine dir when
  // the primary is engine-sourced AND still scans the app dir as a
  // secondary, so an engine invoked from inside a workspace still has
  // access to workspace-declared tools (e.g. shared wire protocols
  // tooling). Engine siblings win on name collision (loadFromDir's
  // last-write semantics).
  //
  // The explicit `opts.engineDir` wins over auto-detection — host
  // wrappers that bundle a pre-compiled IR can inject their engine
  // folder directly (the IR's `entry.source` still points at the
  // original compile location, which may not exist at host runtime).
  const engineDir = engineDirOpt ?? resolveEngineDir(ir.entry?.source);
  // RED-391: pipeline hosts pass appRoot explicitly; standalone callers
  // fall back to process.cwd() (the pre-RED-391 behavior). This is the
  // load-bearing fix for sub-gen tool discovery in external CI contexts.
  const { appPkgRoot } = resolveAppRoot(appRootOpt ?? process.cwd());

  // ── Load tool registry ──────────────────────────────────────────────
  const toolRegistry = new ToolRegistry();
  // Load framework-builtin tools first, then app-supplied, then engine
  // siblings. loadFromDir overwrites on name collision, so:
  //   engine-sibling > app plugin > framework builtin
  // (RED-221 override hook; RED-287 engine extension).
  await toolRegistry.loadFromDir(join(RUNNER_DIR, 'builtin-tools'));
  await toolRegistry.loadFromDir(join(appPkgRoot, 'app/tools'));
  if (engineDir) {
    await toolRegistry.loadFromDir(engineDir);
  }

  // ── Load action registry (RED-212) ─────────────────────────────────
  // Same load order as tools: framework-builtin first, app second,
  // engine-sibling third. Actions are invoked only by triggers (never
  // by `uses :name` on a gen), so there's no compile-time allowlist
  // to validate against.
  const actionRegistry = new ActionRegistry();
  await actionRegistry.loadFromDir(join(RUNNER_DIR, 'builtin-actions'));
  await actionRegistry.loadFromDir(join(appPkgRoot, 'app/actions'));
  if (engineDir) {
    await actionRegistry.loadFromDir(engineDir);
  }

  // ── Load provider registry (RED-393 phase 3) ───────────────────────
  // Built-ins first (anthropic/omlx/ollama), then app-supplied providers
  // under app/providers/*.ts. loadFromDir's last-write-wins means an app
  // provider shadows a built-in with the same model-id prefix — the
  // override hook, same as tools/correctors. RED-424: engine-mode hosts get
  // the same shadowing via `<prefix>.provider.ts` siblings (the discriminating
  // suffix — engine folders are flat, so a bare `.ts` can't be assumed to be a
  // provider). Load order matches tools/actions: builtin < app < engine sibling.
  // Built per-runGen so a long-lived engine-mode host gets
  // App-A-can't-leak-into-App-B isolation (RED-299 stance), and the dispatchers
  // close over THIS registry.
  const providerRegistry = buildBuiltinRegistry();
  await providerRegistry.loadFromDir(join(appPkgRoot, 'app/providers'));
  if (engineDir) {
    await providerRegistry.loadFromEngineDir(engineDir);
  }
  // RED-421, TEST-ONLY: merge injected fake providers last so they win
  // (same precedence as an app provider shadowing a built-in). The map key
  // is the model-id prefix; register() keys on provider.name, so force the
  // name to the key (mirrors loadFromDir's `{ ...provider, name: base }`).
  if (optsTestProviders) {
    for (const [prefix, provider] of optsTestProviders) {
      providerRegistry.register({ ...provider, name: prefix });
    }
  }
  // RED-421: pass trace.steps so the dispatchers can push ModelFallback steps
  // inline (the array reference is stable for the lifetime of this runGen call).
  const generateText = makeGenerateText(providerRegistry, trace.steps);
  // #345 (part 2, slice 2): the streaming counterpart — same registry, same
  // trace steps (ModelFallback rows). Only the eligible final step dispatches
  // through it; everyone else keeps the batch Fn above.
  const generateTextStream = makeGenerateTextStream(providerRegistry, trace.steps);
  const generateWithTools = makeGenerateWithTools(providerRegistry, trace.steps);
  const decide = makeDecide(providerRegistry, trace.steps);

  // ── Build per-`runGen` corrector map (RED-275, RED-287, RED-299) ─────
  // Precedence (low → high; later entries win on name collision):
  //   1. Framework built-ins (math, dates, currency, citations, field_values, tool_values)
  //   2. Legacy registerAppCorrectors map (deprecated back-compat)
  //   3. opts.correctors — the new blessed path for engine-mode hosts
  //      AND how the CLI ships app-mode correctors since RED-299
  //   4. Engine-sibling correctors discovered via loadAppCorrectors
  //      at <engineDir>/*.corrector.ts (engine-mode only)
  //
  // Pre-RED-299 this was a module-global that leaked across runGen
  // calls. The per-call map is what lets a long-lived engine-mode
  // host run App A's gen and App B's gen in one process without
  // App A's correctors shadowing App B's (silent wrong-result).
  //
  // Design: docs/GenDSL Docs/N - Engine-Mode Corrector Registry
  // Isolation (RED-281).md
  const legacyCorrectors = _getLegacyAppCorrectors();
  const correctors: Record<string, CorrectorFn> = {
    ...builtinCorrectors,
    ...legacyCorrectors,
    ...(optsCorrectors ?? {}),
  };
  // Warn when the same name appears in both the deprecated global and
  // the new opts path — opts wins silently otherwise, which is easy
  // to mis-diagnose during a migration. Cheap to compute (both maps
  // are small) and only fires for hosts still using both paths.
  if (optsCorrectors) {
    for (const name of Object.keys(optsCorrectors)) {
      if (name in legacyCorrectors) {
        console.error(
          `[cambium] corrector "${name}" appears in both legacy registerAppCorrectors and RunGenOptions.correctors; opts.correctors wins. Remove the legacy registration (RED-299).`,
        );
      }
    }
  }
  if (engineDir) {
    const engineCorr = await loadAppCorrectors(engineDir, { engineDir });
    for (const [name, fn] of Object.entries(engineCorr.correctors)) {
      correctors[name] = fn;
    }
  }

  // ── Build per-`runGen` log-sink map (RED-282 / RED-302) ────────────
  // Same precedence shape as correctors (RED-299), low → high:
  //   1. Framework built-ins (stdout, http_json, datadog)
  //   2. App plugins (app/logs/*.log.ts) — can shadow built-ins; warn
  //   3. Engine-sibling plugins (<engineDir>/*.log.ts) — authoritative
  //      for the engine folder
  //   4. opts.logSinks — explicit host intent, wins over everything
  // Isolation holds per-call.
  const logSinks: Record<string, LogSink> = { ...builtinLogSinks };
  const appPlugins = await loadAppLogSinks(appPkgRoot);
  for (const [name, fn] of Object.entries(appPlugins.sinks)) {
    if (name in builtinLogSinks) {
      console.error(`[cambium] app log sink "${name}" overrides the framework built-in`);
    }
    logSinks[name] = fn;
  }
  if (engineDir) {
    const enginePlugins = await loadAppLogSinks(engineDir, { engineDir });
    for (const [name, fn] of Object.entries(enginePlugins.sinks)) {
      logSinks[name] = fn;
    }
  }
  for (const [name, fn] of Object.entries(optsLogSinks ?? {})) {
    logSinks[name] = fn;
  }

  // Log destinations come pre-resolved from the IR (profiles inlined
  // at compile time).
  const logDestinations: LogDestination[] = (ir.policies?.log ?? []).map(
    (raw: any): LogDestination => ({
      destination: String(raw.destination),
      include: Array.isArray(raw.include) ? raw.include.map(String) : [],
      granularity: raw.granularity === 'step' ? 'step' : 'run',
      endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : undefined,
      api_key_env: typeof raw.api_key_env === 'string' ? raw.api_key_env : undefined,
      _profile: typeof raw._profile === 'string' ? raw._profile : undefined,
    }),
  );

  const toolsAllowed: string[] = ir.policies?.tools_allowed ?? [];
  // Validate that all declared tools exist in the registry
  for (const t of toolsAllowed) {
    if (!toolRegistry.get(t)) {
      throw new Error(`Tool "${t}" declared in policies.tools_allowed but not found in registry. Available: ${toolRegistry.list().join(', ')}`);
    }
  }
  // Validate that every action_call trigger references a known action.
  // Fail fast at startup rather than at signal-fire time.
  for (const t of (ir.triggers ?? [])) {
    if (t.action === 'action_call' && !actionRegistry.get(t.name)) {
      throw new Error(
        `Trigger action "${t.name}" not found in ActionRegistry. ` +
        `Available: [${actionRegistry.list().join(', ')}]`,
      );
    }
  }

  // ── Security: validate tool permissions ─────────────────────────────
  const { buildSecurityPolicy, validateAllToolPermissions } = await import('./tools/permissions.js');
  const securityPolicy = buildSecurityPolicy(ir.policies);

  // AUD-008: probe the declared exec substrate at startup so a gen that
  // requires :firecracker on a non-KVM host fails fast rather than running
  // until the first execute_code call and returning 'crashed'. The
  // checkRuntime() call is cheap — each substrate caches its available()
  // result after the first probe.
  if (securityPolicy.exec?.runtime) {
    const { checkRuntime } = await import('./exec-substrate/registry.js');
    checkRuntime(securityPolicy.exec.runtime);
  }

  const permViolations = validateAllToolPermissions(toolRegistry, toolsAllowed, securityPolicy);
  if (permViolations.length > 0) {
    for (const v of permViolations) {
      console.error(`Security violation: ${v.message}`);
    }
    trace.steps.push({
      type: 'SecurityCheck',
      ok: false,
      errors: permViolations.map(v => ({ message: v.message, tool: v.tool, permission: v.permission })),
    });
    throw new Error(`${permViolations.length} security violation(s). See trace for details.`);
  }
  // Surface policy-pack provenance (RED-214) — the IR carries `_packs`
  // arrays on policies.security/policies.budget naming any packs that
  // contributed slots. buildSecurityPolicy strips them, so read direct
  // from the IR for the trace.
  const securityPacks = (ir.policies?.security?._packs as string[] | undefined) ?? [];
  const budgetPacks   = (ir.policies?.budget?._packs   as string[] | undefined) ?? [];
  const packsMeta = (securityPacks.length || budgetPacks.length)
    ? { security: securityPacks, budget: budgetPacks }
    : undefined;

  trace.steps.push({
    type: 'SecurityCheck',
    ok: true,
    meta: { tools_checked: toolsAllowed, policy: securityPolicy, ...(packsMeta ? { packs: packsMeta } : {}) },
  });

  // ── Native document input (RED-323): extract + text-extract PDFs ────
  // Extract typed document envelopes from ir.context and, for any
  // base64_pdf entries, run text extraction via pdfjs-dist. The result
  // `groundingTextByKey` is passed into every `getGroundingDocument`
  // call in this function scope so that citation verification, semantic
  // memory, enrichments, and retro-agent context all see the PDF's
  // text content — not the raw base64 envelope. Placed BEFORE memory
  // planning so semantic memory can query against the PDF content.
  const { extractDocuments } = await import('./documents.js');
  let documents: any[] = [];
  let groundingTextByKey: Record<string, string> = {};
  try {
    const extracted = await extractDocuments(ir);
    documents = extracted.documents;
    groundingTextByKey = extracted.groundingTextByKey;
  } catch (e: any) {
    trace.steps.push({
      type: 'DocumentExtractionFailed',
      ok: false,
      errors: [{ message: e?.message ?? String(e) }],
    });
    return {
      ok: false,
      output: null,
      trace,
      runId,
      schemaId: schema.$id,
      ir,
      errorMessage: `Document extraction failed: ${e?.message ?? String(e)}`,
    };
  }

  // ── Format-aware grounding text (#169) ───────────────────────────────
  //
  // `grounded_in ... format: :markdown | :json` (or a format inferred from
  // the source path at compile time) buys the VERIFIER a second view of
  // the document: the visible text of the Markdown, the decoded strings of
  // the JSON. Without it, a model that correctly quotes `Revenue grew 12%
  // in Q3` from `Revenue grew **12%** in Q3` is told it fabricated the
  // quote, and the repair loop fires against a correct output.
  //
  // DEC-001: this text is deliberately NOT written into
  // `groundingTextByKey`. That map feeds `getGroundingDocument`, which
  // feeds prompt assembly (`buildCacheablePrefix`), every RED-175 semantic
  // repair prompt, `enrich`, and compound review — putting stripped
  // Markdown there would change what the MODEL sees (losing link URLs,
  // code fences, table structure) and move the prompt-cache key for every
  // gen that opts in. The derived view travels the verifier-only channel:
  // the corrector context.
  const groundingFormat: string | undefined = ir.policies?.grounding?.format;
  const derivedGroundingText = groundingFormat
    ? deriveGroundingText(groundingFormat, ir.context?.[ir.policies?.grounding?.source])
    : undefined;
  // A-004 (AUD-002): a FACTORY, not a shared object. Every verification
  // site gets its own instance, because `runCorrectorPipeline` hands the
  // context straight to `fn(current, context)` — workspace corrector code.
  // One object shared across five sites let a corrector that treats its
  // context as scratch space poison every later grounding check in the run,
  // in either direction: writing `derivedDocument` launders a wholly
  // fabricated citation to `ok: true` even on a gen with no `format:`, and
  // blanking `document` fails a correct one. Calling per site also restores
  // the pre-#169 read timing — `document` is read when it is used, like
  // every other `getGroundingDocument` caller in this function.
  const groundingVerifyContext = (): CorrectorContext => ({
    document: getGroundingDocument(ir, groundingTextByKey),
    ...(derivedGroundingText !== undefined ? { derivedDocument: derivedGroundingText } : {}),
    schema,
  });
  // Floor for value-level grounding verification, aimed squarely at the
  // bare-ticker case: a filing-grounded gen invoked without a filing gets a
  // document that is just the ticker symbol (a handful of characters). No
  // substantive field value can be grounded in that, so checking against it
  // manufactures failures (see the field_values branch in step 5b). Kept
  // deliberately small — a genuine, if short, grounding document (a sentence
  // or two) must still be verified.
  const MIN_GROUNDED_DOC_CHARS = 32;
  // DEC-008: no new step type. The four grounding steps carry the format
  // and whether a view was actually derived (invalid JSON derives nothing
  // and is never a run failure). Absent entirely when no format is set, so
  // existing traces are unchanged.
  const groundingFormatMeta = groundingFormat
    ? { format: groundingFormat, derived: derivedGroundingText !== undefined }
    : {};

  // ── Grounded-in pre-flight check ─────────────────────────────────────
  //
  // When a gen declares `grounded_in :source`, it's a load-bearing
  // contract: the model is told to cite from a specific doc, and
  // citations are verified against that doc post-generation. If the
  // doc is missing/empty/non-coercible, the prior behavior was:
  //   - getGroundingDocument returns '' silently
  //   - the LLM hallucinates a response from the schema shape alone
  //   - with require_citations:false → gen "succeeds" with groundless
  //     output; the contract violation never surfaces
  //   - with require_citations:true → citation validation fails AFTER
  //     the wasted LLM call; failure-mode is loud but expensive
  //
  // Make grounded_in a real contract by checking BEFORE any LLM
  // dispatch: the doc MUST resolve to non-trivially-empty content. If
  // it doesn't, fail fast with a clear error pointing the operator at
  // either --arg (standalone runs) or the pipeline `with:` binding
  // (pipeline runs) as the fix.
  //
  // Mock-mode exemption: the mock provider returns canned output keyed
  // only on schemaId; it doesn't read the doc. Pipeline / runtime tests
  // routinely chain steps where the mid-pipeline doc is the upstream
  // step's mock output (effectively empty or placeholder). The contract
  // applies to real LLM runs, not framework-plumbing tests. The
  // CAMBIUM_ALLOW_MOCK gate is the same env var --mock sets.
  const grounding = ir.policies?.grounding as { source?: string; require_citations?: boolean } | undefined;
  const mockActive = process.env.CAMBIUM_ALLOW_MOCK === '1';
  if (grounding?.source && !mockActive) {
    const source = grounding.source;
    const text = getGroundingDocument(ir, groundingTextByKey);
    // getGroundingDocument returns '' when (a) the source key is
    // missing entirely, (b) it's null/undefined, or (c) it's a typed
    // document envelope that didn't produce extracted text. All three
    // are contract violations when grounded_in is declared.
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      const ctxKeys = Object.keys(ir.context ?? {});
      const hint =
        source in (ir.context ?? {})
          ? `ir.context.${source} resolved to empty content (was: ${JSON.stringify((ir.context as any)[source])}).`
          : `ir.context.${source} is missing entirely. Found keys: [${ctxKeys.join(', ') || '(none)'}].`;
      trace.steps.push({
        type: 'GroundingMissing',
        ok: false,
        errors: [{ source, message: hint }],
      });
      return {
        ok: false,
        output: null,
        trace,
        runId,
        schemaId: schema.$id,
        ir,
        errorMessage:
          `grounded_in :${source} declared but no document found. ${hint} ` +
          `For standalone runs: pass the doc via --arg. For pipeline steps: ` +
          `bind it via \`with: { ${source}: bind(:upstream) }\` (or rename ` +
          `the upstream binding to match the grounding source).`,
      };
    }
  }

  // ── Memory (RED-215 phase 3): plan + pre-generate read ──────────────
  // Each memory decl opens its SQLite bucket, optionally reads recent
  // entries (sliding_window), and contributes a block that is appended
  // to the gen's system prompt. When the gen actually declares memory,
  // the backends are tracked in a Map wired to a per-run `process.once
  // ('exit', ...)` handler below, so every exit path — including the
  // several `process.exit(1)` bailouts in main() — flushes WAL and
  // closes handles. The handler is registered only once we know memory
  // is in play (#250: `cambium serve` calls `runGenFromIr` per
  // request in a long-lived process, so an unconditional registration
  // leaked one listener per request) and is released with `process.off`
  // at every path that reaches the explicit `closeBackends` call, so a
  // memory-using gen doesn't leak a listener either.
  let memoryPlans: MemoryPlan[] = [];
  const memoryBackends: Map<string, SqliteMemoryBackend> = new Map();
  let memoryExitHandler: (() => void) | undefined;
  // RED-215 phase 4: retro memory agents (mode :retro) are the MEMORY
  // WRITERS, not primary gens with their own memory. Skip the whole
  // memory machinery for them — a retro agent shouldn't have its own
  // memory block injected, and it shouldn't trigger a nested retro
  // invocation on its own writes_memory_via. This guard also prevents
  // infinite recursion if someone accidentally sets writes_memory_via
  // on a retro agent.
  const isRetroMode = ir.mode === 'retro';
  const memoryDecls = isRetroMode ? [] : (ir.policies?.memory ?? []);
  if (memoryDecls.length > 0) {
    const keys = parseMemoryKeys(memoryKeys);
    // RED-287: explicit opts.sessionId wins over CAMBIUM_SESSION_ID.
    // Host wrappers set this explicitly so per-tenant runs don't leak
    // into each other via an inherited env var.
    const sessionId = sessionIdOpt ?? resolveSessionId(process.env);
    // RED-287: runsRoot defaults to <engineDir>/runs for engine mode,
    // else <cwd>/runs. Host wrappers can centralize across engines by
    // passing opts.runsRoot explicitly.
    const runsRoot = runsRootOpt ?? (engineDir
      ? join(engineDir, 'runs')
      : join(process.cwd(), 'runs'));
    const memCtx = {
      input: getGroundingDocument(ir, groundingTextByKey),
      sessionId,
      keys,
      runsRoot,
      scheduleId: firedBy?.scheduleId,
      // RED-381 Phase E: when this gen is a sub-gen of a pipeline,
      // the pipeline runtime sets pipelineRunId so :pipeline_run
      // memory decls share a bucket across the pipeline's sub-gens.
      pipelineRunId: optsPipelineRunId,
    };
    memoryPlans = planMemory(memoryDecls, memCtx);
    const { block, trace: readTrace, backends } = await readMemoryForRun(memoryPlans, memCtx);
    for (const [name, b] of backends) memoryBackends.set(name, b);
    for (const t of readTrace) trace.steps.push(t);
    if (block) {
      ir.system = ir.system ? `${ir.system}\n\n${block}` : block;
    }
    memoryExitHandler = () => {
      if (memoryBackends.size > 0) closeBackends(memoryBackends);
    };
    process.once('exit', memoryExitHandler);
  }

  // RED-298: IR shape changed from Array<string> to
  // Array<{ name, max_attempts }>. Accept both so cached IRs compiled
  // before RED-298 still run — bare strings normalize to max_attempts:1
  // (today's contract). The runner always operates on the object form.
  type CorrectorDecl = { name: string; max_attempts: number };
  const correctorDecls: CorrectorDecl[] = (ir.policies?.correctors ?? []).map(
    (raw: any): CorrectorDecl => {
      // The Ruby DSL enforces max_attempts ∈ 1..3, but a host that
      // constructs IR directly (or hand-edits a compiled IR) can bypass
      // that guard. Clamp here as belt-and-suspenders — matches RED-239's
      // stance (memory TTLs enforced at both Ruby AND TS).
      const clamp = (n: number) => Math.min(3, Math.max(1, Math.floor(n)));
      if (typeof raw === 'string') return { name: raw, max_attempts: 1 };
      if (raw && typeof raw.name === 'string') {
        const n = typeof raw.max_attempts === 'number' ? clamp(raw.max_attempts) : 1;
        return { name: raw.name, max_attempts: n };
      }
      throw new Error(
        `invalid corrector declaration in IR: ${JSON.stringify(raw)}`,
      );
    },
  );
  const maxRepairAttempts = ir.policies?.max_repair_attempts ?? 2;

  // ── Repair policy (RED-139) ──────────────────────────────────────────
  const repairPolicyConfig = ir.policies?.repair ?? {};
  const repairPolicy = {
    maxAttempts: repairPolicyConfig.max_attempts ?? maxRepairAttempts,
    stopOnNoImprovement: repairPolicyConfig.stop_on_no_improvement ?? false,
    mode: repairPolicyConfig.mode ?? 'full', // 'full' | 'partial'
  };

  // ── Budget tracking ─────────────────────────────────────────────────
  // parseBudget throws on malformed budget values (fail-closed). Catch
  // here so a bad IR config produces a structured RunGenResult rather
  // than an uncaught throw. Shape mirrors DocumentExtractionFailed above.
  let budget: ReturnType<typeof parseBudget>;
  try {
    budget = parseBudget(ir.policies);
  } catch (e: any) {
    trace.steps.push({
      type: 'BudgetParseFailed',
      ok: false,
      errors: [{ message: e?.message ?? String(e) }],
    });
    // #250: this return happens before main()'s process.exit(1)
    // bailout, so the deferred exit-hook flush would never fire for
    // this path — close the memory backends synchronously here instead
    // (mirrors the normal-path `closeBackends` call below), then
    // release the exit-hook registration so it doesn't sit around for
    // the lifetime of a long-lived host like `cambium serve`.
    if (memoryExitHandler) process.off('exit', memoryExitHandler);
    if (memoryBackends.size > 0) closeBackends(memoryBackends);
    return {
      ok: false,
      output: null,
      trace,
      runId,
      schemaId: schema.$id,
      ir,
      errorMessage: `Budget config invalid: ${e?.message ?? String(e)}`,
    };
  }

  /** Track usage/tool calls from a trace step and check budget. Throws on violation. */
  function budgetTrack(step: any): void {
    trackBudgetFromTraceStep(budget, step);

    const violation = budget.check();
    if (violation) {
      trace.steps.push({
        type: 'BudgetExceeded',
        ok: false,
        meta: { violation, budget: budget.summary() },
      });
      trace.finished_at = new Date().toISOString();
      trace.final = { ok: false, schema_id: schema.$id, usage: budget.summary(), budget_exceeded: true };
      // Bubble up — runGen's outer catch turns this into a structured
      // RunGenResult and the CLI's main() handles file writes + exit code.
      throw new BudgetExceededError(violation);
    }
  }

  /**
   * Append a `handleRepair` result to the trace AND track its token
   * usage against the budget (RED-280). Use this instead of a bare
   * `trace.steps.push(repair.result)` anywhere in runGen — six repair
   * call sites exist (schema repair, Review, Consensus, corrector
   * feedback, grounding citations, grounding field-values RED-392)
   * and hand-maintained pairs had drifted: Review and the schema loop
   * called both, Consensus and grounding silently lacked the budget
   * track. Keeping the pair behind one helper makes a future seventh
   * call site structurally impossible to get wrong.
   */
  function pushRepairStep(repair: { result: any }): void {
    trace.steps.push(repair.result);
    budgetTrack(repair.result);
  }

  // Budget-rescue stash: the parsed candidate from the latest Generate /
  // validate stage, visible to the BudgetExceededError catch below. A budget
  // violation that fires AFTER the model already produced its final output
  // used to discard that output outright — three zach-stocks container runs
  // (duration 1001s/900s, 928s/900s) wrote complete 11-13k-char analyses as
  // `null`. The budget gate exists to stop SPENDING, not to destroy finished
  // work: on violation the run still fails (ok:false, failureKind 'budget',
  // exit 1), but if the candidate validates against the contract with NO
  // further model calls, the output is preserved for inspection. It skips
  // correctors and grounding checks, so a preserved output is contract-valid
  // but not value-audited — consumers must treat it as a failed run's
  // artifact, never as a green run.
  let postGenerateCandidate: any = null;

  // #274: the corpus for `grounded_in_tools` — every number the run's own tools
  // returned, plus the labelled index the repair pass is handed (DEC-007).
  // Populated only in the agentic branch, and only when the gen declares the
  // primitive, so a gen that does not use it pays nothing.
  let toolNumbers: number[] = [];
  let toolEvidence = '';
  let toolDispatchStats = { dispatched: 0, successful: 0, failed: 0, observed: 0 };

  // Wrap the orchestration so BudgetExceededError thrown from budgetTrack
  // unwinds cleanly into a `{ ok: false, ... }` result. Other exceptions
  // propagate to the caller (CLI main() rethrows after stack-trace logging).
  try {

  // ── Enrichments (pre-generate context processing) ───────────────────
  // RED-312: skipped on replay. Enrichments are sub-agent digests that
  // feed the Generate prompt and fire their own LLM calls; replay skips
  // Generate, so their output is already baked into the candidate.
  const enrichments = isReplay ? [] : (ir.enrichments ?? []);
  for (const enrichDef of enrichments) {
    const contextValue = ir.context?.[enrichDef.field];
    if (contextValue === undefined) {
      trace.steps.push({
        type: 'EnrichSkipped',
        ok: true,
        meta: { field: enrichDef.field, reason: `Field "${enrichDef.field}" not found in context` },
      });
      continue;
    }

    // RED-327: route base64_pdf envelopes through the extracted-text
    // path (populated above by extractDocuments) and skip base64_image
    // envelopes with a clear reason. Plain values pass through.
    const resolved = resolveEnrichmentInput(contextValue, enrichDef.field, groundingTextByKey);
    if (resolved.kind === 'skip') {
      trace.steps.push({
        type: 'EnrichSkipped',
        ok: false,
        meta: { field: enrichDef.field, reason: resolved.reason },
      });
      continue;
    }

    trace.steps.push({ type: 'Enrich', id: `enrich_${enrichDef.field}`, meta: { field: enrichDef.field, agent: enrichDef.agent } });

    const enrichResult = await runEnrichment(
      enrichDef, resolved.value, ir, contractsMod, generateText, extractJsonObject,
      // #219 DEV-004/DEV-005: appPkgRoot is the SAME root resolved above for
      // tool/action/provider/log-sink discovery — reused here rather than
      // re-resolved, per CLAUDE.md's app-root single-sourcing invariant. Now
      // a required positional argument (DEV-005) — there is no default to
      // silently fall back on.
      appPkgRoot, undefined, opts.compileRb,
    );

    // Add sub-agent trace steps under the enrichment
    for (const subStep of enrichResult.traceSteps) {
      trace.steps.push(subStep);
    }

    if (enrichResult.ok && enrichResult.output !== undefined) {
      // Add enriched output as a new context field (e.g., "document" → "document_enriched").
      // The original field stays intact so the parent agent still has access to the raw data.
      const enrichedKey = `${enrichDef.field}_enriched`;
      ir.context[enrichedKey] = enrichResult.output;
      trace.steps.push({
        type: 'EnrichComplete',
        ok: true,
        meta: { field: enrichDef.field, enrichedAs: enrichedKey, agent: enrichDef.agent, usage: enrichResult.usage },
      });
    } else {
      trace.steps.push({
        type: 'EnrichFailed',
        ok: false,
        meta: { field: enrichDef.field, agent: enrichDef.agent },
      });
      // Continue with raw context — enrichment failure is non-fatal
    }
  }

  // ── Execute IR steps ────────────────────────────────────────────────
  let finalParsed: any = undefined;
  let finalOk = false;
  // RED-174: set when a step stopped because its output ceiling was reached.
  // Distinct from a validation failure — nothing was validated, because
  // nothing complete was produced.
  let ceilingHit: { ceiling: number; declared: boolean; source: string } | undefined;

  // #345 (part 2, slice 2): static streaming eligibility — computed ONCE,
  // before the loop. The rule and its disqualifiers are documented on
  // `isStreamEligibleFinalStep`; an ineligible run simply never fires the
  // hook (fully batch, byte-identical behavior).
  const finalStep = ir.steps[ir.steps.length - 1];
  const streamEligible = isStreamEligibleFinalStep({
    ir,
    isReplay,
    hasStreamHook: opts.streamDeltas !== undefined,
    correctorDeclCount: correctorDecls.length,
  });

  for (const step of ir.steps) {
    if (step.type !== 'Generate') {
      trace.steps.push({ type: step.type, id: step.id, ok: false, errors: [{ message: `Unknown step type: ${step.type}` }] });
      continue;
    }

    // ── Sub-pipeline: Generate → Validate → Repair → Correct → ToolCall → Return ──

    // 1. Generate (single-call or agentic multi-turn)
    let raw: string;
    let parsed: any;
    // #273: did the agentic loop's in-conversation re-ask actually fire? Read
    // off the trace rows it would have pushed, so the terminal row's `outcome`
    // can only ever claim what the trace itself shows.
    let agenticReaskIssued = false;

    if (isReplay) {
      // RED-312 replay: skip Generate entirely (and, for agentic gens,
      // the whole tool-use loop) and seed the candidate from the prior
      // run's resolved output. The expensive step is already paid-for;
      // execution falls straight through to the cheap/deterministic
      // tail (validate → repair → correct → grounding). No LLM or tool
      // call fires here. A repair step downstream may still call the
      // model — that's the one place replay can re-pay, and only when
      // the candidate genuinely fails validation.
      parsed = resumeCandidateOpt;
      raw = typeof resumeCandidateOpt === 'string'
        ? resumeCandidateOpt
        : JSON.stringify(resumeCandidateOpt);
      trace.steps.push({
        type: 'ReplayResume',
        id: step.id,
        ok: parsed !== undefined,
        meta: {
          parent_run_id: parentRunIdOpt,
          from_step: optsFromStep ?? 'output',
          mode: ir.mode ?? 'standard',
        },
      });
    } else if (ir.mode === 'agentic') {
      const maxToolCalls = budget.limits.max_tool_calls ?? 20;
      const toolsOpenAI = toolRegistry.toOpenAIFormat(toolsAllowed);

      const agenticResult = await handleAgenticGenerate(
        step, ir, schema, toolsOpenAI, toolRegistry, toolsAllowed,
        generateWithTools, extractJsonObject, maxToolCalls,
        { policy: securityPolicy, budget, traceEvents: trace.steps },
        { documents, groundingTextByKey },
      );

      // Stash BEFORE the traceSteps walk: the final-output turn is
      // budgetTracked there, so the duration/spend violation that this stash
      // rescues from fires before any later line could run (the real
      // container failures all died in exactly this walk).
      postGenerateCandidate = agenticResult.parsed ?? null;

      trace.steps.push(agenticResult.result);
      for (const ts of agenticResult.traceSteps) {
        trace.steps.push(ts);
        budgetTrack(ts);
      }

      agenticReaskIssued = agenticResult.traceSteps.some(
        (ts: any) => ts.type === 'ReaskForJson',
      );

      // #274 STEP-005: build the grounding corpus from the tool results this run
      // actually produced. DEC-004: a result contributes iff `meta.output` is
      // present — failed calls (`meta: { tool, input }`) and RED-184 duplicates
      // (`meta: { tool, input, duplicate }`) structurally omit it, so they are
      // excluded by the same rule rather than by a policy check.
      if (ir.policies?.tool_grounding) {
        const collected = collectToolNumbers(agenticResult.traceSteps);
        toolNumbers = collected.numbers;
        toolEvidence = collected.evidence;
        toolDispatchStats = collected.stats;
      }

      raw = agenticResult.raw;
      parsed = agenticResult.parsed;
    } else if (ir.mode === 'decision') {
      const gen = await handleDecisionGenerate(step, ir, schema, decide, { documents });
      postGenerateCandidate = gen.parsed ?? null;
      trace.steps.push(gen.result);
      budgetTrack(gen.result);
      raw = gen.raw;
      parsed = gen.parsed;
    } else {
      // #345 (part 2, slice 2): the final Generate step dispatches through
      // the streaming Fn when the hook is set AND the static predicate
      // passed. Reference equality with `finalStep` is exact (IR objects are
      // distinct per step). Every other call site in this loop (re-ask,
      // repair, compound, extra passes) keeps the batch Fn by construction —
      // and the predicate disqualifies runs where those could fire at all.
      const streamHook = opts.streamDeltas;
      const genFn: GenerateTextFn =
        streamEligible && step === finalStep && streamHook
          ? (genOpts: GenerateTextDispatchOpts) =>
              generateTextStream(genOpts, streamHook)
          : generateText;
      const gen = await handleGenerate(step, ir, schema, genFn, extractJsonObject, { documents, groundingTextByKey });
      postGenerateCandidate = gen.parsed ?? null;
      trace.steps.push(gen.result);
      budgetTrack(gen.result);
      raw = gen.raw;
      parsed = gen.parsed;
    }

    // RED-174: an output ceiling is not a validation failure. The output
    // never finished existing, so there is nothing to validate and nothing
    // repair can fix — repair regenerates under the SAME `max_tokens` and
    // truncates at the same place, burning `maxAttempts` full generations
    // against a wall it cannot move. Stop here and say why.
    const genCeiling = trace.steps[trace.steps.length - 1]?.meta?.output_ceiling;
    if (genCeiling?.hit) {
      finalOk = false;
      ceilingHit = genCeiling;
      break;
    }

    // 2. Validate + Repair loop
    let ok = false;
    let errors: any[] = [];
    let prevErrorCount = Infinity;
    // #273: one semantic re-ask per gen when Generate returned no JSON.
    let noJsonReaskIssued = false;
    // #273 follow-up: what produced the candidate this iteration is about to
    // validate. A re-ask is not a repair — labelling its re-validation
    // `ValidateAfterRepair` put a row in the trace whose name claims a
    // `Repair` step that is provably absent (the no-data path never calls
    // `handleRepair`). Reset to 'repair' at the repair site so a later
    // genuine repair re-validates under its own name.
    let lastCandidateFrom: 'generate' | 'repair' | 'reask' | 'mechanical' = 'generate';

    for (let attempt = 0; attempt < 1 + repairPolicy.maxAttempts; attempt++) {
      const vResult = handleValidate(
        parsed,
        validate,
        attempt === 0
          ? 'Validate'
          : lastCandidateFrom === 'reask'
            ? 'ValidateAfterReask'
            : 'ValidateAfterRepair',
      );

      if (vResult.ok) {
        ok = true;
        errors = [];
        // Only push validate step on success if it wasn't first attempt (show the win after repair)
        if (attempt > 0) trace.steps.push(vResult);
        break;
      }

      // #275 DEC-011: a decision-mode output that fails AJV is a provider
      // or normalization bug, not a text-repair opportunity — by
      // construction the provider's answer is in-set, so handing a
      // choice-among-declared-keys to a text model re-opens the
      // invented-value hazard #273 closed. Terminal: push Validate, push
      // a deterministic no-op Repair step (#273 precedent — `ok: false`,
      // `meta.deterministic: true`, no budget spend, `handleRepair` never
      // called), and stop. `finalOk` stays false → `failureKind: 'validation'`.
      if (ir.mode === 'decision') {
        trace.steps.push(vResult);
        trace.steps.push({
          type: 'Repair',
          ok: false,
          meta: { reason: 'decision_mode', deterministic: true, attempt: 1 },
        });
        break;
      }

      errors = vResult.errors ?? [];
      const errorCount = errors.length;

      // #273: "no output" is not "wrong output". When the candidate does not
      // exist there is nothing for structural repair to reshape — handing it
      // `No data to validate` + the schema made the model INVENT the values:
      // 3 of 88 real agentic runs shipped `ok: true` with fabricated tickers
      // (AAPL → NVDA) because repair saw a schema and a task, never the tool
      // results. Re-ask the gen's own model instead — same system, same
      // cached prefix, gen model — with an explicit JSON directive. Agentic
      // runs already re-asked inside handleAgenticGenerate; if the re-ask
      // still came back empty the conversation is gone, so fail honestly
      // rather than fabricate. One re-ask; still nothing → `validation` fail.
      //
      // Runs BEFORE stop-on-no-improvement. Both end the run the same way, so
      // the ordering is about which row explains it: a re-ask that came back
      // as prose twice has identical error counts, so the improvement check
      // used to win the race and file the run as `RepairStopped`
      // (`reason: "no_improvement"`) — naming a repair that never ran, and
      // contradicting this loop's own documented terminal row. The no-data
      // class is decided here, on its own terms; everything else falls
      // through to the improvement check unchanged.
      const isNoData = errors.some((e) => e.message === 'No data to validate');
      // A decision gen never had a model-written candidate to re-ask — its
      // "output" came from decide(). Its malformed-answer class keeps the
      // pre-#273 tail (deterministic Repair row + validation fail) so the
      // DEC-009b / DEC-011 pins stay byte-identical and generateText stays
      // uncalled (decision-mode.test.ts).
      if (isNoData && ir.mode !== 'decision') {
        trace.steps.push(vResult);

        if (!noJsonReaskIssued && attempt < repairPolicy.maxAttempts && ir.mode !== 'agentic') {
          noJsonReaskIssued = true;
          const reaskStarted = Date.now();
          const reask = await handleGenerate(step, ir, schema, generateText, extractJsonObject, { documents, groundingTextByKey }, NO_JSON_REASK_DIRECTIVE);
          trace.steps.push({ ...reask.result, type: 'ReaskForJson', ms: Date.now() - reaskStarted });
          budgetTrack(reask.result);
          raw = reask.raw;
          parsed = reask.parsed;
          // RED-174: same ceiling, same outcome next attempt — stop paying.
          if (reask.result.meta?.output_ceiling?.hit) {
            ceilingHit = reask.result.meta.output_ceiling;
            break;
          }
          lastCandidateFrom = 'reask';
          // Deliberately does NOT update `prevErrorCount`: no repair ran, so
          // there is no prior attempt for the improvement check to compare
          // against. A re-asked candidate that is still unparseable comes
          // straight back here and terminates on `noJsonReaskIssued`.
          continue; // re-validate the re-asked candidate next attempt
        }
        trace.steps.push({
          type: 'ReaskForJson',
          ok: false,
          meta: {
            reason: 'no_json',
            // Agentic: normally the in-loop re-ask already ran and the loop
            // ended — nothing left to re-ask against. It can also never have
            // run (a ceiling hit skips it, RED-174), and the row must not
            // claim a re-ask that no trace row backs. Non-agentic: one re-ask
            // ran and came back without parseable JSON.
            outcome: ir.mode === 'agentic'
              ? (agenticReaskIssued ? 'reask_spent_agentic' : 'reask_not_issued_agentic')
              : 'reask_failed',
          },
        });
        ok = false;
        break;
      }

      // Stop-on-no-improvement: bail if errors aren't decreasing
      if (repairPolicy.stopOnNoImprovement && attempt > 0 && errorCount >= prevErrorCount) {
        trace.steps.push({
          type: 'RepairStopped',
          ok: false,
          meta: {
            reason: 'no_improvement',
            attempt,
            errorCount,
            prevErrorCount,
            policy: repairPolicy,
          },
        });
        break;
      }
      prevErrorCount = errorCount;

      trace.steps.push(vResult);

      // Mechanical repair before paying for an LLM repair: a misspelled
      // object key (undeclared extra X, declared-and-missing Y, near-miss
      // spelling) is a typo, not a semantic judgment. Rename and re-validate
      // in place; whatever remains goes to the LLM repair path unchanged.
      // Live on AAPL run_20261104_150117_f20c11: `technicalals` for
      // `technicals` burned both repair attempts and killed the run.
      // Same for stringified numbers under a `type: number` schema — live
      // on MP run_20261104_165552_307596, where repair 2 re-emitted every
      // number as a string and burned the last attempt.
      const mech = mechanicalTypoRenames(parsed, errors);
      if (mech.renames.length > 0) parsed = mech.output;
      const coerce = mechanicalTypeCoercions(parsed, errors);
      if (coerce.coercions.length > 0) parsed = coerce.output;
      if (mech.renames.length > 0 || coerce.coercions.length > 0) {
        raw = JSON.stringify(parsed, null, 2);
        lastCandidateFrom = 'mechanical';
        trace.steps.push({ type: 'MechanicalRepair', ok: true, meta: { renames: mech.renames, coercions: coerce.coercions } });
        const mechV = handleValidate(parsed, validate, 'ValidateAfterMechanicalRepair');
        trace.steps.push(mechV);
        ok = mechV.ok;
        errors = mechV.errors ?? [];
        if (ok) break;
      }

      // Don't repair after last attempt
      if (attempt >= repairPolicy.maxAttempts) break;

      // Repair — RED-176: structural (shape-only) repair, so the workspace
      // repair slot runs it when declared. Semantic sites below stay on the
      // gen's model — their complaint is about meaning, and answering it needs
      // the source in the prompt (RED-175).
      const preRepairParsed = parsed;
      const repair = await handleRepair(
        raw, errors, schema, ir, attempt + 1, generateText, extractJsonObject, ir.repairModel,
      );
      pushRepairStep(repair);
      // RED-174: same ceiling, same outcome next attempt — stop paying for it.
      if (repair.result.meta?.output_ceiling?.hit) {
        ceilingHit = repair.result.meta.output_ceiling;
        break;
      }
      // A repair that returns only the fields it fixed — missing root
      // `required` keys the pre-repair candidate had — is provably a
      // fragment, not a document. Live on MP run_20261104_165552_307596:
      // repair 1 returned just `{"one_off_items": [...]}` and the wholesale
      // swap destroyed 20 required keys. Overlay the fragment instead.
      if (repair.parsed && isRepairFragment(preRepairParsed, repair.parsed, schema)) {
        parsed = mergeFragment(preRepairParsed, repair.parsed);
        raw = JSON.stringify(parsed, null, 2);
        trace.steps.push({ type: 'RepairFragmentMerge', ok: true, meta: { attempt: attempt + 1 } });
      } else {
        raw = repair.raw;
        parsed = repair.parsed;
      }
      lastCandidateFrom = 'repair';
    }

    if (ceilingHit) {
      finalOk = false;
      break;
    }

    if (!ok) {
      finalOk = false;
      break;
    }

    // The candidate has passed AJV — refresh the rescue stash so a later
    // repair-phase violation (compound review, grounding) rescues the
    // validated candidate rather than the raw generate output.
    postGenerateCandidate = parsed;

    // 3. Compound constraints (review / consistency)
    const constraints = ir.policies?.constraints ?? {};

    // 3a. Compound review: LLM audits the output against the source document
    if (constraints.compound?.strategy === 'review') {
      // RED-325 Part 1: lift max_tokens / temperature / model from the
      // compound constraint declaration (set in the gen via
      // `constrain :compound, strategy: :review, max_tokens: 2000, …`)
      // and pass through to runReview. Shape comes straight from
      // ir.policies.constraints.compound — Ruby DSL captures unknown
      // kwargs into the same dict.
      const compoundConfig = {
        max_tokens: constraints.compound.max_tokens,
        temperature: constraints.compound.temperature,
        model: constraints.compound.model,
      };
      const review = await runReview(parsed, ir, schema, generateText, extractJsonObject, groundingTextByKey, compoundConfig);
      const reviewTraceEntry = {
        type: 'Review',
        ok: review.ok,
        ms: review.ms,
        // RED-325 docs review fix: spread review.meta into the trace
        // entry so skipped_reason + error reach trace.json. Pre-fix the
        // doc promised this field but the trace-write dropped it.
        meta: { issues: review.issues, raw_preview: review.raw_preview, usage: review.usage, ...review.meta },
      };
      trace.steps.push(reviewTraceEntry);
      budgetTrack(reviewTraceEntry);

      if (!review.ok) {
        // Feed review issues into a repair pass
        const reviewErrors = review.issues.map(i => ({
          message: `Review: ${i.message}`,
          instancePath: i.path,
        }));
        const repair = await handleRepair(
          JSON.stringify(parsed, null, 2), reviewErrors, schema, ir,
          maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
          // RED-175: the review complaint is about the source; give repair the
          // same task + document the checker saw.
          { documents, groundingTextByKey, task: step.prompt },
        );
        pushRepairStep(repair);

        if (repair.parsed) {
          const revalidate = handleValidate(repair.parsed, validate, 'ValidateAfterReview');
          if (revalidate.ok) {
            parsed = repair.parsed;
            trace.steps.push(revalidate);
          } else {
            trace.steps.push(revalidate);
            // Review repair failed — continue with original (review is advisory)
          }
        }
      }
    }

    // 3b. Consistency: generate N times, compare, flag disagreements
    if (constraints.consistency?.passes > 1) {
      const extraPasses = constraints.consistency.passes - 1;
      const allOutputs = [parsed];

      for (let p = 0; p < extraPasses; p++) {
        const passId = `${step.id}_pass_${p + 2}`;
        const extraGen = await handleGenerate(step, ir, schema, generateText, extractJsonObject, { documents, groundingTextByKey });
        trace.steps.push({ ...extraGen.result, id: passId });

        let extraRaw = extraGen.raw;
        let extraParsed = extraGen.parsed;

        // #273: one re-ask per consensus pass (see primary loop below).
        let extraReaskIssued = false;

        // Run the same validate + repair loop as the primary generate
        for (let attempt = 0; attempt < 1 + maxRepairAttempts; attempt++) {
          const extraV = handleValidate(extraParsed, validate,
            attempt === 0 ? 'ValidateConsensusPass' : 'ValidateConsensusPassAfterRepair');

          if (extraV.ok) {
            if (attempt > 0) trace.steps.push(extraV);
            allOutputs.push(extraParsed);
            break;
          }

          // #273: same hazard as the primary loop — a pass that produced no
          // JSON has no candidate, and structural repair would invent one.
          // Re-ask this pass's gen once (same step/schema/prefix, one extra
          // directive) before validating its answer next attempt.
          const extraIsNoData = extraV.errors?.some((e: any) => e.message === 'No data to validate');
          if (extraIsNoData) {
            trace.steps.push(extraV);
            if (!extraReaskIssued && attempt < maxRepairAttempts) {
              extraReaskIssued = true;
              const reaskStarted = Date.now();
              const extraReask = await handleGenerate(step, ir, schema, generateText, extractJsonObject, { documents, groundingTextByKey }, NO_JSON_REASK_DIRECTIVE);
              trace.steps.push({ ...extraReask.result, type: 'ReaskForJson', id: `${passId}_reask`, ms: Date.now() - reaskStarted });
              budgetTrack({ ...extraReask.result, type: 'ReaskForJson', id: `${passId}_reask`, ms: Date.now() - reaskStarted });
              extraRaw = extraReask.raw;
              extraParsed = extraReask.parsed;
              continue;
            }
            // Re-ask spent or attempts exhausted — this pass produced
            // nothing; drop it rather than feed invented values to consensus.
            break;
          }

          trace.steps.push(extraV);
          if (attempt >= maxRepairAttempts) break;

          // RED-176: structural again — consensus-pass shape failures.
          const extraRepair = await handleRepair(
            extraRaw, extraV.errors ?? [], schema, ir,
            attempt + 1, generateText, extractJsonObject, ir.repairModel,
          );
          trace.steps.push({ ...extraRepair.result, id: `${passId}_repair_${attempt + 1}` });
          extraRaw = extraRepair.raw;
          extraParsed = extraRepair.parsed;
        }
      }

      if (allOutputs.length > 1) {
        const consensus = runConsensus(allOutputs);
        trace.steps.push({
          type: 'Consensus',
          ok: consensus.ok,
          meta: {
            passes: allOutputs.length,
            disagreements: consensus.disagreements,
          },
        });

        if (!consensus.ok) {
          // Feed disagreements into repair
          const consensusErrors = consensus.disagreements.map(d => ({
            message: `Consensus: ${d.message} — values: ${JSON.stringify(d.values)}`,
            instancePath: d.path,
          }));
          const repair = await handleRepair(
            JSON.stringify(consensus.agreed, null, 2), consensusErrors, schema, ir,
            maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
            // RED-175: two passes disagreed about a value — only the source can
            // say which one is right.
            { documents, groundingTextByKey, task: step.prompt },
          );
          pushRepairStep(repair);

          if (repair.parsed) {
            const revalidate = handleValidate(repair.parsed, validate, 'ValidateAfterConsensus');
            if (revalidate.ok) {
              parsed = repair.parsed;
            }
            trace.steps.push(revalidate);
          }
        } else {
          parsed = consensus.agreed;
        }
      }
    }

    // 4. Correctors (deterministic post-validation transforms + verification)
    //
    // #266: the declaration-order pass below runs 1–2 times — a second pass
    // fires only when the first moved bytes, so no approval is ever stale
    // w.r.t. what ships (regression and its flag land in the same trace).
    //
    // RED-298 reworked this block from "run all correctors in one pass,
    // one repair attempt on combined issues" to a per-corrector loop with
    // per-corrector `max_attempts`. Two reasons:
    //
    // 1. Correctness fix: the pre-RED-298 loop re-validated schema after
    //    a corrector-feedback Repair but did NOT re-run the corrector.
    //    A regex-verification corrector that flagged a bad regex would
    //    get its issues fed into Repair; the LLM would produce new
    //    schema-valid output; the runner would claim "healed" without
    //    ever re-checking whether the corrector's actual concern was
    //    addressed. Now: every successful schema revalidate after Repair
    //    is followed by a `CorrectAfterRepair` re-run so "healed" is
    //    observable instead of assumed.
    //
    // 2. Ergonomics: hard corrector-verified problems (regex synthesis
    //    is the clean example) can survive one repair attempt but heal
    //    within 2–3. Each declared corrector can opt into a higher
    //    `max_attempts` (ceiling 3, enforced at compile time). Default
    //    remains 1 — today's contract for every existing gen.
    //
    // Design note: docs/GenDSL Docs/N - Corrector Multi-Attempt (RED-296).md
    // Local break flag — `finalOk` is the whole-run state and only
    // flips to `true` much later in the pipeline (line 1226 range).
    // We can't use it to detect "schema broke inside THIS corrector
    // loop," so track that with a local variable.
    let correctorSchemaBroke = false;
    // #266 (bounded fixed point): the declaration-order pass below runs
    // 1–3 times. A repeat fires only when the last pass moved bytes, so no
    // corrector's approval is stale w.r.t. what ships — at BOTH sites: the
    // initial pass and #214's re-verify pass live inside one declaration-order
    // sweep, so one loop closes both (DEC-013's "design it once" instruction).
    //
    // Termination: fixed cap, no convergence claim — 3 passes × N correctors ×
    // (1 verify + ≤3 repairs each, `max_attempts` still clamped [1,3]). Every
    // repair still routes through pushRepairStep → budgetTrack, so the per_run
    // token cap stays the backstop. Honest correctors (each touches only its
    // own field) converge on pass 2: pass 2 re-verifies everything the last
    // mutation touched, finds nothing, and the loop exits — one extra
    // verification sweep of cost, zero extra repairs.
    // ponytail: single-corrector gens keep byte-identical traces — with no
    // earlier peer there is nothing to regress. Ceiling = correctors that
    // fight each other past three passes; those end in the flag row below.
    const maxSweeps = correctorDecls.length > 1 ? 3 : 1;
    for (let sweep = 0; sweep < maxSweeps && !correctorSchemaBroke; sweep++) {
      let mutatedThisSweep = false;

      for (let correctorIndex = 0; correctorIndex < correctorDecls.length; correctorIndex++) {
        const decl = correctorDecls[correctorIndex];
        const correctorName = decl.name;
        const maxAttempts = decl.max_attempts;

        // #214 (DEC-001): correctors that already completed, in declaration
        // order. After a repair accepted on THIS corrector's behalf, each
        // of these re-verifies (verification-only — their own repair loops
        // are never re-entered, DEC-002) before the existing same-corrector
        // rerun closes the pass. Empty for the first-declared corrector —
        // nothing earlier exists to regress, so the pass degenerates to
        // pre-#214 behavior exactly (byte-identical for single-corrector gens).
        const earlierDecls = correctorDecls.slice(0, correctorIndex);

        // Initial pass: run just this corrector so the trace distinguishes
        // it from any peers. Issues from the pipeline drive the repair
        // loop; a `corrected: true` mutating-corrector result updates
        // `parsed` and triggers a silent schema revalidate (only the
        // failure case is loud — matches pre-RED-298 observability).
        const correctResult = handleCorrect(
          parsed, [correctorName], groundingVerifyContext(), correctors,
        );
        trace.steps.push(correctResult);

        if (correctResult.meta?.corrected) {
          parsed = correctResult.output;
          mutatedThisSweep = true;
          const revalidate = handleValidate(parsed, validate, 'ValidateAfterCorrect');
          if (!revalidate.ok) {
            trace.steps.push(revalidate);
            correctorSchemaBroke = true;
            break;
          }
        }

        let correctorErrors = (correctResult.meta?.issues ?? [])
          .filter((i: any) => i.severity === 'error');
        let attemptsMade = 0;
        // #214 (DEC-002): regressions earlier correctors surface after an
        // accepted repair fold into THIS corrector's own attempt budget —
        // no corrector's own loop is ever re-entered. Keyed by corrector
        // name, overwritten every re-verify pass with that pass's
        // error-severity issues (healed → deleted), so exhaustion
        // accounting below always reflects the latest pass, never a stale
        // one.
        const regressedEarlier = new Map<string, any[]>();

        while (
          (correctorErrors.length > 0 || [...regressedEarlier.values()].some(issues => issues.length > 0)) &&
          attemptsMade < maxAttempts
        ) {
          attemptsMade += 1;

          // #214 (DEC-006): this corrector's own lines stay byte-identical
          // to pre-#214; earlier-corrector regressions get an explicit
          // attribution label so the repair model can tell the two issue
          // classes apart. Empty on attempt 1 (a regression can only be
          // discovered AFTER a repair is accepted, below).
          const repairErrors = [
            ...correctorErrors.map((i: any) => ({
              message: `Corrector: ${i.message}`,
              instancePath: i.path,
            })),
            ...[...regressedEarlier.entries()].flatMap(([name, issues]) =>
              issues.map((i: any) => ({
                message: `Corrector ${name} (regressed by repair): ${i.message}`,
                instancePath: i.path,
              })),
            ),
          ];
          const repair = await handleRepair(
            JSON.stringify(parsed, null, 2), repairErrors, schema, ir,
            maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
            // RED-175: same document handleCorrect just verified against.
            { documents, groundingTextByKey, task: step.prompt },
          );
          pushRepairStep(repair);

          if (!repair.parsed) break; // Repair produced no usable JSON.

          const revalidate = handleValidate(
            repair.parsed, validate, 'ValidateAfterCorrectorRepair',
          );
          trace.steps.push(revalidate);
          if (!revalidate.ok) break; // Repair broke schema; keep pre-repair parsed.

          parsed = repair.parsed;
          mutatedThisSweep = true;

          // #214 (DEC-001/DEC-003/DEC-004): re-verify every earlier
          // corrector, in declaration order, BEFORE this corrector's own
          // rerun below — each sees its predecessors' output, exactly like
          // the initial pass. Mutations propagate exactly like the two
          // existing sites in this loop (silent revalidate; failure aborts
          // the whole corrector block).
          for (const earlierDecl of earlierDecls) {
            const earlierName = earlierDecl.name;
            const earlierRerun = handleCorrect(
              parsed, [earlierName], groundingVerifyContext(), correctors,
            );
            const earlierStillErrors = (earlierRerun.meta?.issues ?? [])
              .filter((i: any) => i.severity === 'error');
            trace.steps.push({
              type: 'CorrectReverifyEarlier',
              ok: earlierStillErrors.length === 0,
              // Sweep 0 rows are byte-identical to pre-#266; later sweeps are
              // the same check on later bytes, so say which sweep it belongs to
              // and keep `id` unique across them.
              id: `correct_reverify_earlier_${earlierName}_${correctorName}_${attemptsMade}${sweep > 0 ? `_s${sweep + 1}` : ''}`,
              meta: {
                corrector: earlierName,
                reverify_for: correctorName,
                attempt: attemptsMade,
                corrected: earlierRerun.meta?.corrected ?? false,
                issues: earlierRerun.meta?.issues ?? [],
                ...(sweep > 0 ? { sweep: sweep + 1 } : {}),
              },
            });

            if (earlierRerun.meta?.corrected) {
              parsed = earlierRerun.output;
              mutatedThisSweep = true;
              const postMutate = handleValidate(parsed, validate, 'ValidateAfterCorrect');
              if (!postMutate.ok) {
                trace.steps.push(postMutate);
                correctorSchemaBroke = true;
                break;
              }
            }

            if (earlierStillErrors.length > 0) {
              regressedEarlier.set(earlierName, earlierStillErrors);
            } else {
              regressedEarlier.delete(earlierName);
            }
          }
          if (correctorSchemaBroke) break;

          // Accept the repaired output and re-run THIS corrector to see
          // whether the repair actually healed its concern. This is the
          // RED-298 correctness fix — now running LAST (DEC-001) so its
          // verdict refers to bytes the earlier-corrector pass above may
          // have already mutated.
          const rerun = handleCorrect(
            parsed, [correctorName], groundingVerifyContext(), correctors,
          );
          const stillErrors = (rerun.meta?.issues ?? [])
            .filter((i: any) => i.severity === 'error');
          trace.steps.push({
            ...rerun,
            type: 'CorrectAfterRepair',
            ok: stillErrors.length === 0,
          });

          // Mutating corrector on re-run: propagate + silent schema check,
          // same stance as the initial pass.
          if (rerun.meta?.corrected) {
            parsed = rerun.output;
            mutatedThisSweep = true;
            const postMutate = handleValidate(parsed, validate, 'ValidateAfterCorrect');
            if (!postMutate.ok) {
              trace.steps.push(postMutate);
              correctorSchemaBroke = true;
              break;
            }
          }

          correctorErrors = stillErrors;
        }

        // Loop exhausted with errors still pending — emit the terminal
        // observability step so downstream consumers (and `jq .steps[] |
        // select(.ok == false)`) can see the framework gave up. Does not
        // fail the run; the output is still schema-valid. Policy "refuse
        // on unhealed errors" is the caller's job, not the runner's.
        //
        // Gated on !correctorSchemaBroke: if a mutating corrector on re-run
        // broke schema, the loop exits via `break` without updating
        // `correctorErrors`, which would otherwise spuriously emit
        // CorrectAcceptedWithErrors on a run that's about to finalOk:false
        // via the outer step loop. That would pollute the trace with a
        // "corrector gave up" signal for a run that actually failed on a
        // different axis.
        if (!correctorSchemaBroke) {
          if (correctorErrors.length > 0) {
            trace.steps.push({
              type: 'CorrectAcceptedWithErrors',
              ok: false,
              id: `correct_accepted_with_errors_${correctorName}`,
              meta: {
                corrector: correctorName,
                attempts_made: attemptsMade,
                max_attempts: maxAttempts,
                unhealed_issues: correctorErrors,
                ...(sweep > 0 ? { sweep: sweep + 1 } : {}),
              },
            });
          }

          // #214 (DEC-005): an earlier corrector regressed by this
          // corrector's repair and never healed by loop exit gets its own
          // terminal row — same shape as the row above, plus
          // `regressed_during`, carrying THIS corrector's attempt numbers
          // (the budget that governed the fold, DEC-002).
          for (const [regressedName, issues] of regressedEarlier) {
            if (issues.length === 0) continue;
            trace.steps.push({
              type: 'CorrectAcceptedWithErrors',
              ok: false,
              id: `correct_accepted_with_errors_${regressedName}_regressed_during_${correctorName}`,
              meta: {
                corrector: regressedName,
                attempts_made: attemptsMade,
                max_attempts: maxAttempts,
                unhealed_issues: issues,
                regressed_during: correctorName,
                ...(sweep > 0 ? { sweep: sweep + 1 } : {}),
              },
            });
          }
        }

        if (correctorSchemaBroke) break; // Schema broke inside this iteration.
      }

      // Converged → every corrector has now spoken on the bytes that ship.
      // Stopped with bytes still moving → flag it, never ship the stale
      // approval silently (#266 acceptance: "unflagged" is the bug).
      if (!mutatedThisSweep) break;
      if (sweep === maxSweeps - 1 && maxSweeps > 1) {
        trace.steps.push({
          type: 'CorrectSweepExhausted',
          ok: false,
          id: 'correct_sweep_exhausted',
          meta: { sweeps: maxSweeps, correctors: correctorDecls.map((d: any) => d.name) },
        });
      }
    }

    if (correctorSchemaBroke) {
      // Propagate to the outer step loop — matches pre-RED-298 behavior
      // where a schema-breaking corrector aborted the whole run.
      finalOk = false;
      break;
    }

    // 5. Grounding: citation enforcement (auto-registered when grounded_in is declared)
    const grounding = ir.policies?.grounding;
    if (grounding?.require_citations) {
      const citResult = handleCorrect(parsed, ['citations'], groundingVerifyContext(), correctors);
      // RED-323 fix: handleCorrect now shallow-merges each corrector's
      // `meta` into its result, so `citationResult` is properly
      // available here (previously dropped, leaving `ok` defaulting
      // to true regardless of actual verification). Issues live at
      // `citResult.meta.issues` — the earlier `citResultAny.issues`
      // fallback path was dead code and has been removed.
      const citationResult = citResult.meta?.citationResult;
      const allIssues = citResult.meta?.issues ?? [];

      trace.steps.push({
        ...citResult,
        type: 'GroundingCheck',
        // If the citations corrector produced a structured result, trust
        // its allValid flag. Otherwise (defensive: corrector didn't run
        // or threw), treat absence of error-severity issues as pass.
        ok: citationResult
          ? citationResult.allValid
          : !allIssues.some((i: any) => i.severity === 'error'),
        meta: {
          ...citResult.meta,
          ...groundingFormatMeta,
          passed: citationResult?.passed?.length ?? 0,
          failed: citationResult?.failed?.length ?? 0,
          missing: citationResult?.missing?.length ?? 0,
          totalChecked: citationResult?.totalChecked ?? 0,
          details: citationResult?.failed ?? [],
        },
      });

      const citErrors = allIssues.filter((i: any) => i.severity === 'error');
      if (citErrors.length > 0) {
        // Feed citation errors into repair
        const repairErrors = citErrors.map((i: any) => ({
          message: `Grounding: ${i.message}`,
          instancePath: i.path,
        }));
        const repair = await handleRepair(
          JSON.stringify(parsed, null, 2), repairErrors, schema, ir,
          maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
          // RED-175: the hole. Repair used to be told a quote is not in the
          // source without being shown the source, so deleting the citation was
          // the only legal move. Now it can restore a verbatim quote.
          { documents, groundingTextByKey, task: step.prompt },
        );
        pushRepairStep(repair);

        if (repair.parsed) {
          const revalidate = handleValidate(repair.parsed, validate, 'ValidateAfterGrounding');
          if (revalidate.ok) {
            parsed = repair.parsed;
            trace.steps.push(revalidate);
            // RED-398: re-verify citations after repair, before accepting output.
            // RED-175: the re-verify used to be satisfied by deletion — repair
            // dropped the citations, nothing was left to check, and the run came
            // back "grounded" with nothing grounded. Count the citations on both
            // sides of the repair: fewer after means the "fix" was a deletion,
            // and a deletion is not a pass.
            const citationsBefore = citationResult?.totalChecked ?? 0;
            const citRerun = handleCorrect(parsed, ['citations'], groundingVerifyContext(), correctors);
            const citRerunResult = citRerun.meta?.citationResult;
            const citStillErrors = (citRerun.meta?.issues ?? []).filter((i: any) => i.severity === 'error');
            const citationsAfter = citRerunResult?.totalChecked ?? 0;
            const citationsDeleted = citationsAfter < citationsBefore;
            trace.steps.push({
              ...citRerun,
              type: 'GroundingCheckAfterRepair',
              ok: citationsDeleted ? false
                : (citRerunResult ? citRerunResult.allValid : citStillErrors.length === 0),
              meta: {
                ...citRerun.meta,
                ...groundingFormatMeta,
                citations_before: citationsBefore,
                citations_after: citationsAfter,
                deleted_by_repair: citationsDeleted,
                passed: citRerunResult?.passed?.length ?? 0,
                failed: citRerunResult?.failed?.length ?? 0,
                missing: citRerunResult?.missing?.length ?? 0,
                totalChecked: citationsAfter,
                details: citRerunResult?.failed ?? [],
              },
            });
            // Fail closed: `require_citations` asked for provenance in the output,
            // so shipping an output that lost it is not a successful run.
            if (citationsDeleted) {
              finalOk = false;
              break;
            }
          } else {
            trace.steps.push(revalidate);
            // Grounding repair failed — continue with original
          }
        }
      }
    }

    // 5b. RED-392: Field-values verification (when grounded_in verify: :field_values)
    if (grounding?.verify === 'field_values') {
      const fvContext: CorrectorContext = groundingVerifyContext();
      // A grounding document shorter than this cannot contain ANY substantive
      // field value, so every check against it fails by construction. This is
      // not a contract violation: the gen contract for a filing-grounded gen
      // with a bare ticker (NTDOY-style degradation, and zach-stocks' own gen
      // comment) is that the filing blocks are OMITTED and the verification
      // checks nothing. When the model populates them anyway, failing 27
      // values against a 3-character document buys two full repair
      // generations and a `deleted_by_repair` hard-fail — the run dies for
      // an ungroundable input rather than degrading. Skip the value-level
      // verification instead; the GroundingMissing pre-flight above still
      // catches a truly absent document.
      const fvDocChars = String(fvContext.document ?? '').trim().length;
      if (fvDocChars < MIN_GROUNDED_DOC_CHARS) {
        trace.steps.push({
          type: 'GroundingFieldValueCheck',
          ok: true,
          meta: {
            skipped: 'no substantive grounding document',
            doc_chars: fvDocChars,
            min_doc_chars: MIN_GROUNDED_DOC_CHARS,
            passed: 0, failed: 0, skipped_values: 0, totalChecked: 0, details: [],
          },
        });
      } else {
      const gf = grounding as { fields?: string[] };
      if (Array.isArray(gf.fields) && gf.fields.length > 0) {
        fvContext.fields = gf.fields.map(String);
      }
      const fvResult = handleCorrect(parsed, ['field_values'], fvContext, correctors);
      const fieldValuesResult = fvResult.meta?.fieldValuesResult;
      const fvIssues = fvResult.meta?.issues ?? [];

      trace.steps.push({
        ...fvResult,
        type: 'GroundingFieldValueCheck',
        ok: fieldValuesResult
          ? fieldValuesResult.allValid
          : !fvIssues.some((i: any) => i.severity === 'error'),
        meta: {
          ...fvResult.meta,
          ...groundingFormatMeta,
          passed: fieldValuesResult?.passed?.length ?? 0,
          failed: fieldValuesResult?.failed?.length ?? 0,
          skipped: fieldValuesResult?.skipped?.length ?? 0,
          totalChecked: fieldValuesResult?.totalChecked ?? 0,
          details: fieldValuesResult?.failed ?? [],
        },
      });

      const fvErrors = fvIssues.filter((i: any) => i.severity === 'error');
      if (fvErrors.length > 0) {
        // Feed field-value errors into repair
        const repairErrors = fvErrors.map((i: any) => ({
          message: `Grounding: ${i.message}`,
          instancePath: i.path,
        }));
        const repair = await handleRepair(
          JSON.stringify(parsed, null, 2), repairErrors, schema, ir,
          maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
          // RED-175: same for value-level grounding.
          { documents, groundingTextByKey, task: step.prompt },
        );
        pushRepairStep(repair);

        if (repair.parsed) {
          const revalidate = handleValidate(repair.parsed, validate, 'ValidateAfterGroundingValues');
          if (revalidate.ok) {
            parsed = repair.parsed;
            trace.steps.push(revalidate);
            // GR-1: a grounding repair re-emits the WHOLE output, so fields a
            // deterministic corrector added to the pre-repair bytes (phase,
            // candidate_status, gate_version — live on NTDOY, 2026-11-03) are
            // gone unless every corrector re-runs on the repaired bytes. Same
            // invariant as #214's CorrectReverifyEarlier at the corrector-repair
            // site: an accepted repair re-verifies ALL correctors, not just the
            // one that triggered it. Verification-only: mutations apply, no LLM
            // repair is re-entered here. `field_values` is skipped in this loop
            // — its guarded rerun below is the deletion guard (RED-398).
            //
            // #327-1: a mutation that ships from here used to reach the
            // field_values rerun without an AJV re-check. Deterministic
            // correctors are safe-by-construction on prior bytes, but the
            // repaired bytes are NEW — revalidate on mutation, same contract
            // as the main corrector loop's ValidateAfterCorrect. Reuses that
            // step type (same semantic, no new trace vocabulary). Fail-closed:
            // schema-broken bytes never ship, matching correctorSchemaBroke.
            let reverifySchemaBroke = false;
            for (const decl of correctorDecls) {
              if (decl.name === 'field_values') continue;
              const reverify = handleCorrect(parsed, [decl.name], fvContext, correctors);
              if (reverify.meta?.corrected) {
                parsed = reverify.output ?? parsed;
                const revalidate = handleValidate(parsed, validate, 'ValidateAfterCorrect');
                if (!revalidate.ok) {
                  trace.steps.push(revalidate);
                  reverifySchemaBroke = true;
                  break;
                }
              }
              trace.steps.push({
                type: 'CorrectReverifyAfterGroundingRepair',
                ok: true,
                id: `correct_reverify_after_grounding_repair_${decl.name}`,
                meta: {
                  corrector: decl.name,
                  corrected: reverify.meta?.corrected ?? false,
                  issues: reverify.meta?.issues ?? [],
                },
              });
            }
            if (reverifySchemaBroke) {
              finalOk = false;
              break;
            }
            // RED-398: re-verify field-values after repair, before accepting output.
            // RED-175: same deletion guard as the citations path — a repaired
            // output that carries fewer GROUNDED values than the one we started
            // from lost content instead of correcting it. Count PASSED values,
            // not totalChecked: values that FAILED the grounding check are
            // fabrications, and a repair that drops them is the fix working
            // (live on AAPL, 2026-11-04: the repair deleted exactly the 8
            // ungrounded guidance fields, kept all 15 grounded ones, and the
            // old totalChecked guard killed a fully valid output as
            // deleted_by_repair).
            const groundedBefore = fieldValuesResult?.passed?.length ?? 0;
            const fvRerun = handleCorrect(parsed, ['field_values'], fvContext, correctors);
            const fvRerunResult = fvRerun.meta?.fieldValuesResult;
            const fvStillErrors = (fvRerun.meta?.issues ?? []).filter((i: any) => i.severity === 'error');
            const groundedAfter = fvRerunResult?.passed?.length ?? 0;
            const valuesDeleted = groundedAfter < groundedBefore;
            trace.steps.push({
              ...fvRerun,
              type: 'GroundingFieldValueCheckAfterRepair',
              ok: valuesDeleted ? false
                : (fvRerunResult ? fvRerunResult.allValid : fvStillErrors.length === 0),
              meta: {
                ...fvRerun.meta,
                ...groundingFormatMeta,
                values_before: groundedBefore,
                values_after: groundedAfter,
                total_before: fieldValuesResult?.totalChecked ?? 0,
                total_after: fvRerunResult?.totalChecked ?? 0,
                deleted_by_repair: valuesDeleted,
                passed: fvRerunResult?.passed?.length ?? 0,
                failed: fvRerunResult?.failed?.length ?? 0,
                skipped: fvRerunResult?.skipped?.length ?? 0,
                totalChecked: fvRerunResult?.totalChecked ?? 0,
                details: fvRerunResult?.failed ?? [],
              },
            });
            if (valuesDeleted) {
              finalOk = false;
              break;
            }
          } else {
            trace.steps.push(revalidate);
          }
        }
      }
      } // end substantive-document branch
    }

    // 5c. #274: Tool-values verification (`grounded_in_tools`).
    //
    // Mirrors 5b's structure gate for gate: check, one semantic repair on the
    // gen's model, AJV revalidation, every declared corrector re-verifying the
    // repaired bytes, then a guarded rerun whose deletion guard fails the run.
    // The haystack is the run's own tool results rather than a grounding
    // document, so this sits beside 5b rather than inside it — a gen may declare
    // either, both, or neither, independently.
    const toolGrounding = ir.policies?.tool_grounding as { fields?: string[] } | undefined;
    if (toolGrounding) {
      // AUD-F3: `compile.rb` already refuses this combination, but the IR is a
      // distributable artifact (#195) and a hand-built or hand-edited one never
      // passes through the compiler. Without this, a non-agentic gen carrying
      // `tool_grounding` dispatches no tools, finds an empty corpus, and reports
      // a vacuous green skip — a promise that doesn't hold. Closed IRs refuse
      // malformed input rather than guess (see `ir-artifact.ts#assertGenIr`).
      if (ir.mode !== 'agentic') {
        throw new Error(
          `grounded_in_tools requires mode :agentic, but this IR declares ` +
            `policies.tool_grounding on mode '${ir.mode ?? 'standard'}'. ` +
            `Recompile from source — a hand-built IR cannot carry this primitive.`,
        );
      }

      // AUD-006: the SAME base 5b uses. Item 4's re-verify loop hands this
      // context to the gen's *declared* correctors, and a bare literal would
      // starve them of the grounding document — `runCorrectorPipeline` turns a
      // resulting throw into an error issue that is logged without failing the
      // run, a silent divergence from the main loop's view.
      const tgContext: CorrectorContext = { ...groundingVerifyContext() };
      tgContext.toolNumbers = toolNumbers;
      const tgf = toolGrounding as { fields?: string[] };
      if (Array.isArray(tgf.fields) && tgf.fields.length > 0) {
        tgContext.fields = tgf.fields.map(String);
      }

      // DEC-014: which tools that actually dispatched can ground at all. Every
      // tool must declare an outputSchema, so this is known without running
      // anything. Diagnostics — a missing entry degrades, never throws.
      const dispatchedNames = new Set<string>();
      for (const ts of trace.steps) {
        if (ts?.type !== 'AgenticTurn') continue;
        for (const r of ts.meta?.results ?? []) {
          if (r?.tool) dispatchedNames.add(String(r.tool));
        }
      }
      const groundableTools: string[] = [];
      const nonGroundableTools: string[] = [];
      for (const name of [...dispatchedNames].sort()) {
        let def: any;
        try { def = toolRegistry.get(name); } catch { def = undefined; }
        if (def && schemaHasNumericLeaf(def.outputSchema)) groundableTools.push(name);
        else nonGroundableTools.push(name);
      }
      const toolGroundingMeta = {
        groundable_tools: groundableTools,
        non_groundable_tools: nonGroundableTools,
      };

      // DEC-011: an empty corpus is three different situations, and one
      // `tool_calls: 0` cannot represent them. Naming which one is the whole
      // point — a skip must not be able to masquerade as "no tools were called".
      let skipReason: string | null = null;
      if (toolDispatchStats.dispatched === 0 && toolDispatchStats.successful === 0) {
        skipReason = 'no tool calls';
      } else if (toolDispatchStats.successful === 0) {
        skipReason = 'no successful tool calls';
      } else if (toolNumbers.length === 0) {
        skipReason = 'tool results contained no numeric values';
      }

      if (skipReason) {
        // SEC-F2: total tool failure is NOT a pass. A gen that declared
        // `grounded_in_tools` asked not to ship unverified numbers, and a run
        // whose every dispatch failed is precisely when the model has no data
        // and invents the most. The other two skip reasons stay green: nothing
        // was dispatched, or the tools answered with prose (DEC-002 verifies
        // numbers only) — neither is a dispatch failure.
        const tgAllDispatchesFailed = skipReason === 'no successful tool calls';
        trace.steps.push({
          type: 'GroundingToolValueCheck',
          ok: !tgAllDispatchesFailed,
          meta: {
            ...toolGroundingMeta,
            skipped: skipReason,
            tool_calls: toolDispatchStats.dispatched,
            failed_calls: toolDispatchStats.failed,
            results_observed: toolDispatchStats.observed,
            corpus_numbers: 0,
            passed: 0, failed: 0, skipped_values: 0, totalChecked: 0, details: [],
          },
        });
        // The `break` is load-bearing: `finalOk = true` runs unconditionally
        // after this block, so setting the flag alone is a silent no-op. Same
        // shape as the deletion and unhealed-value guards below.
        if (tgAllDispatchesFailed) {
          finalOk = false;
          break;
        }
      } else {
        const tgResult = handleCorrect(parsed, ['tool_values'], tgContext, correctors);
        const toolValuesResult = tgResult.meta?.toolValuesResult;
        const tgIssues = tgResult.meta?.issues ?? [];

        trace.steps.push({
          ...tgResult,
          type: 'GroundingToolValueCheck',
          ok: toolValuesResult
            ? toolValuesResult.allValid
            : !tgIssues.some((i: any) => i.severity === 'error'),
          meta: {
            ...tgResult.meta,
            ...toolGroundingMeta,
            tool_calls: toolDispatchStats.dispatched,
            corpus_numbers: toolNumbers.length,
            passed: toolValuesResult?.passed?.length ?? 0,
            failed: toolValuesResult?.failed?.length ?? 0,
            skipped: toolValuesResult?.skipped?.length ?? 0,
            totalChecked: toolValuesResult?.totalChecked ?? 0,
            details: toolValuesResult?.failed ?? [],
          },
        });

        const tgErrors = tgIssues.filter((i: any) => i.severity === 'error');
        if (tgErrors.length > 0) {
          const repairErrors = tgErrors.map((i: any) => ({
            message: `Tool grounding: ${i.message}`,
            instancePath: i.path,
          }));
          // Semantic site: the gen's model, not `ir.repairModel` (RED-176).
          // DEC-007: repair sees the labelled scalar index, in the uncached tail
          // — agentic repair cannot ride the prompt cache anyway (#232).
          const repair = await handleRepair(
            JSON.stringify(parsed, null, 2), repairErrors, schema, ir,
            maxRepairAttempts + 1, generateText, extractJsonObject, ir.model,
            { documents, groundingTextByKey, task: step.prompt, toolEvidence },
          );
          pushRepairStep(repair);

          if (repair.parsed) {
            const tgRevalidate = handleValidate(repair.parsed, validate, 'ValidateAfterGroundingValues');
            if (tgRevalidate.ok) {
              parsed = repair.parsed;
              trace.steps.push({ ...tgRevalidate, meta: { ...tgRevalidate.meta, subject: 'tool_values' } });

              // GR-1 / #327: a grounding repair re-emits the WHOLE output, so
              // every declared corrector re-verifies the repaired bytes. Same
              // loop as 5b, including its fail-closed AJV re-check.
              let tgReverifyBroke = false;
              for (const decl of correctorDecls) {
                if (decl.name === 'tool_values' || decl.name === 'field_values') continue;
                const reverify = handleCorrect(parsed, [decl.name], tgContext, correctors);
                if (reverify.meta?.corrected) {
                  parsed = reverify.output ?? parsed;
                  const rv = handleValidate(parsed, validate, 'ValidateAfterCorrect');
                  if (!rv.ok) {
                    trace.steps.push(rv);
                    tgReverifyBroke = true;
                    break;
                  }
                }
                trace.steps.push({
                  type: 'CorrectReverifyAfterGroundingRepair',
                  ok: true,
                  id: `correct_reverify_after_grounding_repair_${decl.name}`,
                  meta: {
                    corrector: decl.name,
                    corrected: reverify.meta?.corrected ?? false,
                    issues: reverify.meta?.issues ?? [],
                  },
                });
              }
              if (tgReverifyBroke) {
                finalOk = false;
                break;
              }

              // RED-175 / RED-398 deletion guard: count PASSED values. A value
              // that FAILED was a fabrication, so a repair that drops one is the
              // fix working — only losing a grounded value is deletion.
              const groundedBefore = toolValuesResult?.passed?.length ?? 0;
              const tgRerun = handleCorrect(parsed, ['tool_values'], tgContext, correctors);
              const tgRerunResult = tgRerun.meta?.toolValuesResult;
              const groundedAfter = tgRerunResult?.passed?.length ?? 0;
              const tgStillErrors = (tgRerun.meta?.issues ?? []).filter(
                (i: any) => i.severity === 'error',
              );
              // SEC-F4: compare (path, value) MEMBERSHIP, not counts. A count
              // comparison is defeated by any repair that preserves the total —
              // swapping two grounded values between fields, or dropping one
              // grounded field and adding a different grounded one. The
              // corrector checks set membership, so identity and placement are
              // what "deleted" has to mean here. Mirrors field_values' shape;
              // the count is still reported for observability.
              const tgBeforePairs = new Map<string, number>();
              for (const it of toolValuesResult?.passed ?? []) {
                tgBeforePairs.set(String(it.path), it.value);
              }
              const tgAfterPairs = new Map<string, number>();
              for (const it of tgRerunResult?.passed ?? []) {
                tgAfterPairs.set(String(it.path), it.value);
              }
              let tgLostPair = false;
              for (const [path, value] of tgBeforePairs) {
                const after = tgAfterPairs.get(path);
                if (after === undefined || !numbersEqual(after, value)) { tgLostPair = true; break; }
              }
              const tgValuesDeleted = tgLostPair || groundedAfter < groundedBefore;
              trace.steps.push({
                ...tgRerun,
                type: 'GroundingToolValueCheckAfterRepair',
                // SEC-F1: a THROWN corrector yields no `toolValuesResult` at
                // all — `runCorrectorPipeline` synthesises an error issue
                // instead. `: true` there greened the row for a check that
                // never ran, and the run gate below read `?? 0` and stayed
                // blind too. 5b guards this with `fvStillErrors`; 5c had
                // dropped that term when the block was copied.
                ok: tgValuesDeleted ? false
                  : (tgRerunResult
                      ? tgRerunResult.allValid
                      : tgStillErrors.length === 0),
                meta: {
                  ...tgRerun.meta,
                  ...toolGroundingMeta,
                  values_before: groundedBefore,
                  values_after: groundedAfter,
                  deleted_by_repair: tgValuesDeleted,
                  passed: tgRerunResult?.passed?.length ?? 0,
                  failed: tgRerunResult?.failed?.length ?? 0,
                  skipped: tgRerunResult?.skipped?.length ?? 0,
                  totalChecked: tgRerunResult?.totalChecked ?? 0,
                  details: tgRerunResult?.failed ?? [],
                },
              });
              if (tgValuesDeleted) {
                finalOk = false;
                break;
              }

              // #274 DEV-001: an UNHEALED failure fails the run too, unlike the
              // citation / field-value sites, which accept after one repair.
              // Stricter on purpose: a tool result is a structured scalar, so
              // exact comparison is meaningful here in a way it never is for
              // freeform prose — the verifier is only as weak as the source
              // forces it to be, and a structured source does not force weakness.
              // Accepting anyway would ship the exact bug #274 was filed for.
              if ((tgRerunResult?.failed?.length ?? 0) > 0
                  // SEC-F1: no result AND error issues = the verifier never
                  // ran. That is not "passed"; it is unverified, and this is
                  // the site that promises unverified numbers do not ship.
                  || (!tgRerunResult && tgStillErrors.length > 0)) {
                finalOk = false;
                break;
              }
            } else {
              // AUD-F1b: the repair's output is schema-invalid, so `parsed` still
              // holds the ORIGINAL fabricated bytes. Falling through here would
              // reach the unconditional `finalOk = true` below and ship them.
              trace.steps.push(tgRevalidate);
              finalOk = false;
              break;
            }
          } else {
            // AUD-F1a: the repair produced no parseable JSON (prose answer, or
            // hit its output ceiling). Same leak — `parsed` is still the
            // fabrication, and #273 exists precisely because models answer in
            // prose. Fail closed rather than report success on unverified bytes.
            finalOk = false;
            break;
          }
        }
      }
    }

    // 6. Signals + Triggers (general-purpose tool dispatch)
    const signalDefs = ir.signals ?? [];
    const triggerDefs = ir.triggers ?? [];

    if (signalDefs.length > 0) {
      const state = extractSignals(parsed, signalDefs);
      trace.steps.push({ type: 'ExtractSignals', ok: true, meta: { state } });

      if (triggerDefs.length > 0) {
        const triggerResults = await evaluateTriggers(triggerDefs, state, toolRegistry, toolsAllowed, {
          policy: securityPolicy, budget, traceEvents: trace.steps,
        }, actionRegistry);
        for (const tr of triggerResults) {
          trace.steps.push(tr.traceEntry);
          if (tr.fired && tr.target && tr.value !== undefined) {
            setNestedValue(parsed, tr.target, tr.value);
          }
        }
      }
    }

    finalParsed = parsed;
    finalOk = true;
  }

  // ── Memory (RED-215 phase 3): commit turn on success ────────────────
  // Trivial-default write: one {input, output} entry per writable
  // bucket. If the gen declared writes_memory_via, defer to the retro
  // agent (phase 4) — we emit a trace note so the run's memory story
  // is visible even before the agent runtime lands.
  if (memoryPlans.length > 0) {
    const hasMemoryAgent = Boolean(ir.policies?.memory_write_via);
    if (finalOk && !hasMemoryAgent) {
      try {
        const writeTrace = await commitMemoryWrites(
          memoryPlans, memoryBackends, getGroundingDocument(ir, groundingTextByKey), finalParsed,
        );
        for (const t of writeTrace) trace.steps.push(t);
      } catch (e: any) {
        trace.steps.push({
          type: 'memory.write',
          id: 'memory_write_failed',
          ok: false,
          errors: [{ message: String(e?.message ?? e) }],
        });
      }
    } else if (finalOk && hasMemoryAgent) {
      // RED-215 phase 4: invoke the retro memory agent. Best-effort —
      // every failure mode (missing file, agent crash, bad output,
      // invalid writes) is traced, not thrown. The primary already
      // returned a valid answer; memory loss is graceful degradation.
      const agentClass: string = ir.policies.memory_write_via;
      const agentFile = findRetroAgentFile(agentClass, ir.entry?.source);
      if (!agentFile) {
        trace.steps.push({
          type: 'memory.write',
          id: 'memory_write_agent_not_found',
          ok: false,
          errors: [{
            message:
              `writes_memory_via :${agentClass} declared but no .cmb.rb file found. ` +
              'Searched sibling of primary and the framework app/gens/ fallback.',
          }],
        });
      } else {
        const ctx = buildRetroContext(getGroundingDocument(ir, groundingTextByKey), finalParsed, trace);
        const result = invokeRetroAgent({ agentFile, ctx, mockMode: Boolean(mockFlag) });
        if (!result.ok) {
          trace.steps.push({
            type: 'memory.write',
            id: `memory_write_agent_failed`,
            ok: false,
            errors: [{ message: result.reason, stderr: result.stderr?.slice(0, 500) }],
            meta: { agent: agentClass },
          });
        } else {
          const { applied, dropped } = applyRetroWrites(result.writes, memoryBackends, agentClass);
          for (const a of applied) {
            trace.steps.push({
              type: 'memory.write',
              id: `memory_write_${a.memory}_agent`,
              ok: true,
              meta: {
                name: a.memory,
                entry_id: a.entry_id,
                bytes: a.bytes,
                written_by: `agent:${agentClass}`,
              },
            });
          }
          if (dropped.length > 0) {
            trace.steps.push({
              type: 'memory.write',
              id: 'memory_write_agent_dropped',
              ok: true,
              meta: {
                agent: agentClass,
                dropped,
                note: 'writes naming a memory slot not declared on the primary are dropped by design (best-effort).',
              },
            });
          }
        }
      }
    }
    // #250: release the exit-hook registration now that the normal
    // path is closing the backends itself — otherwise the listener
    // sits around for the lifetime of a long-lived host like
    // `cambium serve`, which calls `runGenFromIr` once per request.
    if (memoryExitHandler) process.off('exit', memoryExitHandler);
    closeBackends(memoryBackends);
  }

  // ── Write outputs ───────────────────────────────────────────────────
  trace.finished_at = new Date().toISOString();

  // Aggregate token usage across all LLM calls
  const totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, llm_calls: 0 };
  for (const step of trace.steps) {
    const usage = step.meta?.usage;
    if (usage) {
      totalUsage.prompt_tokens += usage.prompt_tokens ?? 0;
      totalUsage.completion_tokens += usage.completion_tokens ?? 0;
      totalUsage.total_tokens += usage.total_tokens ?? 0;
      totalUsage.llm_calls += 1;
    }
  }

  trace.final = { ok: finalOk, schema_id: schema.$id, usage: totalUsage, budget: budget.summary() };
  trace.finished_at = new Date().toISOString();

  // ── Log emission (RED-282 / RED-302): run-complete fan-out ─────────
  // Fire the run-level event to every configured destination. Async,
  // awaited here so the CLI / host sees a consistent trace before
  // returning. Sink errors don't propagate — they become LogFailed
  // steps in the trace, the run still returns its result.
  if (logDestinations.length > 0) {
    const outcome = classifyRunOutcome(finalOk, trace, false);
    const runEvent = buildRunLogEvent({
      genClass: ir.entry?.class ?? 'Unknown',
      method: ir.entry?.method ?? 'unknown',
      event: outcome.event,
      runId,
      ok: finalOk,
      schemaId: schema.$id,
      usage: {
        prompt_tokens: totalUsage.prompt_tokens,
        completion_tokens: totalUsage.completion_tokens,
        total_tokens: totalUsage.total_tokens,
      },
      traceRef: `runs/${runId}/trace.json`,
      reason: outcome.reason,
      firedBy: firedBy ? 'schedule' : undefined,
      trace,
    });
    await emitLogEvent(runEvent, {
      destinations: logDestinations,
      sinks: logSinks,
      pushStep: (step: any) => trace.steps.push(step),
    });
  }

  // ── Optional run persistence (RED-420) ─────────────────────────────
  // Write-failure is non-fatal: emit a trace warning and continue, same
  // stance as log sink failures. Compute runsRoot inline so this block
  // works whether or not memory decls were present (memory's runsRoot is
  // scoped to the if-block above).
  if (optsPersistRun) {
    try {
      const runsRoot = runsRootOpt ?? (engineDir
        ? join(engineDir, 'runs')
        : join(process.cwd(), 'runs'));
      const runDir = join(runsRoot, runId);
      await mkdir(runDir, { recursive: true });
      await Promise.all([
        writeFile(join(runDir, 'ir.json'), JSON.stringify(ir, null, 2)),
        writeFile(join(runDir, 'trace.json'), JSON.stringify(trace, null, 2)),
        writeFile(join(runDir, 'output.json'), JSON.stringify(finalParsed ?? null, null, 2)),
      ]);
    } catch (e: any) {
      trace.steps.push({
        type: 'PersistRunFailed',
        ok: false,
        errors: [{ message: String(e?.message ?? e) }],
      });
    }
  }

  return {
    ok: finalOk,
    output: finalParsed ?? null,
    trace,
    runId,
    schemaId: schema.$id,
    ir,
    errorMessage: finalOk ? undefined : 'Validation failed after repair attempts',
    // RED-174: a truncated output is not a validation failure — nothing was
    // validated, because nothing complete was produced.
    failureKind: finalOk ? undefined : (ceilingHit ? 'output_ceiling' : 'validation'),
  };

  } catch (e) {
    if (e instanceof BudgetExceededError) {
      // Emit a failed event with reason=budget_exceeded before returning,
      // so DD dashboards see "gen.method.failed {reason: budget_exceeded}".
      if (logDestinations.length > 0) {
        const runEvent = buildRunLogEvent({
          genClass: ir.entry?.class ?? 'Unknown',
          method: ir.entry?.method ?? 'unknown',
          event: 'failed',
          runId,
          ok: false,
          schemaId: schema.$id,
          traceRef: `runs/${runId}/trace.json`,
          reason: 'budget_exceeded',
          firedBy: firedBy ? 'schedule' : undefined,
          trace,
        });
        await emitLogEvent(runEvent, {
          destinations: logDestinations,
          sinks: logSinks,
          pushStep: (step: any) => trace.steps.push(step),
        });
      }
      // Budget rescue: if the model had already produced a parseable
      // candidate when the violation fired, validate it for free (no model
      // calls) and preserve it. The run still fails — a preserved output is
      // an artifact of a failed run (no correctors, no grounding audit), not
      // a green one.
      let rescued: any = null;
      if (postGenerateCandidate != null) {
        const rv = handleValidate(postGenerateCandidate, validate, 'ValidateRescuedAfterBudget');
        trace.steps.push(rv);
        if (rv.ok) rescued = postGenerateCandidate;
      }
      if (trace.final) (trace.final as any).output_preserved = rescued !== null;
      return {
        ok: false,
        output: rescued,
        trace,
        runId,
        schemaId: schema.$id,
        ir,
        errorMessage: rescued !== null
          ? `${e.message} (output preserved: validated without further model calls)`
          : e.message,
        failureKind: 'budget',
      };
    }
    throw e;
  } finally {
    // Restore the previous CAMBIUM_ALLOW_MOCK so a `runGen({ mock: true })`
    // doesn't leak the env-var override past this call. See note at
    // mockFlag setup at the top of runGen.
    if (mockFlag) {
      if (previousMockEnv === undefined) {
        delete process.env.CAMBIUM_ALLOW_MOCK;
      } else {
        process.env.CAMBIUM_ALLOW_MOCK = previousMockEnv;
      }
    }
  }
}

// ── runGenFromIr: CLI-equivalent in-process entry point (RED-306) ────
//
// Wraps the discovery + runGen + artifact-write flow so the `cambium`
// CLI can invoke the runner in-process via `import { runGenFromIr }
// from '@redwood-labs/cambium-runner'` instead of spawning a `node --import tsx`
// subprocess. Engine-mode hosts still call `runGen` directly with
// their own schemas — this helper exists specifically to encode the
// CLI's "discover schemas from engine or genfile, write artifacts,
// return result + paths" contract.

export interface RunGenFromIrOptions {
  /** Parsed IR object (typically `JSON.parse(<ruby compile stdout>)`). */
  ir: IR;
  /** Working directory for genfile discovery + default artifact root.
   *  Defaults to `process.cwd()`. */
  cwd?: string;
  /** RED-391/RED-393: explicit app-package root for plugin discovery
   *  (tools/actions/providers/log sinks). When omitted, runGenFromIr
   *  anchors on the gen's workspace (walked up from `ir.entry.source`)
   *  rather than `process.cwd()`. Pipeline sub-gen dispatch passes this
   *  explicitly. #195 DEC-005: when `<appRoot>/Genfile.toml` exists, this
   *  also wins as the tier-1 source for contracts + `app/correctors/`
   *  discovery (not just tools/actions/providers/log sinks) — the
   *  operator contract for a shipped precompiled IR, whose own
   *  `entry.source` is a build-machine path. */
  appRoot?: string;
  /** #195 DEC-005: explicit engine-folder root (RED-287). When omitted,
   *  falls back to the existing `resolveEngineDir(ir.entry.source)` /
   *  cwd-fallback logic verbatim. Set by a caller anchoring a shipped
   *  engine-mode IR on its own artifact location rather than
   *  `entry.source`. */
  engineDir?: string;
  /** Override the trace-output path. Defaults to `<runsDir>/<runId>/trace.json`. */
  traceOut?: string;
  /** Override the output-output path. Defaults to `<runsDir>/<runId>/output.json`. */
  outputOut?: string;
  /** Pass-through to runGen. */
  mock?: boolean;
  memoryKeys?: string[];
  sessionId?: string;
  firedBy?: string;
  /** Optional caller-provided log-sink overrides (parallel to runGen's). */
  logSinks?: Record<string, LogSink>;
  /** #345 (part 2, slice 2): streamed-delta hook — pass-through to runGen.
   *  See `RunGenOptions.streamDeltas` for the contract and the static
   *  eligibility rule (`isStreamEligibleFinalStep`). */
  streamDeltas?: (delta: string) => void;
  /** RED-312 replay: post-Generate candidate to resume from. When set,
   *  Generate (and the agentic tool loop) is skipped and the cheap tail
   *  runs against this value. The CLI `cambium replay` resolves this
   *  from a prior run's `output.json` (default) or a `--from-step`
   *  checkpoint; the library equivalent is `runGenFromIr({ ir, candidate })`. */
  candidate?: unknown;
  /** RED-312 replay: trace annotation for the checkpoint origin. */
  fromStep?: string;
  /** RED-312 replay: id of the run being resumed, recorded as
   *  `trace.parent_run_id`. */
  parentRunId?: string;
  /** #219: explicit path to `ruby/cambium/compile.rb`, forwarded to
   *  `runGen`'s `compileRb` option (which `enrich.ts` uses for its
   *  sub-agent compile spawn). The CLI / `cambium serve` already resolve
   *  this same path for `RunPipelineFromIrOptions.compileRb`; pass it here
   *  too when a gen may declare `enrich`. When omitted, resolution falls
   *  back to `CAMBIUM_COMPILE_RB`, then module-location resolution — see
   *  `compile-rb.ts#resolveCompileRb` (#242: shared by `enrich.ts`,
   *  `pipeline.ts`, `serve.ts`). */
  compileRb?: string;
}

export interface RunGenFromIrResult extends RunGenResult {
  /** Absolute path to the written trace.json. */
  tracePath: string;
  /** Absolute path to the written output.json. */
  outputPath: string;
  /** Absolute path to the written ir.json. */
  irPath: string;
  /** Absolute path to the per-run artifact directory. */
  runDir: string;
}

export async function runGenFromIr(opts: RunGenFromIrOptions): Promise<RunGenFromIrResult> {
  const cwd = opts.cwd ?? process.cwd();
  // Cast the public opaque IR to the package-private internal alias so
  // entry.source and other field reads below compile. One cast per
  // public-boundary entry; the casted value is threaded into runGen
  // as `opts.ir` (still typed as IR on the public interface).
  const irInternal: IRInternal = opts.ir as IRInternal;

  // RED-330: generate the run id and emit the run dir + trace path to
  // stderr BEFORE any heavy work (schema resolution, app correctors,
  // memory planning, LLM calls). Every exit path — clean exit, early
  // abort, killed, OOM — leaves a discoverable artifact location on
  // stderr. Downstream tooling (loop drivers, CI scripts) can grep
  // `[cambium] run` to find traces without scanning the filesystem.
  // Format is single-line key=value so it stays parseable.
  const runId = `run_${nowId()}_${Math.random().toString(16).slice(2, 8)}`;

  let contractsMod: Record<string, any>;
  // RED-287: engine-mode schemas live as a sibling of the gen file
  // (`<engineDir>/schemas.ts`) rather than under an app/ convention.
  // Detect by walking up from `ir.entry.source` looking for the
  // `cambium.engine.json` sentinel. When engine mode is detected it
  // wins over the app-mode Genfile lookup — an IR compiled from an
  // engine gen always sources its own schemas, even if cwd happens
  // to contain a Genfile.
  //
  // RED-353: when entry.source is unreachable at run time (IR compiled
  // on a host with a different filesystem layout — Docker, CI, peer
  // dev), the source-anchored walk-up returns null and the runner
  // would silently fall through to app mode. That misroutes engine
  // schema loading. Fall back to walking up from cwd in that case;
  // the operator's contract is "cwd at run time is the engine dir or
  // an ancestor." Source-anchored detection still wins when the path
  // exists — the test in engine_mode_e2e (run-from-anywhere) keeps
  // working because the absolute path is reachable in-process.
  // #195 DEC-005: an explicit `opts.engineDir` wins outright — a caller
  // anchoring a shipped engine-mode IR on its own artifact location
  // (rather than the build-machine `entry.source`) states the engine
  // folder directly instead of relying on the source-then-cwd fallback
  // below (unchanged, verbatim, when `opts.engineDir` is not set).
  const sourceFromIr = irInternal.entry?.source;
  const engineFromSource = resolveEngineDir(sourceFromIr);
  const engineFromCwd = !engineFromSource && sourceFromIr && !existsSync(sourceFromIr)
    ? findEngineDirFromCwd(cwd)
    : null;
  const engineDir = opts.engineDir ?? engineFromSource ?? engineFromCwd;

  // RED-330: now that engineDir is known, compute the runDir + trace
  // path and emit. Eagerly mkdir so the tail-side reader sees the dir
  // already exists. If mkdir fails (FS error, permissions), emit with
  // a `(not yet created)` suffix so the operator knows where to look
  // once the underlying issue is fixed.
  const runsBaseForEmit = engineDir ? join(engineDir, 'runs') : join(cwd, 'runs');
  const runDirForEmit = join(runsBaseForEmit, runId);
  const tracePathForEmit = opts.traceOut ?? join(runDirForEmit, 'trace.json');
  let runDirCreated = false;
  try {
    mkdirSync(runDirForEmit, { recursive: true });
    runDirCreated = true;
  } catch {
    // Fall through; emit with suffix.
  }
  const emitSuffix = runDirCreated ? '' : ' (not yet created)';
  process.stderr.write(
    `[cambium] run ${runId} dir=${runDirForEmit}${emitSuffix} trace=${tracePathForEmit}${emitSuffix}\n`,
  );
  // Source-anchored Genfile lookup: walk up from `ir.entry.source` first,
  // fall back to cwd. The cwd-only path resolves the wrong workspace's
  // contracts when a Cambium app runs against another Cambium project
  // (host running a downstream tool against another project; container
  // with a mismatched cwd). The engine-mode lookup right above already
  // anchors on `entry.source`; this matches that stance.
  // RED-393: anchor app/<type> discovery on the SAME root as contracts +
  // correctors. `findGenfileDir(entry.source)` walks up from the gen file to
  // its workspace (the RED-274 stance); when that succeeds we thread it into
  // runGen as `appRoot` so tool/action/provider/log-sink discovery resolves
  // there too — NOT from process.cwd(). When it returns null (engine mode, or
  // a host-compiled IR whose source is unreachable), appRoot stays undefined
  // and runGen keeps its cwd fallback. This closes the long-standing seam
  // where contracts loaded from the gen's workspace but plugins loaded from
  // cwd — the recurring Docker/CI/run-from-anywhere bug class. See the
  // "App-root resolution is single-sourced" invariant in CLAUDE.md.
  //
  // #195 DEC-005: an explicit `opts.appRoot` that names a real workspace
  // (a `Genfile.toml` actually lives there) now wins as tier 1 outright —
  // closing the seam RED-393 left half-open, where `appRoot` anchored
  // tool/action/provider/log-sink discovery but contracts + correctors
  // still walked up from `entry.source`. This matters for a shipped
  // precompiled IR: `entry.source` is a build-machine path that may not
  // exist (or may exist but point at an unrelated tree) on the machine
  // running it, while the artifact's own location — passed as `appRoot`
  // by the caller — is always the right anchor. Tiers 2 and 3 below are
  // untouched. A bare `opts.appRoot` with no Genfile there (pipeline
  // sub-gen dispatch, which passes the pipeline's own workspace) falls
  // through to the source-anchored walk-up exactly as before.
  const genfileDirFromSource =
    (opts.appRoot && existsSync(join(opts.appRoot, GENFILE_NAME)) ? opts.appRoot : null) ??
    findGenfileDir(irInternal.entry?.source);
  const genfileDir = genfileDirFromSource ?? cwd;
  const genfile = resolveGenfileContracts(genfileDir);
  // A-002/A-003 (DEC-008, amended): three-tier order, source-anchored first,
  // cwd only as a last resort before the monorepo path —
  //   1. The gen's OWN workspace (found by walking up from `ir.entry.source`)
  //      decides, when it exists: contracts if it declares `[types]`, `{}`
  //      if it doesn't (a `[types]`-less Genfile is app mode with no
  //      contracts — RED-419's inline-schema gens never needed one — not
  //      "no Genfile"; see #205 A-002's ERR_MODULE_NOT_FOUND fix).
  //   2. Else (no Genfile anywhere above the gen's source — engine mode
  //      handled above, or a host-compiled IR whose source is unreachable,
  //      RED-220), fall back to cwd's OWN declared contracts, if any —
  //      unchanged pre-A-002 behavior. A-003 fixed A-002's over-reach here:
  //      treating "a Genfile merely sits at cwd" as tier-1 "found" broke
  //      nine tests that spawn the CLI from the monorepo root against a
  //      gen living in an unrelated tmpdir — cwd being the monorepo's own
  //      `[workspace]` Genfile (no `[types]`, by design; the in-tree app's
  //      contracts live at the hardcoded path below) is not that gen's
  //      workspace and must not turn its contracts into `{}`.
  //   3. Else, the monorepo cwd fallback (dev-time convenience for a stray
  //      gen run from the repo root) — unchanged.
  let appCorrectors: Record<string, CorrectorFn> | undefined;
  if (engineDir) {
    // Published/compiled engine hosts ship `schemas.js` next to the compiled
    // wrapper (the same folder their bundler emits); the `.ts` source is a
    // dev-time artifact and is absent from npm tarballs. Resolve the compiled
    // sibling first, fall back to the `.ts` source for dev-time CLI runs
    // (tsx is registered on this path).
    const schemasCandidates = ['schemas.js', 'schemas.mjs', 'schemas.ts']
      .map((name) => join(engineDir, name))
      .filter((p) => existsSync(p));
    if (schemasCandidates.length === 0) {
      throw new Error(
        `Engine schemas file not found: ${join(engineDir, 'schemas.ts')} (also tried schemas.js, schemas.mjs). ` +
        `Engine gens source their schemas from '<engineDir>/schemas.{js,mjs,ts}' (RED-220, RED-287).`,
      );
    }
    contractsMod = await import(pathToFileURL(schemasCandidates[0]).href);
  } else if (genfileDirFromSource) {
    contractsMod = genfile ? await loadContractsFromGenfile(genfile) : {};
    // RED-275: app-mode correctors discovered under <genfileDir>/app/correctors/.
    // RED-299: pass them via runGen's `correctors` option rather than
    // mutating a module-global. Engine-mode correctors are discovered
    // inside runGen via the engineDir scan (RED-287 phase 3). A-002:
    // discovered either way the gen's own Genfile was found — `[types]`-less
    // workspaces get RED-275 discovery too, not just ones with contracts.
    const app = await loadAppCorrectors(genfile?.genfileDir ?? genfileDirFromSource);
    if (Object.keys(app.correctors).length > 0) {
      appCorrectors = app.correctors;
    }
  } else if (genfile) {
    // Pre-A-002 behavior, restored verbatim (A-003): the gen has no Genfile
    // of its own, but cwd declares `[types]` — trust it.
    contractsMod = await loadContractsFromGenfile(genfile);
    const app = await loadAppCorrectors(genfile.genfileDir);
    if (Object.keys(app.correctors).length > 0) {
      appCorrectors = app.correctors;
    }
  } else {
    // pathToFileURL is not strictly required on POSIX (`import()` of a
    // bare absolute path works) but is required on Windows, where a
    // bare `C:\...` path is not a valid ESM specifier. Matches the
    // genfile-path loader in `genfile.ts`. The true no-Genfile-anywhere
    // case (no Genfile above the gen's source, and cwd's Genfile — if any
    // — declares no `[types]` either): the monorepo's own dev-time
    // fallback. A stray gen file run from outside any workspace, against
    // an app root whose Genfile has no `[types]`, still lands here and
    // fails with ERR_MODULE_NOT_FOUND if `packages/cambium/src/contracts.ts`
    // doesn't exist under cwd — that layout has no realistic user
    // (A-003, deliberately not widened further).
    const fallback = pathToFileURL(join(cwd, 'packages/cambium/src/contracts.ts')).href;
    contractsMod = await import(fallback);
  }

  const result = await runGen({
    ir: opts.ir,
    schemas: contractsMod,
    mock: opts.mock,
    memoryKeys: opts.memoryKeys,
    sessionId: opts.sessionId,
    correctors: appCorrectors,
    logSinks: opts.logSinks,
    // #345 (part 2, slice 2): streaming hook pass-through.
    streamDeltas: opts.streamDeltas,
    firedBy: opts.firedBy,
    // RED-312: replay plumbing — when `candidate` is set, runGen skips
    // Generate and resumes the tail against it.
    resumeCandidate: opts.candidate,
    resumeFromStep: opts.fromStep,
    parentRunId: opts.parentRunId,
    // RED-353: pass the resolved engineDir so runGen doesn't re-detect
    // from entry.source and miss the cwd fallback we just applied.
    engineDir: engineDir ?? undefined,
    // RED-393: anchor app-plugin discovery (tools/actions/providers/log
    // sinks) on the gen's own workspace, not process.cwd(). Explicit
    // opts.appRoot (pipeline sub-gens, RED-391) still wins.
    appRoot: opts.appRoot ?? genfileDirFromSource ?? undefined,
    // RED-330: pass the same runId we emitted on stderr so the artifact
    // path the operator saw is the path that gets written.
    runId,
    // #219: forward to enrich.ts's sub-agent compile spawn.
    compileRb: opts.compileRb,
  });

  // RED-287: engine-mode run artifacts go under <engineDir>/runs/ so
  // the engine folder stays self-contained. App mode continues to
  // write under <cwd>/runs/.
  const runsBase = engineDir ? join(engineDir, 'runs') : join(cwd, 'runs');
  const runDir = join(runsBase, result.runId);
  mkdirSync(runDir, { recursive: true });
  const irPath = join(runDir, 'ir.json');
  const tracePath = opts.traceOut ?? join(runDir, 'trace.json');
  const outputPath = opts.outputOut ?? join(runDir, 'output.json');
  writeFileSync(irPath, JSON.stringify(result.ir, null, 2));
  writeFileSync(tracePath, JSON.stringify(result.trace, null, 2));
  writeFileSync(outputPath, JSON.stringify(result.output ?? null, null, 2));

  return { ...result, tracePath, outputPath, irPath, runDir };
}

// ── CLI entry point ───────────────────────────────────────────────────
//
// argv parsing + IR file read → delegates to runGenFromIr. The `cambium`
// CLI no longer spawns this file as a subprocess (RED-306); this main()
// remains so `node dist/runner.js --ir <path>` still works for debugging
// and for any operator bypassing the CLI.
async function main() {
  const { irPath, traceOut, outputOut, mock, memoryKeys, firedBy } = parseArgs(process.argv.slice(2));
  const irText = irPath === '-' ? readFileSync(0, 'utf8') : readFileSync(irPath, 'utf8');
  const ir: IRInternal = JSON.parse(irText);

  const result = await runGenFromIr({
    ir,
    traceOut,
    outputOut,
    mock,
    memoryKeys,
    firedBy,
  });

  if (!result.ok) {
    if (result.errorMessage) {
      console.error(`${result.errorMessage}. See ${result.tracePath}`);
    }
    process.exit(1);
  }

  console.log(JSON.stringify(result.output, null, 2));
  console.error(`Trace: ${result.tracePath}`);
}

function setNestedValue(obj: any, path: string, value: any): void {
  const parts = path.split('.');
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

// Only run the CLI entry when this file is invoked as a script. When
// imported as a library (engine-mode hosts: `import { runGen } from
// '@redwood-labs/cambium-runner'`), `main()` must NOT fire — it would parse the
// host's argv looking for --ir, find nothing, and exit. The check
// compares the resolved module path against process.argv[1].
// Surfaced by the RED-220 POC.
const invokedAsScript = fileURLToPath(import.meta.url) === process.argv[1];
if (invokedAsScript) {
  main().catch(err => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
