# Runtime: Trace (observability)

**Doc ID:** gen-dsl/runtime/trace

## Purpose
Make every run debuggable and enterprise-auditable. The trace is the canonical record of what the runtime did, what policies fired, and why.

## Semantics (normative)

A trace MUST include:

- Run id, timestamp, app version
- Model id + parameters
- Each IR step input/output (or hashes, per policy)
- Tool calls with typed I/O (`ToolCall` step)
- Validation errors
- Repair attempts
- Timing + token counts

## Top-level fields

| Field | When present | Description |
| --- | --- | --- |
| `fired_by` | Scheduled runs only (RED-305) | The `--fired-by schedule:<id>[@<ts>]` value as passed. Absent on interactive runs. Downstream tooling filters on its presence to distinguish scheduled from ad-hoc runs. |
| `parent_run_id` | Replayed runs only (RED-312) | The run id this run was resumed from (`cambium replay <run-id>`). Absent on first-class runs. Chains compose: `run_A → run_B(parent=A) → run_C(parent=B)`, so the full replay lineage is walkable. See [[P - cambium replay]]. |
| `replay` | Replayed Pipeline runs only (RED-385 Phase B) | `{ from_op, reused_op_count }` — the operator execution resumed at, and how many upstream operators were reused (rehydrated from the parent trace rather than re-dispatched). Reused operator entries in `operators[]` carry `reused: true`. |

`trace.final.output_preserved` (#310) is a `trace.final` field, not a top-level field — it appears when a `budget_exceeded` failure preserved an AJV-valid candidate alongside the failure (see `ValidateRescuedAfterBudget`). `true` when a rescued output exists; absent otherwise. A preserved output is a failed run's artifact, never a green one.

## Step types

| Type | When | Key meta |
|---|---|---|
| `SecurityCheck` | Startup; before any generation. Validates declared tools against the gen's `security` policy. | `tools_checked`, `policy`, `packs` (pack names that contributed slots, RED-214) |
| `Generate` | Single-turn model call. Also reused, unmodified, for `mode :decision` (#275) — one provider call, one result, the same shape. `mode :decision` only: `ok: false` is possible even though `decide()` returned without throwing — a malformed envelope (missing answer, wrong `kind`, a non-finite required number) is a validation outcome (`errors: [{ message }]`, no `decision` meta, but `usage` IS still present when the provider reported a well-formed one — a billed failed call still records spend), not a transport failure (DEC-009b); only a `decide()` call that itself throws still propagates like a `generateText` throw. | `prompt`, `raw`, `usage`, `model_used` (may differ from `ir.model.id` when a fallback ran), `cache_prefix` (#182; see below), `output_ceiling?` (RED-174; see below), `json_trailing_dropped_chars?` (#348: non-whitespace characters dropped AFTER the first complete JSON object — the extractor's balanced-brace scan found and returned the first object, and the tail was discarded; present only when a drop happened); `mode :decision`, `ok: true` only: `mode: "decision"`, `decision: { questions: <count>, answers: { <field>: { value, confidence?, probabilities } | { value, probability } } }` — a choice field's answer carries `probabilities` (the full per-option map) and `confidence` when the vendor supplied one (optional, DEC-009b — omitted, never defaulted, when absent); a boolean field's answer carries the vendor's own single `probability` number instead (no synthesized complement, DEC-009a) — no `cache_prefix` (there is no cacheable prefix in decision mode) |
| `ModelFallback` | Emitted BEFORE each fallback attempt when the primary (or a preceding fallback) failed with a transient error. Transient set (RED-421, DEC-A/DEC-C/DEC-D): `ProviderHttpError` status 5xx / 429 / 408 / 425, or `ProviderConnectionError` status 0 (connection-level failure — ECONNREFUSED / DNS / TLS — DEC-D; built-in providers emit this automatically). One step per fallback taken; never emitted when the primary succeeds, when the error is a deterministic HTTP status (any other 4xx), or when the error is untyped from a CUSTOM provider (a plain `Error`/`TypeError`, not a `ProviderHttpError` subclass — deterministic by DEC-A). Always `ok: true` (the step records the decision to fall back, not the outcome). | `attempted` (the model id that failed), `fallback_to` (the id being tried next), `error_class` (always `"transient"` at the emit site — the loop only falls back on transient errors; the `"deterministic"` arm is a defensive label), `reason` (the first 300 chars of the original error message) |
| `ReplayResume` | Replaces `Generate` on a replayed run (RED-312). Emitted in lieu of any model call: the post-Generate candidate was seeded from a prior run's output (or `--from-step` checkpoint) and execution falls through to the cheap deterministic tail. No tokens spent here. `ok: false` only if the seeded candidate was `undefined`. | `parent_run_id`, `from_step` (`output` or a step type), `mode` |
| `AgenticTurn` | One iteration of the agentic loop. | `turn`, `tool_calls`, `results`, `usage`. A re-issued exact-duplicate call gets a `results[]` entry with `duplicate: true` and no `ms` — the tool was not dispatched, the model was handed a synthetic "you already tried this" result (RED-184). It still counts toward `total_tool_calls`, which bounds the loop, so a model that repeats one call cannot keep requesting. It does not count toward `executed_tool_calls` on `AgenticGenerate`, the number a pipeline rolls up. Only calls that returned are remembered, so a repeat of a call that threw dispatches again and records a normal `ok: false` entry rather than replaying the error as a duplicate. |
| `AgenticFinal` | The agentic loop's last turn: the model answered without a tool call (or was forced to, after the tool budget ran out). A gen with `budget per_run: { max_calls: 0 }` has only this row. | `turn`, `total_tool_calls`, `raw_preview`, `usage`, `model_used` (the model that spent `usage`; a one-turn loop has no `AgenticTurn` row to borrow it from), `output_ceiling?`, `json_trailing_dropped_chars?` (#348 — same meaning as on `Generate`) |
| `ToolCall` | A single tool dispatch. | `tool`, `operation`, `input`, `output` |
| `Validate` | AJV schema validation. First-attempt successes are elided from the trace; only failures and post-repair successes are pushed. | `errors` on failure |
| `Repair` | Repair-loop iteration. Also emitted by the corrector-feedback and grounding paths (one extra attempt each). In `mode :decision` (#275), a validation failure is terminal rather than a repair attempt — the row records that decision, not an actual repair call (`handleRepair` is never invoked; no budget is spent). | `attempt`, `model_used` (the gen's model, or the RED-176 repair slot when one is declared), `max_tokens` (RED-176), `source_chars` / `source_docs` / `source_doc_bytes` (RED-175: what this pass was handed — characters of extracted source text, and the count and decoded size of any native document envelopes. All three `0` = context-free structural pass; `source_chars` alone is not the discriminator, because a semantic pass over native PDF/image input has no extracted text and reports `source_chars: 0` with a non-zero `source_docs`), `strategy`, `errors_before`, `errors_after`, `output_ceiling?` (RED-174); `mode :decision` only: `ok: false`, `meta: { reason: "decision_mode", deterministic: true, attempt: 1 }` — by construction the provider's answer is in-set, so a validation failure here is a provider/normalization bug, not something a text model should be asked to fix |
| `ValidateAfterRepair` | AJV re-validation after a schema-failure repair attempt. A `Repair` row always precedes it. | `errors` on failure |
| `MechanicalRepair` | In-place, no-model-call repair of provably-safe AJV errors before any repair model call: typo'd required keys (undeclared extra X + declared-missing required Y at the same `instancePath`, Levenshtein ≤ 2, keys ≥ 4 chars) and string→number/boolean coercions (a string that parses as a finite number under a `type: number` schema, `type: integer`, or `type: boolean`). Always `ok: true` — it records what was done, not a verdict. Only emitted when at least one rename or coercion fires. No attempt is consumed; anything the mechanical pass cannot prove safe falls through to the LLM repair path unchanged. | `renames: [{ path, from, to, distance }]`, `coercions: [{ path, from, to, type }]` |
| `ValidateAfterMechanicalRepair` | AJV re-validation of the output after the mechanical pass (`MechanicalRepair`). `ok: true` on the first pass = done; errors persist → the loop continues to the LLM repair path exactly as before. | `errors` on failure |
| `RepairFragmentMerge` | Emitted when a repair output is provably a fragment — missing root `required` keys the pre-repair candidate carried — and is merged (overlaid) onto that candidate instead of replacing it wholesale (objects merge key-by-key, arrays and scalars replace). Always `ok: true`. | `attempt` |
| `ValidateRescuedAfterBudget` | In the `BudgetExceededError` catch: re-validates a stashed candidate with zero model calls when a budget violation fires AFTER the model already produced its output. `ok: true` → the candidate is preserved (`output` non-null, `trace.final.output_preserved: true`); `ok: false` → the stash is discarded, output stays `null`. Records the salvage, not a verdict. | `errors` on failure |
| `ValidateAfterReask` | #273: AJV re-validation of a candidate produced by the no-JSON semantic re-ask, not by a repair. Distinct from `ValidateAfterRepair` because the no-data path never calls `handleRepair` — the run has a `ReaskForJson` row and no `Repair` row at all, so a row named "after repair" would name a step that is provably absent. Same shape as `ValidateAfterRepair`; only the provenance differs. | `errors` on failure |
| `ReaskForJson` | #273: the gen produced no parseable JSON, so the run re-asks the gen's own model instead of running context-free structural repair (which fabricated values — see [[C - Repair Loop]] § Re-ask for missing JSON). One row per re-ask: agentic re-asks happen INSIDE the tool-use conversation (the row rides next to the `AgenticTurn` rows and the tool transcripts stay model-visible); single-mode / consensus extra-pass / enrich re-asks dispatch through `handleGenerate` with the directive on the uncached tail (byte-identical cacheable prefix, warm cache). The run's last `ReaskForJson` row can be the honest-fail marker (`ok: false`) — that run ends `validation` with zero `Repair` rows. | re-ask row: `turn` (agentic) / `attempt`, `reason: "no_json"`, `raw_preview`, `usage`, `model_used` (agentic); terminal fail row: `reason: "no_json"`, `outcome` (`reask_failed`; `reask_spent_agentic` when the in-loop re-ask already ran; `reask_not_issued_agentic` when it never did — a ceiling hit skips it — so the row never claims a re-ask no `ReaskForJson` row backs) |
| `ValidateAfterCorrect` | AJV re-validation after a corrector that returned `corrected: true` modified the output. | `errors` on failure |
| `ValidateAfterCorrectorRepair` | AJV re-validation after a corrector-feedback repair attempt (RED-275). Only emitted when a corrector returned `severity: 'error'` issues that fed back into a repair call. | `errors` on failure |. One per repair attempt; because the declaration-order pass can replay (#266), expect up to `3 × attempts` of these rows on a multi-corrector gen that keeps mutating. Ends with `errors` on failure.
| `CorrectAfterRepair` | Per-iteration re-run of the corrector after a successful `ValidateAfterCorrectorRepair` (RED-298). `ok: true` when the re-run returned no error-severity issues (the concern was healed); `ok: false` when errors persist and the loop continues (if `max_attempts` allows) or terminates. Runs LAST in the pass, after any `CorrectReverifyEarlier` rows (#214 DEC-001) — its verdict refers to bytes those may have already mutated. | `correctors`, `corrected`, `issues` |
| `CorrectReverifyEarlier` | Cross-corrector re-verify (#214 DEC-001/DEC-003): after an accepted corrector-driven repair passes `ValidateAfterCorrectorRepair`, every corrector declared EARLIER than the one that triggered the repair re-runs (verification-only — its own repair loop is never re-entered, DEC-002), in declaration order, before the pass-final `CorrectAfterRepair`. One row per earlier corrector per pass. `ok: false` when that corrector's error-severity issues persist against the repaired output — that's the regression #214 exists to catch. Empty for the first-declared corrector (nothing earlier exists) — single-corrector gens never emit this row, byte-identical to pre-#214. | `corrector`, `reverify_for` (the corrector whose repair triggered this pass), `attempt` (the triggering corrector's `attemptsMade` at emission), `corrected`, `issues` |. Re-check passes (#266) replay the whole declaration-order pass, so this row recurs once per pass — ids carry a `-sweep<n>` suffix from pass 2 on to stay addressable.
| `CorrectAcceptedWithErrors` | Terminal state: a corrector's `max_attempts` was exhausted with error-severity issues still pending (RED-298). The run does NOT fail — the output is schema-valid — but this step is greppable via `jq '.steps[] \| select(.ok == false)'` so downstream consumers can refuse output on unhealed errors. Always `ok: false`. **#214 (DEC-005):** an earlier corrector regressed by another corrector's repair and never healed by loop exit gets its OWN row of this same type, carrying `regressed_during: <the corrector whose repair caused it>` and the REGRESSING corrector's `attempts_made`/`max_attempts` (the budget the regression was folded into, DEC-002) — never the regressed corrector's own numbers. A single corrector can legitimately have two rows in one run: its own (from its own loop) and a `regressed_during` one (from a later corrector's loop). #266 adds `sweep` — the declaration-order pass that produced the row — and a corrector re-checked on a later pass can emit its own row again there, so "at most one per run" no longer holds; count by `corrector` + `sweep`. | `corrector`, `attempts_made`, `max_attempts`, `unhealed_issues`, `regressed_during?` (#214) |
| `CorrectSweepExhausted` | The corrector fixed point hit its cap (#266): three declaration-order passes ran and correctors were still mutating (or one threw — `grounded_in`/`_` skips are logged, not fatal), so an earlier corrector never stopped re-flagging what a later one keeps re-stamping. The run still completes — this row is the caller's signal to refuse or downgrade, the fixed-point sibling of `CorrectAcceptedWithErrors`. | `sweeps` (= `maxSweeps`, i.e. passes run), `correctors` (declaration-order names) |
| `LogEmitted` | A log primitive emission (`log :destination`) dispatched successfully to one destination (RED-282 / RED-302). One step per destination per event. `ok: true`. | `destination`, `event_name`, `profile?` |
| `LogFailed` | A log primitive emission failed — unknown destination, sink error (HTTP non-2xx, connection refused), missing credential. Emitted fire-and-forget; never fails the run itself. `ok: false`. | `destination`, `event_name`, `profile?`, `reason` |
| `ValidateAfterGrounding` | AJV re-validation after a grounding-failure repair attempt (citation errors fed back into repair). | `errors` on failure |
| `ExtractSignals` / `Trigger` | Signal extraction + trigger evaluation (see [[C - Signals, State, and Triggers]]). |
| `ActionCall` | A trigger's `action :name` side-effect handler invocation (RED-212). | `trigger`, `action`, `input`, `output`, `target` |
| `GroundingCheck` | Citation verification. Each entry in `citationResult.passed[]` carries `matched_via: "document" \| "derived"` — `"derived"` means the quote verified only against the format-aware view of the source (#169). | `citations_verified`, `failures`, `format?` + `derived?` (both present only when `grounded_in format:` is set — the format string, and whether a derived view was actually produced; invalid JSON derives nothing and is not a failure) |
| `GroundingFieldValueCheck` | Value-level grounding cross-check (RED-392), emitted when `grounded_in verify: :field_values` is declared. Walks the output tree and verifies each leaf value (strings/numbers; booleans + null + `citations` fields skipped) appears in the grounding document via normalized substring match. `ok: false` when any field-value error is found — those errors feed one repair attempt. Entries in `fieldValuesResult.passed[]` carry `matched_via` (#169), as on `GroundingCheck`. Skipped entirely (`ok: true`, `meta.skipped: 'no substantive grounding document'`) when the grounding document is shorter than `MIN_GROUNDED_DOC_CHARS` (32) — a bare ticker cannot contain any substantive value, so the check is unfailable by construction; the `GroundingMissing` pre-flight still catches a truly absent document. | `passed`, `failed`, `skipped`, `totalChecked`, `details` (the failed-field list), `format?` + `derived?` (#169); skip variant adds `skipped: 'no substantive grounding document'`, `doc_chars`, `min_doc_chars` |
| `ValidateAfterGroundingValues` | AJV re-validation after a `field_values` grounding repair attempt (RED-392), **or** after a tool-values repair when `meta.subject` is `"tool_values"` (#274) — the row is reused rather than duplicated because the semantic is identical. | `errors` on failure; `subject?` (`"tool_values"`, #274 — absent on the `field_values` path) |
| `GroundingCheckAfterRepair` | Emitted after a grounding-repair attempt succeeds schema revalidation — re-runs the citations corrector to verify the repair actually healed the fabricated quotes (RED-398). `ok: true` only when every citation still present passes *and* none were removed. `ok: false` when errors persist (accepted anyway — one repair attempt) **or** when the repaired output carries fewer citations than the pre-repair output — that case fails the run (RED-175). | `citations_before` / `citations_after` / `deleted_by_repair` (RED-175), `passed`, `failed`, `missing`, `totalChecked`, `details`, `format?` + `derived?` (#169) |
| `GroundingFieldValueCheckAfterRepair` | Emitted after a field-values-grounding-repair attempt succeeds schema revalidation — re-runs the `field_values` corrector to verify the repair actually healed the ungrounded values (RED-398). `ok: true` when all values now pass and none were removed; `ok: false` when errors persist, or when the repaired output carries fewer grounded values (`deleted_by_repair: true`, run fails — RED-175). `values_before`/`values_after` count PASSED (grounded) values; `total_before`/`total_after` carry the ungrounded totals for observability. | `values_before` / `values_after` / `deleted_by_repair` (RED-175, grounded counts), `total_before` / `total_after`, `passed`, `failed`, `skipped`, `totalChecked`, `details`, `format?` + `derived?` (#169) |
| `CorrectReverifyAfterGroundingRepair` | After a grounding repair passes schema revalidation, every declared corrector (except `field_values` / `tool_values`, whose guarded reruns ARE the RED-398 / #274 deletion guards) re-runs on the repaired bytes — a grounding repair re-emits the WHOLE output, so fields a deterministic corrector added to the pre-repair bytes (phase, candidate_status, gate_version) vanish from the shipped output unless every corrector re-verifies. Verification-only; mutations apply, no LLM repair is re-entered. One row per re-run corrector. | `corrector`, `corrected`, `issues` |
| `GroundingMissing` | Pre-flight strict-contract failure: `grounded_in :source` is declared but `ir.context[source]` resolved to empty/missing content. Emitted BEFORE any LLM dispatch; the run returns `ok: false` immediately. Mock-mode (`CAMBIUM_ALLOW_MOCK=1`) is exempt — framework-plumbing tests that chain mock outputs through sub-gens get the legacy lax behavior. Always `ok: false`. | `errors[0].source` (the grounded_in source name), `errors[0].message` (hint pointing to `--arg` or pipeline `with:` binding) |
| `GroundingToolValueCheck` | Value-level grounding against the run's **own tool results** (#274), emitted when `grounded_in_tools` is declared on a `mode :agentic` gen. Walks the output and verifies each **numeric** leaf appears among the numbers the run's successful tool dispatches returned (numeric equality with a float-representation epsilon, not substring presence). Non-numeric leaves are **skipped**, never failed — strings are unverified by design. `ok: false` when any numeric value is ungrounded; those errors feed one repair attempt on the gen's model. Emits `ok: true` and skips for an empty corpus from a missing or prose-only corpus, naming which situation applies; **all dispatches failed ⇒ `ok: false` and the run fails** (SEC-F2), because a gen that declared the primitive cannot ship unverified numbers. | `skipped` (one of three reasons — `'no tool calls'` / `'no successful tool calls'` / `'tool results contained no numeric values'`), `tool_calls`, `successful_calls`, `corpus_numbers`, `groundable_tools` / `non_groundable_tools` (DEC-014), `fields`, `passed`, `failed`, `totalChecked`, `details` |
| `GroundingToolValueCheckAfterRepair` | Emitted after a tool-values-grounding repair passes schema revalidation — re-runs the `tool_values` corrector to verify the repair healed the ungrounded numbers (#274, mirrors RED-398). `values_before`/`values_after` count **PASSED** (grounded) values: a repair that drops a grounded value sets `deleted_by_repair: true`, reports `ok: false`, and **fails the run** (RED-175). Dropping a value that had *failed* is the fix working, not a deletion. An **unhealed** value also reports `ok: false` and fails the run — `grounded_in_tools` is deliberately stricter than the citation / field-value sites here, because a structured tool result supports exact comparison that freeform prose does not (#274). | `values_before` / `values_after` / `deleted_by_repair` (grounded counts, RED-175), `passed`, `failed`, `skipped`, `totalChecked`, `details`, plus the `GroundingToolValueCheck` meta |
| `DocumentExtractionFailed` | Pre-flight failure: native-document extraction from `ir.context` envelopes threw (malformed/oversized document input, unsupported provider) before any LLM dispatch; the run returns `ok: false` immediately with `errorMessage: "Document extraction failed: …"`. Always `ok: false`. | `errors: [{ message }]` |
| `BudgetParseFailed` | Pre-flight failure: `parseBudget` rejected a malformed budget value — a bad `max_duration` string, or a non-positive-integer `max_tokens`/`max_calls`/`max_tool_calls` — before any LLM dispatch. Fail-closed (a malformed cap can never silently degrade to "no limit"; reachable via `cambium serve`'s untrusted IR). The run returns `ok: false` immediately with `errorMessage: "Budget config invalid: …"`. Always `ok: false`. | `errors: [{ message }]` |
| `memory.read` | Per memory decl, before `Generate`. See RED-215 section below. | `strategy`, `scope`, `name`, `k`, `hits`, `bytes`, `embed_model?`, `embed_dim?`, `query_source?`, `query_preview?` |
| `memory.write` | Per writable memory decl, after `finalOk`. | `name`, `entry_id`, `bytes`, `written_by`, `strategy?`, `embed_model?` |
| `memory.prune` | On TTL/cap eviction (governance follow-up; wired but not yet fired). | `reason` (`"ttl"` \| `"cap"`), `count` |
| `ExecSpawned` | Exec sandbox started; emitted just before the substrate runs the guest code (RED-249). | `runtime`, `language`, `cpu`, `memory`, `timeout` |
| `ExecCompleted` | Exec finished normally (guest code exited, any `exit_code`). `ok: false` when `exit_code != 0`. | `runtime`, `language`, `duration_ms`, `exit_code`, `mem_peak_mb?`, `stdout_bytes`, `stderr_bytes`, `truncated` |
| `ExecTimeout` | Wall-clock cap hit before the guest finished. | `runtime`, `language`, `duration_ms`, `timeout_seconds`, `reason?` |
| `ExecOOM` | Memory cap hit. | `runtime`, `language`, `duration_ms`, `mem_peak_mb?`, `memory_limit_mb`, `reason?` |
| `ExecEgressDenied` | Substrate refused a network or filesystem operation. | `runtime`, `language`, `duration_ms`, `reason` (future: `kind`, `target`) |
| `ExecCrashed` | Substrate-infrastructure failure (not guest code error). | `runtime`, `language`, `duration_ms`, `reason` |
| `ExecSnapshotLoaded` | `:firecracker`-only (RED-256). Fired between `ExecSpawned` and the outcome event when the snapshot cache interacted with the call. Warm-restore path: cached snapshot was used. Cold-boot-and-save path: first call for a cache key; cold-boot ran and a snapshot was saved inline for next time. | `runtime`, `cache_key`, `restore_ms` (warm path) OR `create_ms` + `note` (cold-and-save path) |
| `ExecSnapshotFallback` | `:firecracker`-only (RED-256). Fired between `ExecSpawned` and the outcome event when the snapshot cache was bypassed; the VM cold-booted without saving a snapshot. | `runtime`, `cache_key`, `reason` (`missing` \| `non_canonical_sizing` \| `load_failed` \| `shared_mem_unsupported` \| `build_locked` \| `allowlist_hash_failed`), `fallback` (`cold_boot`). `allowlist_hash_failed` fires when hashing the filesystem allowlist's source directories threw at dispatch time (RED-258). |
| `tool.exec.unsandboxed` | Dispatch-time event when `runtime: :native` runs `execute_code` without isolation (explicit sharp-knife opt-in via `unsafe_native: true`; RED-249). Also surfaces as a stderr warning once per run. | `tool`, `deprecated: true`, `explicit_opt_in` (`true` when the gen used `unsafe_native: true`; `false` when emitted from a compiler-bypassing hand-crafted IR) |
| `PipelineRun` | Top-level wrapper for a pipeline run (RED-381). Replaces the gen-side `Generate`/`steps[]` shape — pipelines have `operators[]` instead. `ok: false` when any operator failed or the budget cap tripped; `error` carries a human-readable summary. | `name`, `entry`, `run_id`, `version`, `started_at`, `finished_at`, `meta: { total_tokens, total_tool_calls, operators_executed, budget_cap_tokens?, budget_cap_tool_calls? }`, `operators[]` (nested step entries), `log_events?`, `fired_by?`, `error?` |
| `PipelineStep` | One sequential step in a pipeline. Wraps the sub-gen's full trace. `ok: false` when the sub-gen failed validation/repair or threw. | `id`, `gen`, `method`, `started_at`, `finished_at`, `meta: { tokens, tool_calls }`, `output` (the step's output value — same as flows into `stepResults`; persisted for pipeline replay, RED-385 Phase A), `trace` (the full nested sub-gen trace — has its own `steps[]`), `error?` |
| `PipelineFanOut` | Parallel-branch operator in a pipeline (RED-381 Phase C). `meta.threshold` carries the resolved require-rule (`"all"` or `"at_least:N"`); `meta.on_branch_failure` carries the policy mode. `branches[]` has one entry per dispatched branch with `branch_id`, `ok`, `output` (per-branch output, ok branches only — RED-385 Phase A), `trace` (sub-gen trace), and `error?` on failures. | `id`, `collect_into`, `meta: { succeeded, failed, threshold, on_branch_failure }`, `output` (merged branch-output array, persisted for pipeline replay — RED-385 Phase A), `branches[]`. `meta.prewarm` is present whenever the fan-out is eligible for cache prewarm (concurrency > 1, multiple branches, not `--mock`, not opted out): `{ groups, fired, failed, tokens, skipped?, calls? }` — `groups` is the number of distinct (model tier × prefix) groups found (`0` = every branch was ungrounded or sub-floor, so no warm-up calls were sent; `groups` equal to the number of cacheable branches = nothing was shared, `skipped: "no-shared-prefix"` and again no calls were sent — RED-183), `fired`/`failed` are warm-ups that completed / threw (threw = swallowed; those branches ran cold), and `tokens` is the warm-up token spend (also folded into the fan-out's token rollup). `calls` lists each completed warm-up's `{ model, usage }`, cache writes included, when the provider reported usage. It is deliberately not shaped as a `meta.usage` step, so a cost reader that walks the trace for `meta.usage` does not count it by accident. An agentic branch is warmed through the tools path (see [[N - Orchestration Layer]]). |
| `PipelineBranchOn` | Conditional-routing operator (RED-381 Phase D). Records which branch fired. `fired_branch` is the matched `on` values array, or `null` if the `default` block fired. Nested operator traces appear under `operators[]`. | `signal` (the IR bind ref), `signal_value` (the resolved string), `fired_branch` (or null), `default_fired` (bool), `operators[]`, `meta: { total_tokens, total_tool_calls, operators_executed }`, `error?` |
| `PipelineBudgetExceeded` | Pipeline-level cap trip (RED-381 Phase B.2). Fires before the next operator dispatches (token check projects from the sub-gen's `model.max_tokens`) or after a step completes (tool-call check is post-spend). The pipeline terminates with `ok: false, failureKind: 'budget'`. | `id` (the operator that would have run / just ran), `metric` (`tokens` \| `tool_calls`), `cap`, `used`, `projected?` (token path only) |

## Memory events (RED-215)

Emitted per memory decl alongside the step pipeline. Read events run before `Generate`; write events run after the validate/repair loop succeeds (or are replaced by a retro-agent dispatch when `writes_memory_via` is declared).

- **`memory.read`** — fires once per decl. `hits: 0` is normal for empty buckets or `:log` strategy. For `:semantic` the meta includes the `embed_model` and `embed_dim` actually used; for `:sliding_window` it includes `k` (= `size`). Semantic reads additionally surface `query_source` (`"literal" | "arg_field" | "default"`, RED-238) and `query_preview` (the resolved query text, truncated at 200 chars) so trace consumers can tell which input drove the nearest-neighbor search.
- **`memory.write`** — fires once per writable decl on success. `written_by: "default"` for the trivial-default writer; `written_by: "agent:<ClassName>"` when a retro agent authored the write. Retro-agent failure modes emit `memory.write` with `ok: false` (`memory_write_agent_not_found`, `memory_write_agent_failed`, `memory_write_agent_dropped`) — the primary run still exits 0 (best-effort writes).
- **`memory.prune`** — reserved for the governance ticket. Meta shape is locked (`reason`, `count`) so the governance impl lands additively.

## Tool-policy events (RED-137)

Events emitted under `type: "tool.*"` alongside the `ToolCall` step whenever the runtime refuses or consumes a tool dispatch:

- **`tool.permission.denied`** — `ctx.fetch` denied egress. Meta: `tool`, `host`, `reason` (`denylist` | `allowlist_miss` | `block_private` | `block_metadata` | `invalid_url` | `unresolvable` | `unsupported_protocol`), `rule` (`"default"` for built-in blocks), `resolved_ips` (when DNS was consulted).
- **`tool.budget.exceeded`** — a per-tool or per-run `budget` cap was hit before dispatch. Meta: `tool`, `metric` (`max_calls` | `max_tool_calls`), `current`, `increment`, `limit`. A budget violation mid-agentic-loop terminates the loop (force final output); the event appears in the trace before the loop exits.

## Pipeline runs (RED-381)

### `cache_prefix` (#182)

Present on every `Generate` step. `{ judged_chars, used, excluded_chars }` —
the prompt-cache prefix decision, made observable.

| key | meaning |
|---|---|
| `judged_chars` | Length of the prefix the floor gate judged, i.e. **with** any `exclude_from_prefix` applied. |
| `used` | Whether the cached-prefix path was taken: eligibility (`grounded_in` on the single-turn path; waived on the agentic path) **and** `judged_chars >= 4096`. |
| `excluded_chars` | How many bytes `exclude_from_prefix` removed from the prefix. `0` for every gen that declares none — which is the whole corpus by default. |

The length that actually shipped is `judged_chars` when `used` is true, and
`judged_chars + excluded_chars` when it is false — below the floor the
exclusion is not applied at all, so the longer prefix goes on the wire (see
[[P - GenModel]] § `exclude_from_prefix`). Derivable from the two fields, so
there is no third one.

**Why it exists.** Excluding a large key can drop the prefix below the cache
floor and turn prefix caching *off* — the inverse of what the author asked
for — and before #182 the decision reached no trace field at all. Cambium does
not second-guess the trade-off (it is a legitimate one), so this is a signal,
not a gate. When a declaration is specifically the reason caching went off
(the prefix clears the floor without it and misses with it), the runner also
writes one `[cambium] exclude_from_prefix turned prompt caching OFF …` line to
stderr naming both lengths.

Not emitted on `AgenticGenerate` — the agentic loop re-sends its prefix every
turn, so the size gate is not the interesting variable there.

### `output_ceiling` (RED-174)

Present on `Generate`, `Repair`, and `AgenticFinal` when the step stopped
because the model hit its output ceiling rather than because it produced bad
JSON. Shape:

```json
{ "hit": true, "source": "reported", "ceiling": 1200, "declared": false, "completionTokens": 1200 }
```

- `source: "reported"` — the provider said so. Every built-in path reports it:
  Anthropic `stop_reason: "max_tokens"`, OpenAI-compatible
  `choices[0].finish_reason: "length"`, Ollama `done_reason: "length"`. These
  are normalized to a single `stopReason` on the provider result.
- `source: "inferred"` — the provider reported nothing and completion tokens
  reached the applied ceiling. Consulted only after a parse has already failed,
  so it can sharpen a diagnosis but never fail an otherwise-good run.
- `declared: false` means the ceiling was the built-in 1200 default, not a
  value the gen set. The distinction is in the error text, because a user who
  never wrote `max_tokens` has no reason to know 1200 exists. When a repair
  slot is declared, both the text and the `ceiling` value describe the repair
  model — "the gen's declared `max_tokens`" would point the operator at a
  limit that never applied (RED-176).

A ceiling hit — on `Generate` or on a `Repair` step — sets `failureKind:
"output_ceiling"` (wire `error.kind: "output_ceiling"`) and **stops the repair
loop**. Repair regenerates under the same `max_tokens` and truncates in the same
place, so continuing would spend every remaining attempt on a wall it cannot
move. On a `Repair` step the ceiling, `model_used` and the error text all name
the repair model (RED-176).

A reported ceiling fails the step even when the fragment happens to parse:
`extractJsonObject` slices to the last `}`, so a truncated response can yield a
*prefix* object that validates while silently missing content.

Pipelines produce a `type: "PipelineRun"` root trace instead of the gen-side `Generate`/`steps[]` shape. The top-level `operators[]` array carries one entry per declared operator (in declaration order). Each entry's `trace` field nests the sub-gen's full gen-side trace — `steps[]` of `Generate` / `Validate` / `ToolCall` etc. The runtime aggregates `meta.total_tokens` + `meta.total_tool_calls` across all nested sub-gens; `meta.budget_cap_*` mirrors `policies.budget` so visualization tooling can show the cap alongside spend without re-parsing the IR.

Operator ordering rule: `operators[]` reflects compile-time declaration order, NOT execution order. For `fan_out` (parallel) the branches all dispatch concurrently; per-branch `started_at`/`finished_at` capture actual execution windows.

## See also
- [[N - Failure Modes & Debugging]]
- [[C - Repair Loop]]
- [[P - mode]] — `mode :decision`'s `Generate`/`Repair` meta and why repair is terminal there
- [[S - Tool Sandboxing (RED-137)]]
- [[P - Memory]]
- [[N - Orchestration Layer]] — Pipeline trace shape, operator semantics, budget enforcement
- [`COMPATIBILITY.md`](../../COMPATIBILITY.md) § Trace step vocabulary — the 1.0 promise for this surface (framework-owned, additive: new step types OK, existing types never change shape)
