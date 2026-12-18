# Runtime: Runner (TS runtime)

**Doc ID:** gen-dsl/runtime/runner

## Purpose
Execute IR steps with policy enforcement, validation, and full tracing. Single canonical interpreter — the value of the IR is that there is exactly one correct executor.

## Responsibilities

- Load app config + registries (schemas, tools, grounding sources, policy packs).
- Execute the IR step graph.
- Enforce:
  - tool allowlist (`ToolRegistry.assertAllowed`)
  - `security` policy (network allowlist + SSRF guard; filesystem roots; exec gate)
  - `budget` caps (per-tool + per-run, gated before dispatch)
  - grounding / citation verification
  - schema validation with repair loop
- Build the `ToolContext` (policy-bound `ctx.fetch`) per tool call.
- Plan + read memory before the steps loop; commit after `finalOk` (trivial default OR retro-agent dispatch); close backends on any exit path (`process.once('exit', …)`).
- Emit trace events (`SecurityCheck`, `ToolCall`, `AgenticTurn`, `tool.permission.denied`, `tool.budget.exceeded`, `memory.read`, `memory.write`, `memory.prune`, etc.).

## Step pipeline order

Roughly, the runner does this per IR:

1. Load contracts + AJV
2. Load tool registry (builtin dir first, then app dir — app wins)
3. Resolve + validate tool permissions (`SecurityCheck`)
4. **Memory: plan + read** — open each bucket, read per strategy, inject the `## Memory` block into `ir.system` (skipped when `ir.mode === 'retro'` to prevent nested memory on retro agents)
5. Load enrichments, run enrichment sub-agents
6. Execute IR steps (`Generate` → `Validate` → `Repair` loop → `Correct` → `GroundingCheck` → `ExtractSignals` → triggers)
7. **Memory: commit** — if `finalOk`, either append one trivial-default `{input, output}` entry per bucket, OR invoke the retro agent (when `writes_memory_via` is set) and apply its `MemoryWrites` tagged `written_by: 'agent:<ClassName>'`
8. Close backends + write `ir.json`, `trace.json`, `output.json`

## Model providers

Since RED-393, every model call resolves the model-id prefix through a per-run **`ProviderRegistry`** (`packages/cambium-runner/src/providers/`). `runGen` builds it after the tool/action registries: framework built-ins first, then app-supplied `app/providers/*.ts` (filename = prefix), last-write-wins so an app provider shadows a built-in. The dispatchers — `makeGenerateText` / `makeGenerateWithTools` in `runner.ts` (plus the streaming counterpart `makeGenerateTextStream`, #345) — close over that registry and own the cross-cutting gates (native-document support, `--mock` short-circuit — its output is built by `mock-output.ts`: canned id → default-if-it-fits → schema-derived (#205) — fetch-failure hinting, inline tool-call markup parsing); a provider implements ONLY build-body → fetch → normalize.

Built-in providers (all support agentic `mode :agentic` and single-turn `generate`):

- **oMLX** (OpenAI-compatible). Config: `CAMBIUM_OMLX_BASEURL` (default `http://localhost:8080`), optional `CAMBIUM_OMLX_API_KEY`. Model id form: `"omlx:<name>"`. Built via the `openaiCompatible` factory.
- **Ollama** (RED-208). Config: `CAMBIUM_OLLAMA_BASEURL` (default `http://localhost:11434`), no API key. Model id form: `"ollama:<name>"` or a bare name (Ollama is the default when no `provider:` prefix is given). Bespoke `defineProvider` (its API isn't OpenAI-shaped).
- **Anthropic** (RED-321/323). Config: `ANTHROPIC_API_KEY` (or `CAMBIUM_ANTHROPIC_API_KEY`), optional `CAMBIUM_ANTHROPIC_BASEURL`. Model id form: `"anthropic:<name>"`. Built via `anthropicCompatible`; native document input + prompt caching.

Custom providers are added without forking the runner — see [[N - Model Identifiers]] § Custom providers. Request/response shaping for the built-ins lives in `packages/cambium-runner/src/providers/` (e.g. `ollama.ts`, `anthropic.ts`) as small testable helpers that normalize each backend to the canonical `{ message: { content, tool_calls }, usage }` shape.

**Streaming deltas (#345 part 1).** `CambiumProvider` carries an OPTIONAL `generateTextStream(opts, onDelta)` — the same opts and `Promise<GenerateResult>` contract as `generateText`, plus a callback invoked with each visible content fragment as it arrives. Contract: when it resolves normally, the emitted deltas delivered `result.text` exactly once, in order — across SSE/NDJSON deltas, or as a single emission on the fallback paths (a server that ignores `stream:`, the reasoning-channel rescue). Providers that don't implement it still satisfy the contract: the dispatcher falls back to batch `generateText` and emits the full text as one delta. The `omlx`, `anthropic`, and `ollama` built-ins implement it; the `openaiCompatible`/`anthropicCompatible` factories stream natively for any app provider built from them. The `makeGenerateTextStream` dispatcher mirrors the batch gates, and its fallback obeys the **zero-delta rule**: a candidate that has already delivered deltas is terminal on failure (delivered deltas cannot be retracted, and a retry would interleave two answers into one stream); pre-stream transient failures fall back exactly as the batch path does. Pipeline steps stay batch. Part 2 slice 2 wired the runner path: `runGen({ streamDeltas })` (pass-through on `runGenFromIr`) delivers the FINAL Generate step's deltas as they arrive, gated by `isStreamEligibleFinalStep` — a static, pre-execution rule that disqualifies any run whose repair budget (default 2), compound/consistency constraints, corrector declarations, or grounding enforcement (citation enforcement, or RED-392 value-level verification — which runs regardless of `require_citations` and can repair-regenerate) could replace the final step's output (deltas are irrevocable, so only a statically-accepted attempt streams; a gen opts in by declaring `max_repair_attempts: 0` and none of the other machinery). An ineligible run with a hook set simply never fires it — fully batch, byte-identical behavior. Slice 3 wires serve's `POST /v1/run` to the hook over SSE. Truncation caveat (#359): a normal `generateTextStream` resolve does not universally imply a complete answer — `ollama` errors on a clean close without its `done` line, while the `anthropic` and `openaiCompatible` consumers resolve with accumulated content if the stream closes before their terminal signal; wire-level truncation semantics settle with the part 2 serve transport.

## The runner's own network calls

The runner's calls to the model backend (oMLX, Ollama, Anthropic, or any app-supplied provider) — both the provider `generateText`/`generateWithTools`/`generateTextStream` and `embedText` — use `globalThis.fetch` directly. This is intentional — the gen's `security` block is about *tool* egress, not the runner's backend call. If the gen's security policy could block the model API itself, the gen couldn't run at all. App providers fetch operator-supplied base URLs on the same trust boundary; the Tier-1 factories run `validateProviderBaseUrl` (private/metadata-range guard) and Tier-2 authors are responsible for calling it themselves.

Tool calls remain fully guarded: every tool dispatch builds a `ToolContext` with a policy-bound `ctx.fetch`, and the SSRF guard (DNS-resolve-all, IP pinning) runs at fetch time. See [[S - Tool Sandboxing (RED-137)]].

## Optional subsystems

The memory subsystem (`packages/cambium-runner/src/memory/`, `packages/cambium-runner/src/providers/embed.ts`) is gated behind dynamic imports of `better-sqlite3` and `sqlite-vec`, both in `optionalDependencies`. A gen with no `memory :...` decls never triggers the import. A gen that uses memory without the deps installed gets a clear plan-time error pointing at `npm install better-sqlite3 sqlite-vec`.

## Precompiled-IR consumers (#195)

`ir-artifact.ts` is the shared validator `cambium serve --precompiled`/`--ir-dir` and `cambium run --ir` both use to load compiler output straight off disk instead of `runGenFromIr`'s normal in-process compile-then-run path — version gate, structural checks, and the closed-IR rule (no pipeline/`enrich`/retro-agent site) in one place. `RunGenFromIrOptions.engineDir` lets a caller state the engine folder explicitly instead of relying on the `entry.source`-then-cwd fallback, and `opts.appRoot` now wins as the tier-1 workspace for contracts + correctors (not just tool/action/provider/log-sink discovery) whenever `<appRoot>/Genfile.toml` exists — both anchor a shipped artifact on its own location rather than a build-machine path. See [[N - Precompiled IR Distribution (#195)]].

## See also

- [[C - IR (Intermediate Representation)]]
- [[C - Trace (observability)]]
- [[S - Tool Sandboxing (RED-137)]]
- [[P - Memory]]
- [[N - Model Identifiers]]
- [[N - Precompiled IR Distribution (#195)]]
