# Changelog

All notable changes to Cambium are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Cambium adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **A pipeline now counts the tool calls that an agentic gen makes.** `meta.tool_calls` on a
  `PipelineStep` and `meta.total_tool_calls` on the `PipelineRun` counted only `ToolCall` steps, but an
  agentic loop records its calls inside its `AgenticTurn` rows. The rollup read 0 for a step that made
  15 calls. Only calls that ran a tool count: an exact-duplicate call and a call that the gen's own
  budget refused are free, as in `budget per_run:`. `AgenticGenerate` carries that number as the new
  `meta.executed_tool_calls`; `total_tool_calls` is unchanged. **This also makes `budget tool_calls:` on a pipeline take effect for agentic gens.** The cap
  never saw their calls before, so a pipeline that was over its cap and passed can now stop with a
  budget error. Raise the cap if that happens.

## [0.16.0] — 2026-12-17 — The Conduit

Cambium reviews itself: every PR lands with a verdict from a pipeline that runs the same
orchestration layer users run, and this release is where that reviewer stopped being a fair-weather
demo. Its failures were real and each one taught the system something. A review died at exactly
300.8 seconds on a 58,088-token prompt — a buffered completion withholds its headers until the whole
answer exists, and undici kills the wait at 300, so any prompt past ~33k tokens was guaranteed dead
(#353). A verdict came back clean with 17 of 25 files unseen, because stage 2 judged stage 1's
excerpts instead of the diff (#320/#336). And the osmos experiment ended in the sharpest lesson: a
provider that accepted `reasoning_effort` per-request but rendered it as an advisory prompt hint,
thought through its own token ceiling at every effort level, and returned empty content — the dial
was a placebo by construction (#361). Each fix landed where the failure lived, and the pipeline now
runs on Maya, a provider probed before wiring — schema handling, effort behavior, even the
`/v1`-suffixed-secret trap the CI reviewer itself caught (#364).

The other theme is the one the release is named for: deltas now flow end to end. The provider
interface gained an optional `generateTextStream` — fragments arrive as they are produced, with an
exactly-once/in-order contract pinned across SSE, NDJSON, and every fallback (#357) — and the runner
threads them through the one place they are safe: the final Generate step of an eligible run, behind
a deliberately conservative static rule (#360). The CI review pipeline is the stress test that
justified both halves; serve-side SSE stays open for slice 3.

Around the headline work, five fixes came out of real runs: enum values that the model met for the
first time inside a repair prompt (#347), a JSON extractor whose trailing-text parse failures
re-billed ~100k prompt tokens per re-ask (#348), the undici wall above, the reviewer's evidence
binding, and an `input_truncated` rule made one-directional (#355). Every one traces to a recorded
production failure, and every fix to the place it broke.

### Added

- **Optional `generateTextStream` provider method (#357 — #345 part 1).** The provider interface gains an optional `generateTextStream(opts, onDelta)`: the same opts and `Promise<GenerateResult>` contract as `generateText`, plus a callback invoked with each visible content fragment as it arrives. Contract, pinned by tests: when the call resolves normally, the emitted deltas equal `result.text` exactly once, in order — across SSE/NDJSON deltas, or as a single emission on the fallback paths (a server that ignores `stream:`, the reasoning-channel rescue). Reasoning-channel text is never emitted while streaming (thinking blocks stay out of user-visible content); mid-stream failure keeps the already-delivered deltas (irrevocable) and surfaces the typed error. Out-of-tree providers that don't implement it keep type-checking; the widening is registered in `COMPATIBILITY.md` § runner library API.

- **Runner streaming threading — slice 2 of #345 part 2**: an optional `streamDeltas` hook on `RunGenOptions`/`RunGenFromIrOptions`, and the static eligibility rule `isStreamEligibleFinalStep` (exported, with its `StreamEligibilityInput` shape): only the final Generate step of an eligible run dispatches through the provider's optional `generateTextStream` (part 1's contract). Eligibility is deliberately conservative — replay, `mode :agentic`/`:decision`, a nonzero repair budget (which also rules out the #273 no-JSON re-ask, gated on `attempt < maxAttempts`), compound/consistency constraints, corrector declarations, and citation enforcement (`grounded_in`, including `verify: 'field_values'` — RED-392's implicit corrector mutates and repair-regenerates regardless of `require_citations`) all disqualify. An ineligible run never fires the hook; no wire change (serve SSE stays deferred to slice 3).

### Changed

- **The CI self-review pipeline runs on Maya** (#361): `:default` now resolves to `maya:glm-5.3-flash` — GLM-5.3-Flash (320B/A18B MoE) through a new RED-393 app provider (`app/providers/maya.ts` on the `openaiCompatible` factory), probed before wiring: native `response_format` json_schema accepted and honored, `reasoning_effort: "high"` produces a live `reasoning_content` channel, `max_tokens: 32000` accepted, 128K context at 4 parallel slots. The Forgejo workflow probes `CAMBIUM_MAYA_BASEURL`/`CAMBIUM_MAYA_API_KEY` secrets and the compile gate now accepts `effort` on `maya:` ids alongside `anthropic:`/`omlx:`. This supersedes the osmos experiment: osmos-evo-1214-s turned out to treat `reasoning_effort` as an advisory prompt hint (minimal/low→50, medium/high→75, rendered as one system-block line), ignored on oversized prompts — at every level the reviewer thought through the declared `max_tokens` ceiling, returned empty content, and burned the run; the `:high`→`:medium`→`:low` dial was a placebo by construction.
  - The endpoint serves exactly one model, so `:fast` (gaia_solver) and the repair slot ride `maya:glm-5.3-flash` too — the old `omlx:nvidia/nemotron-3-nano-4b` repair id sent every structural-repair dispatch to a dead localhost default the moment `:default` left the omlx built-in, turning the previously-inert alias into a run-killer on any validation failure. `:embedding` stays `omlx:bge-small-en` (nothing in this workspace references it).
  - A `CAMBIUM_MAYA_BASEURL` secret set with a trailing `/v1` would double the path on every dispatch — the `openaiCompatible` factory only trims a trailing slash; the `/v1`-strip in `normalizeOmlxBaseUrl` is omlx/embed-only. The provider now strips it itself (`resolveMayaBaseUrl`, #364), matching the workflow probe's `${CAMBIUM_MAYA_BASEURL%/v1}`.

### Fixed

- **`#353` — SSE transport on `omlx` removes the 300s undici wall.** A buffered (non-streaming) completion withholds its response headers until the whole answer exists, and undici kills header waits at 300s — PR #351's CI review died at exactly 300.8s on a 58,088-token analyze prompt, and any prompt over ~33k tokens was guaranteed dead regardless of the 128k window. New `streaming` knob on the `openaiCompatible` factory (default off — vanilla bodies stay byte-identical); the omlx built-in enables it, env-gated (`CAMBIUM_OMLX_STREAMING`, default on, `=0` disables): `generateText` sends `stream: true` and assembles the SSE deltas into the same buffered shape, so downstream consumers see no difference.
- **`#320`/`#336` — the CI reviewer judges the diff, not stage 1's excerpts; the verdict is capped on clipped input.** Stage 2 of the CI review pipeline now binds `diff` alongside `analysis` and `surfaces` — the recorded failure (#333) approved 8-of-25-files-clean with tests the diff contained; the reviewer was passing on stage 1's ≤5 excerpts. One mechanism carries both fixes: `input_truncated` caps the verdict, and the cap is a floor the model's own reading can escalate — never de-escalate — because the header is authoritative and inference from visible bytes can only go one direction (#355).
- **`#347` — enum/const allowed values are printed in the schema prompt block.** `schemaPromptBlock` rendered an `enum` field as its bare type, so the model met the allowed values for the first time in an AJV error inside a repair prompt (Amazon Ergo on Bedrock: 11 enum fields, all 8 attempts in one run failing validation, 71 errors across two array-item fields). Enum/const fields now render `one of: …` after the required marker — on scalar fields, type-arrays, and array items.
- **`#348` — balanced-brace JSON extraction: trailing text no longer kills the parse.** `extractJsonObject` cut from the candidate `{` to the LAST `}` in the text, so a complete object followed by anything holding a brace — a second object, a note with a `}` — failed `JSON.parse` and the runner's ReaskForJson resent the whole prompt (Amazon Ergo on Bedrock: 2 of 8 attempts in one run, ~100k prompt tokens per re-ask, ~18% of the run's cost). The extraction now scans forward with a brace counter that skips string contents and escapes and parses the first balanced object (as Python's `raw_decode` does); the legacy cut-to-last-`}` stays as a fallback.

### Security

- **`undici 8.13.1 → 8.14.1` in the runner** — thirteen advisories published 2026-12-04, all patched in 8.14.1 (verified against the v8.14.1 release notes and each advisory's publication timestamps): TLS certificate-validation bypass via `servername` reused on cross-origin redirects (GHSA-fgj4-8x8v-fqhm, high — the same advisory class 0.15.0 remediated); cache poisoning and cross-user disclosure via a protocol-relative redirect path (GHSA-v75p-g438-v7rr, high); DoS via unhandled exception in `stream()` on request-body errors (GHSA-mf4q-95qj-5v8f, high) and via unhandled exception resuming tuple-array header requests (GHSA-4232-7jh5-4qqf, high); plus nine further advisories across HTTP/2 reconnection DoS, unbounded cache memory from tiny response chunks, cache poisoning via a mismatched Host header, cross-user cache disclosure via Vary on background 304 revalidation, improper certificate validation via `EnvHttpProxyAgent` dropping target TLS options, proxy credential disclosure via a shared ProxyAgent headers object, and quadratic Cache-Control parsing, at moderate-to-low severity. The parser-assertion DoS (GHSA-h5rf-4xrf-76mc) is **not applicable** — its 8.x fix shipped in 8.4.1, below the old pin. **`npm audit` reported clean on 8.13.1 — the npm advisory database had not ingested the batch** (OSV still returns nothing for `undici@8.13.1`); this sweep checked GitHub's advisory list directly, which is why it caught what the toolchain missed. 8.14.1 published 2026-12-04 — clears the 7-day age window.
- **`semver 7.8.5 → 7.8.6` via an exact `overrides` pin** (CVE-2026-137201 / GHSA-rfgr-cjwv-66j6, moderate): ReDoS in range parsing. The vulnerable 7.8.5 came in through `node-abi@3.94.0` (optional, the prebuild ABI map) whose floating `^7.3.5` resolved into the affected range — exactly the transitive case the dependency policy pins with `overrides`. Patched release published 2026-11-02; the override alone did not re-resolve the optional subtree (`npm update semver` was needed) — noted for the runbook.
- **`cambium-client` (Python): `httpx ≤ 0.29.0` is affected by CVE-2026-142228 (GHSA-f8mw-528c-5fc8, high)** — unbounded response decompression lets a malicious server stack `Content-Encoding` layers and exhaust client memory. **No patched release existed on PyPI at this writing** — the fix (encode/httpx#3889) is merged on master but unpublished — so there is nothing to pin; `pyproject.toml`'s upstream range (`>=0.27.2,<1.0`) admits the patched version the moment it publishes. Documented rather than papered over.

### Upgrade from 0.15.0

Nothing in the DSL, the IR, or the serve wire.

- **`omlx` `generateText` now streams by default.** The omlx built-in enables the SSE transport
  (`CAMBIUM_OMLX_STREAMING=0` disables it). Servers that answer buffered JSON keep working — the
  consumer sniffs the first chunk and accepts both shapes — so most omlx setups need no change; only
  a proxy that mishandles `stream: true` would, and that is what the env var is for.
- **Streaming is new-but-inert.** A runner consumer that never passes `streamDeltas` gets
  byte-identical behavior to 0.15.0; a provider without `generateTextStream` keeps type-checking and
  dispatches batch. Nothing fires the hook unless a consumer opts in and the eligibility rule holds.
- **The compile effort gate accepts `maya:` ids.** One more prefix alongside `anthropic:`/`omlx:`
  (#361); the refusal message text updated to match. In-tree app providers are a workspace escape
  hatch, not a framework change — out-of-tree installs see only the compiler message.

## [0.15.0] — 2026-12-07 — The Witness

A number in an output was indistinguishable from a number the run earned. An agentic gen dispatched its tools and wrote its prose, and nothing ever compared the finished output against the evidence the run itself collected. `grounded_in_tools` closes that gap: it harvests every number the run's successful tool dispatches returned, verifies each numeric leaf in the output against that corpus, and gives the model one repair attempt to fix what is off. Because a structured tool result supports exact comparison in a way freeform prose never can, an unhealed value fails the run instead of leaving a trace row. The narrowness — numeric leaves only, a required `fields:` allowlist, only structured results contributing a corpus — is documented rather than papered over, and `meta.skipped` names the tools that cannot ground at all.

The other half of the cycle was keeping finished work from being thrown away. A budget violation after the model had produced its validated 11–13k-char analysis discarded it as `output: null` (#310). A repair that deleted exactly the values that FAILED grounding — the point of the repair — was misjudged as content loss and killed the run (#311). A one-character key typo burned both repair attempts (#312), a repair that returned only the fields it fixed replaced the whole candidate with a fragment (#314), and corrector mutations after a grounding repair reached the output without a schema re-check (#327). The budget gate now preserves what it could not spend on; the deletion guard counts grounded values, not checked ones; provable typo renames and fragment merges happen mechanically before any model call. Runs still fail honestly — they just stop destroying work they were holding.

The cache economics got an outside contributor. A fan-out of tool-less gens followed by an agentic critic wrote the whole prompt to the Anthropic cache twice, because the tools block leads the cache key; #341 — Kenneth's first contribution, ported in from the public mirror — keeps zero-budget gens on the tool list under `tool_choice: none` so they share one entry, stops the forced-final turn from dropping tools, extends fan-out prewarm to agentic branches, and prices every call in the trace (`meta.prewarm.calls`, `model_used`). And the supply chain got a CVE sweep it had never run: `npm audit` found six vulnerable package names — eight advisories on `undici` on the egress path, one a TLS certificate-validation bypass — all remediated inside the 7-day age window, no emergency allowlist (#343).

The Witness is the name for all of it: an output is no longer trusted because the run said so — it is attested by the run's own evidence.

### Added

- **`grounded_in_tools` — verify a gen's numeric output against the run's own tool results (#274).** A new top-level keyword for `mode :agentic` gens: `grounded_in_tools fields: [:price, :volume]`. Post-generation the runner collects every number the run's successful tool dispatches returned, verifies each numeric leaf in the output against that corpus, and feeds failures into one repair attempt on the gen's model — a fabricated volume or P/E is caught at run time instead of shipping `ok: true`. Deliberately narrow, and the narrowness is documented rather than papered over: `fields:` is a **required** allowlist (derived/computed fields are not tool-sourced), strings are never checked, and only tools returning structured numeric JSON contribute a corpus — `meta.skipped` plus `groundable_tools` / `non_groundable_tools` say which tools can actually ground. It is deliberately **stricter** than prose grounding: a structured tool result supports exact comparison, so an *unhealed* value fails the run rather than a trace row; the RED-175 deletion guard carries over unchanged. IR: `policies.tool_grounding`, absent-when-unset — every in-tree gen compiles byte-identically. New trace types `GroundingToolValueCheck` + `GroundingToolValueCheckAfterRepair`. See [[P - grounded_in]] § Grounding against tool results.

- **`budget per_run: { max_calls: 0 }`.** A gen with a run budget of 0 tool calls lists its tools and answers in one turn without calling any. With the two changes above, a fan-out of such gens and an agentic step after it that does call the same tools (a critic that checks the fan-out's findings) share one cached prompt: same tools, same system text, same prefix. Before, the step after the fan-out could not read the fan-out's cache at all and wrote the whole document again. `max_tokens` and the per-tool `max_calls` still require a positive integer.
- **`CambiumProvider.supportsToolChoiceNone`** and **`GenerateWithToolsOpts.toolChoice`** (provider-author contract, additive). `anthropicCompatible` sets the flag.
- **A gen with a tool budget of 0 is told so.** Its tools stay in the request for the shared cache prefix, so the runner adds one sentence after the cache breakpoint (`NO_TOOL_CALLS_NOTE`): no tool call will run, and the gen must work from the material in the prompt. The cached prefix is unchanged.
- **`model_used` on `AgenticFinal` and agentic `ReaskForJson` trace rows** (additive trace fields). Both carry `usage`, and a cost reader needs the model to price it. A one-turn loop has no `AgenticTurn` row to take the model from, so its whole spend went unpriced.
- **`meta.prewarm.calls`** on `PipelineFanOut` (additive trace field): each completed warm-up's `{ model, usage }`, cache writes included. Before, the trace kept only `tokens` (input plus output, no cache tiers), so a cost reader had to infer the warm-up's cache write.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.15.0` in lockstep. MINOR: the release adds a DSL keyword (`grounded_in_tools`), an IR field (`policies.tool_grounding`), new trace step types (`GroundingToolValueCheck`, `GroundingToolValueCheckAfterRepair`), new additive trace fields (`model_used`, `meta.prewarm.calls`), and a newly-valid budget value (`per_run: { max_calls: 0 }`) — additive moves on promised surfaces per COMPATIBILITY.md. `cambium-client` (Python) is unchanged this cycle, so PyPI is a no-op.
- **`effort` now steers OpenAI-compatible (`omlx:`) models (#317).** The compile gate accepts `effort` for `omlx:` model ids (previously an error), and the `openaiCompatible` provider forwards it as `reasoning_effort` on both the single-shot and agentic request bodies, clamping `xhigh`/`max` to the wire ceiling `high` (llama.cpp honors the field: strict 400 on junk values, reasoning channel toggles). Anthropic behavior unchanged (`output_config.effort`). Any other provider still refuses — there the value could never apply. Documented in [[P - GenModel]] § `effort`.
- **Mixed fallback chains with `effort` warn instead of erroring silently or at all (#301).** A chain like `model "anthropic:claude-opus-4-7", "ollama:qwen"` plus `effort :max` is legal (RED-421 degrades are deliberate) — the compiler now emits a stderr warning naming the specific leg that can't honor the control (`effort: 'max' applies to '<primary>' but not to fallback[0] '<id>'`), while `anthropic:`/`omlx:` legs stay silent and the IR JSON on stdout stays clean. The warning lives in `compile.rb` (not `cli/lint.mjs`) because only the compiler sees alias-resolved fallback ids. Documented in [[P - GenModel]] § `effort`.

- **`per_tool.max_calls: 0` is now valid budget policy and means "tool disabled"** (was: a parse error). Use case: `per_tool: { web_search: { max_calls: 0 } }` in a point-in-time backtest, where live search would leak the present. The spend check (`calls + add > max_calls`) rejects the first call, so no dispatch-time changes were needed. Caveat for `mode :agentic` gens: that first refusal trips the run-level budget backstop (a mid-loop `checkBeforeCall` violation force-ends the generation loop), so disabling a tool the model might reach for is fail-closed — one attempt ends the run. Deny via `uses` instead if the run should proceed without the tool. Documented in [[S - Tool Sandboxing (RED-137)]] § Budget state.
- **CI review input is built by `scripts/build-review-input.sh` — exclusions, widest-that-fits `-U` context, authoritative metadata header, `--stat` trailer.** The workflow's `git diff` was the three-dot merge-base diff at the default `-U3`, with no exclusions, no byte cap, no truncation flag, no metadata header — the reviewer got a diff that could not show a hunk's preconditions, and no way to know it had been clipped. The builder (the same script the README's manual recipe calls, one source of truth) now: drops `package-lock.json` / `dist/` / `*.map` / `*.min.js` from the body (names still reach the reviewer via the `--stat` trailer); widens `-U` from 25 down to 3 as far as a `MAX_BYTES` cap (default 60000, env-overridable) allows, and records which width it settled on; writes a `## Review input metadata` header computed from git **before** any clipping (`files_changed`, `diff_context_lines`, `input_truncated` + a NOTE when clipped) that both stages are instructed to trust over their own counting; and appends the `--stat` trailer. Note the exclude pathspecs need the `glob` magic to match root-level files — `:(exclude)**/package-lock.json` silently matches nothing at the repo root. The workflow also now probes the **model NAME**, not just reachability (grep `/v1/models` for the `:default` alias read from `models.rb`, fail fast with "not served by …"), and the probe-failure diagnostics no longer attach the bearer token to `curl -v`.
- **Workspace `:default` model alias now matches the model actually served: `omlx:orinth-1.0-35b@q8_0` → `omlx:glm-5.3-flash`.** One line in `app/config/models.rb`; every gen referencing `model :default` — including both CI review stages (`CambiumDiffAnalyzer` + `CambiumPrReviewer`) — picks it up on next compile, so the golden-IR snapshots move with it (`vitest run -u`, the intentional upgrade path). The review workflow now probes the **model NAME** (not just endpoint reachability) and fails fast when `:default` isn't served. The `omlx` provider prefix stays — it's the OpenAI-compat-with-quirks provider, not a host binding. `CAMBIUM_OMLX_BASEURL` must point at the serving host's endpoint for real-LLM CI reviews.
- **Allowlist-named IP literals beat the private-range block (#318).** An IP explicitly listed in the policy network allowlist is operator intent (a local test double at 127.0.0.1 for point-in-time replay) — the egress guard now lets it through `block_private`. Denylist and metadata gates still outrank the allowlist; unlisted private ranges are unchanged. `GuardDecision.matched` gains the `allowlist_ip` value.
- **vitest 3.2.7 → 4.1.12 (#321).** `vite` promoted to an explicit devDependency (a vitest-4 peer requirement; the 7.3.6 pin stays) and `tinyexec` pinned to 1.3.1 (vitest 4 pulls a floating range whose newest member fails the 7-day minimum-release-age gate). Scaffolded projects get vitest 4 to match (`cli/init.mjs`). Baseline `npm audit` moved 10 vulns (2 critical) → 6 (0 critical).
- **Compiled IR said where you built it (#296).** `cambium compile` stamped `entry.source`
with the path it was handed — absolute for the `--out-dir`/compile-all shape
every engine-mode build uses — so every shipped `.ir.json` carried the build
machine's layout (`/home/<ci>/work/…`, `C:\Users\<you>\…`) in a distributable
artifact: a privacy leak in the artifact, and a byte diff on every build host.
`entry.source` is now workspace-relative when the gen sits under the compile
cwd, kept verbatim when it lies outside it (an honest absolute pointer beats a
relative path that resolves into the wrong workspace). Nothing load-bearing
moved — precompiled artifacts already anchor discovery on their own on-disk
location (#195) — and `cambium run --ir` / `serve --precompiled` behave
identically because every reader re-resolves the field against run-time cwd.

- **A turn that may not call a tool keeps its tools listed, so it reads the prompt cache.** A forced-final agentic turn used to send `tools: []`. Anthropic builds the cache `tools` → `system` → `messages`, so the missing tools block changed the first block of the prefix and the turn re-wrote the whole cached prompt (system text and document) at the 1.25× write price. The turn now sends the same tools with `tool_choice: {type: "none"}`, which forbids a call. On Claude Opus 5.5 a `tool_choice` change keeps every cache level: a `none` request and an `auto` request with the same prefix read each other's cache in full (23,386 of 23,386 tokens, measured 2026-12-01). Anthropic's caching docs list `tool_choice` as a messages-cache invalidator. On a model that behaves that way, the turn still keeps the tools and system levels, so it is never worse than the old `tools: []` turn, which kept none. Providers without the new `supportsToolChoiceNone` flag (oMLX, Ollama, custom ones) get `tools: []` as before. See `COMPATIBILITY.md` § Behavior register.
- **Fan-out prewarm warms agentic branches.** #228 skipped them, because the warm-up went through `generateText`, which sends no tools, so it could not write an entry an agentic call reads. An agentic branch now warms through the tools path, with its own tool definitions, the agentic system text and prefix, and `tool_choice: none`. The tools block is part of the warm-up group key.
- **The agentic system text allows a run that may not call a tool.** Its tools line now reads "You have access to tools. Call them as needed to complete the task, unless this request says that no tool call will run." A zero-budget gen and a gen that may call its tools must send the same system text to share a cache entry, and the old line told the zero-budget gen to call tools that it may not call. The changed bytes make every agentic gen write its cache entry one more time after the upgrade.

### Fixed

- **Budget failure preserves a validated final output (#310).** The budget gate stops spending, not finished work: a `BudgetExceededError` that fired AFTER the model produced its final output discarded a complete 11–13k-char analysis as `output: null`. Every generate branch now stashes its parsed candidate before the `budgetTrack` calls that can throw; on violation, the catch re-validates the stash with no model calls and preserves it. The run still fails honestly (`ok: false`, `failureKind: 'budget'`, exit 1), and `trace.final.output_preserved` marks it — a preserved output is a failed run's artifact, never a green one. New trace steps `ValidateRescuedAfterBudget` + `final.output_preserved`.
- **Deletion guard counts grounded values, not totalChecked (#311).** RED-398's post-repair re-verify compared `totalChecked` before/after, so a repair that deleted exactly the values that FAILED the grounding check — fabrications, the whole point of the repair — was misjudged as content loss and killed the run. The guard now compares PASSED counts (the comment always said "fewer GROUNDED values"); `total_before`/`total_after` stay in `meta` for observability. RED-175's citations-path guard is unchanged — its fail-closed rationale is provenance loss, a different contract.
- **Mechanical typo-key repair before any repair model call (#312).** A one-character key typo (`technicalals` for required `technicals`) burned both repair attempts converging one error per pass. New `mechanical-repair.ts` renames provably-typo'd keys (undeclared extra X + declared-missing required Y at the same `instancePath`, Levenshtein ≤ 2, keys ≥ 4 chars) and re-validates in place — no fabrication, no deletion, no attempt consumed.
- **Repair-fragment merge + mechanical string→number/boolean coercion (#314).** A repair that returns only the fields it fixed (missing root `required` keys the candidate had) is provably a fragment — it is now overlaid onto the pre-repair candidate (objects merge key-by-key, arrays and scalars replace) instead of replacing it wholesale. Similarly, a string that parses as a finite number under a `type: number` schema is a quoting slip — coerced before the next validation. Same discipline as the typo renames: nothing fabricated, nothing deleted, re-validation decides. Trace steps `MechanicalRepair` + `ValidateAfterMechanicalRepair` + `RepairFragmentMerge`.
- **Grounding value-level check skips a bare-ticker document (#314).** A filing-grounded gen invoked with a bare ticker gets a document that is just the ticker symbol (a handful of characters). Checking 27 substantive values against a 3-character document manufactures failures — two repair generations then a `deleted_by_repair` hard-fail. Value-level verification now skips (`ok: true`, `meta.skipped: 'no substantive grounding document'`, `doc_chars`/`min_doc_chars` in meta) when the document is shorter than `MIN_GROUNDED_DOC_CHARS` (32). The `GroundingMissing` pre-flight still catches a truly absent document; genuine short documents are still verified.
- **Deduped agentic tool calls are no longer charged to the spend budget.** A repeat-happy model (NTDOY 2026-11-03: alpha_vantage 11/10, most of them dedup no-ops) tripped the post-loop budget check and discarded an already-produced final output. Deduped calls never dispatch and cost zero API spend; the loop's `totalToolCalls`/turn-limit backstop still bounds repeats. The charge contract in `budget.ts` is updated to match.
- **extractJsonObject start heuristic fixed + structural trailing-comma rescue.** The start heuristic preferred an inner object over a pretty-printed top-level one, slicing from the first inner opening brace and guaranteeing a parse failure. All candidate starts are now tried in order of appearance, with structural trailing commas (comma before a closer) stripped by a string-aware scanner as a retry. Agentic parse failures now surface the parse error and a context window in the log.
- **IPv4 preferred when pinning the guarded connect target.** IPv6 paths to some CDNs TLS-time out (measured on Cloudflare, 2026-11-02); pinning `resolved_ips[0]` blindly picked v6 whenever DNS returned it first. `guardedFetch` now prefers a v4 candidate when one is present.
- **All correctors re-run after a grounding repair.** A grounding repair re-emits the WHOLE output, so fields a deterministic corrector added to the pre-repair bytes (phase, candidate_status, gate_version) vanished from the shipped output. `CorrectReverifyAfterGroundingRepair` now runs every declared corrector (except `field_values`, whose guarded rerun IS the RED-398 deletion guard) on the repaired bytes before acceptance.
- **`schema` is threaded into `CorrectorContext`** (additive): a deterministic corrector can target paths from the contract itself instead of a hand-maintained field list that drifts when the gen changes. First consumer: zach-stocks numeric_nulls.
- **Splat-key hashes symbolized in `compile.rb` (#309).** The per-method IR hash splatted six string-keyed option hashes with `**`; on Ruby versions where that pattern isn't permitted it raised the opaque `hash key "returnSchema" is not a Symbol (TypeError)` before any generation, with a traceback pointing nowhere near the cause. The keys are symbolized now — output-neutral by construction (`JSON.pretty_generate` serializes symbol keys as strings), verified byte-identical across the golden corpus.
- **Engine-mode schemas discovery resolves compiled `schemas.js`/`schemas.mjs` siblings (#326).** `runGenFromIr`'s engine-mode schema load hardcoded `<engineDir>/schemas.ts` — a dev-time artifact that never ships in npm tarballs — so a published engine host (its bundler emits `schemas.js` beside the compiled wrapper) hit `Engine schemas file not found` on every run. Resolution order is now `schemas.js` → `schemas.mjs` → `schemas.ts`; the dev-time `.ts` path is unchanged.
- **Grounding-repair corrector mutations are schema-rechecked (#327).** The `CorrectReverifyAfterGroundingRepair` loop shipped the `field_values` rerun's corrector mutations without an AJV re-check — safe on prior bytes, but the repaired bytes are NEW, and a mutation that breaks the schema now fails the run closed (reusing the `ValidateAfterCorrect` step type, no new vocabulary). The 32-char value-grounding document floor is documented in [[P - grounded_in]] § `verify: :field_values`.

New trace step types (all additive per COMPATIBILITY.md surface 4): `MechanicalRepair`, `ValidateAfterMechanicalRepair`, `RepairFragmentMerge`, `CorrectReverifyAfterGroundingRepair`, `ValidateRescuedAfterBudget`. Wire behavior: a `budget_exhausted` failure response may now carry a non-null `output` (contract-valid, unaudited — see `C - Serve Mode`).
### Security

- **Dependency CVE sweep (#343).** `npm audit` flagged six vulnerable package names (3 high, 2 moderate, 1 low); the severe one sat on the runtime egress path: `undici` 8.11.2 carried eight advisories including a TLS certificate-validation bypass (GHSA-2m5v-pch6-74hx), all affecting ≤ 8.12.1. Bumped to **8.13.1** — outside every affected range AND inside the 7-day age window, so no `CAMBIUM_DEP_AGE_ALLOWLIST` was needed (8.14.1 fixes the same set and ages in 2026-12-11; a one-line bump if you track latest). Also `vite` 7.3.6 → 7.3.8 (launch-editor RCE class + Vite server advisories; dev-only surface), `smol-toml` 1.7.2 → 1.9.1 (quadratic-parse DoS), `fast-uri` override 3.1.7 → 3.1.9 (URI-spoofing set via ajv), `source-map-js` → 1.3.0 (event-loop DoS), `esbuild` re-resolved outside the 0.27.3–0.28.0 dev-server advisory. The Python client was checked separately: `pip-audit` reports no known vulnerabilities. Gates: `npm audit` 0 vulnerabilities (full and `--omit=dev`), `audit:ages` 172/172.

### Upgrade from 0.14.1

Nothing in the DSL vocab, the IR shape, or the serve wire requires a change — every surface is additive, and existing gens compile byte-identically except the agentic system text (below). New keywords and values (`grounded_in_tools`, `per_run: { max_calls: 0 }`) are opt-in; new trace fields (`model_used`, `meta.prewarm.calls`, `trace.final.output_preserved`) are read-only metadata you can ignore.

**Agentic gens change bytes — expect one extra cache write after the upgrade.** The forced-final turn keeps the tool list with `tool_choice: none` instead of sending `tools: []`, and the agentic system text gains the "no tool call will run" sentence. Every agentic gen writes its cache entry one more time post-upgrade; from then on a zero-budget gen and an agentic gen calling the same tools share one entry. Providers without `supportsToolChoiceNone` (oMLX, Ollama, custom) send the old `tools: []` request, byte-identically. Fan-out prewarm now covers agentic branches through the tools path — a behavior change for pipelines fanning out agentic gens with `concurrency > 1`.

**Compiled IR changed shape.** `cambium compile` now emits a workspace-relative `entry.source` when the gen sits under the compile cwd (#296) — shipped `.ir.json` artifacts stop carrying the build machine's paths. Nothing load-bearing moved; every reader re-resolves the field against run-time cwd (#195).

**Scaffolded projects get vitest 4** (`cambium new` ships vitest 4.1.12); existing projects keep whatever they scaffolded with. The workspace `:default` model alias moved to `omlx:glm-5.3-flash` — internal to this repo's CI configs, relevant only if you vendored them.

## [0.14.1] — 2026-10-02

`npm audit` flagged the pinned `undici@8.10.0` with three HIGH-severity advisories two months
after it landed. None of the three turn out to be reachable through how Cambium actually calls
undici — but a direct dependency sitting on every tool's egress path doesn't get to wait for the
next minor to find out which CVEs matter.

### Security

- **`undici` 8.10.0 → 8.11.2 — three HIGH advisories, none reachable through Cambium's own usage.** [GHSA-rfgv-xxqx-mfg5](https://github.com/advisories/GHSA-rfgv-xxqx-mfg5) (DoS via unrequested WebSocket subprotocol), [GHSA-w293-vg96-wgc3](https://github.com/advisories/GHSA-w293-vg96-wgc3) (TLS certificate validation bypass via dropped connect options in `BalancedPool`), and [GHSA-vp8m-p9jh-q5pm](https://github.com/advisories/GHSA-vp8m-p9jh-q5pm) (cross-origin cache poisoning via missing origin isolation in interceptors) all require a surface `network-guard.ts#guardedFetch` doesn't touch: it dispatches through a plain `undici.Agent` + `fetch`, never `BalancedPool`, an interceptor chain, or a WebSocket. Fixed regardless, along with four MODERATE and two LOW findings in the same `<8.10.2` range (WebSocket permessage-deflate decompression DoS, orphaned `RetryHandler` response body, response splitting via retry interceptor, cross-user cookie disclosure, oversized chunked-response truncation, unsafe-method cache replay) — none of those reach Cambium's usage either, for the same reason. Direct, exact-pinned dependency (`packages/cambium-runner/package.json`), so remediation is a version bump with no `overrides` entry. 8.11.2 rather than the advisories' minimum 8.10.2: latest 8.x, 8 days old at the time of the bump — clear of the 7-day `minimum-release-age` gate (`npm run audit:ages`: 181/181 pass). ([#305](https://source.deerlarch.net/sbkeider/cambium/issues/305))

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.14.1`.

### Upgrade from 0.14.0

Nothing in the DSL, the IR, or the serve wire changed. Re-install to pick up the patched
`undici`; no gen, pipeline, or app code needs to change.

## [0.14.0] — 2026-09-29 — The Receipt

Three of eighty-eight real agentic runs shipped `ok: true` with a ticker the source document
never mentioned. AAPL had become NVDA. Nothing had failed: the gen finished its tool work,
wrote the answer up in prose instead of JSON, and the structural repair pass — which sees a
schema and a task and nothing else — filled the fields in. There was no candidate to reshape,
so it invented one. The run recorded a success.

No output is not wrong output, and the two need different answers. A gen that returns no
parseable JSON now re-asks its own model, inside the same conversation, with the tool
transcripts still in front of it; if that second ask also comes back without JSON, the run
fails and says so. Structural repair keeps the job it can actually do — reshaping a candidate
that exists.

Fixing that exposed two more places where a run described work it had not done. A run whose
re-ask never fired still reported that it had, because the terminal row read an intent rather
than the rows on disk. A re-asked candidate re-validated as `ValidateAfterRepair` in runs that
contain no `Repair` row at all. Both now name what happened: `ReaskForJson` and
`ValidateAfterReask` are the new rows, and the terminal outcome is read off the rows actually
present.

The same shape turned up twice more, away from the repair loop. The field-values verifier was
failing `$13,769 million` against a filing that prints `Revenue $13,769` under a header reading
"(in millions)" — across ten runs, thirty-one of forty-four flagged values had their number in
the source verbatim, and since #175 a false positive costs the whole run rather than one
quietly deleted value. And `effort` — an Anthropic steering control that has been in the DSL
since 0.9.0 — compiled into the IR, was read by every step handler, was honored by the request
builder, and was dropped by the one dispatcher between them. Every gen that declared it ran at
the model's default.

None of these produced an error. Each produced a confident answer about work that had not been
done, which is the harder failure to see and the reason this release is named for the record
rather than the result.

### Added

- **`grounded_in_tools` — ground a gen's numeric output in its own tool results (#274).** A new top-level `GenModel` keyword for `mode :agentic` gens: `grounded_in_tools fields: [:price, :volume]`. Post-generation, the runner verifies that each numeric leaf in the output actually appears among the numbers the run's tools returned, so a fabricated volume or P/E is caught at run time instead of shipping `ok: true` — and, unlike the citation and field-value grounding sites, an **unhealed** value fails the run rather than being accepted after one repair attempt, because a structured tool result supports the exact comparison that freeform prose does not. Purely additive on the DSL surface (a new keyword, no kwarg renamed or narrowed) and on the IR: `policies.tool_grounding` is absent-when-unset, so every existing gen compiles byte-identically — verified by recompiling all 22 in-tree gens/pipelines against pre-change `main` and `cmp`-ing the output. Two new trace step types ship with it (`GroundingToolValueCheck`, `GroundingToolValueCheckAfterRepair`); `ValidateAfterGroundingValues` is reused with an added `meta.subject` rather than overloaded. Deliberately narrow, and the narrowness is documented rather than papered over: **numeric leaves only** (strings are skipped — presence checks pass a wrong identifier that appears as a peer mention, and whole-scalar equality fails correct values from prose tools); **`fields:` is required** (derived and computed fields are not tool-sourced); and **only tools returning structured numeric JSON contribute a corpus** — Cambium's built-in tools return prose and contribute none, so `meta.skipped` plus the new `meta.groundable_tools` / `meta.non_groundable_tools` say which tools can actually ground. A run whose **every** tool dispatch failed fails rather than skipping — total tool failure is when the model has no data and invents the most. Custom tools from `cambium new tool` with numeric `outputSchema` properties are first-class: post-RED-221 there is one dispatch path for built-in and app-supplied tools alike. Documented in [[P - grounded_in]] § Grounding against tool results.

- **`ReaskForJson` trace step (#273).** One row per no-JSON re-ask, carrying `reason: "no_json"`,
  `raw_preview`, `usage`, and `turn` (agentic) or `attempt`. The run's last `ReaskForJson` row
  doubles as the honest-fail marker (`ok: false`) — that run ends `validation` with zero `Repair`
  rows. Its `outcome` is read off the rows actually present: `reask_failed`,
  `reask_spent_agentic`, or `reask_not_issued_agentic` when a ceiling hit skipped it, so the row
  can never claim a re-ask nothing backs.
- **`ValidateAfterReask` trace step (#273).** AJV re-validation of a candidate produced by the
  re-ask rather than by a repair. Same shape as `ValidateAfterRepair`; only the provenance
  differs. It exists because the no-data path never calls `handleRepair`, so a row named "after
  repair" would name a step that is provably absent.

Both are additive on trace vocabulary (COMPATIBILITY.md surface 4) and are why this release is a
MINOR rather than a patch. A consumer that switches on step type sees two names it did not see
before; one that reads rows it recognizes and ignores the rest is unaffected.

### Changed

- CLI and runner bump to 0.14.0 in lockstep; the CLI's exact pin on
  `@redwood-labs/cambium-runner` moves with it. `cambium-client` (Python) is unchanged.

### Fixed

- **A gen that returns no JSON is re-asked, not fabricated around (#273).** When `Generate`
  answered in prose there was no candidate for structural repair to reshape, and repair — seeing
  only a schema and a task — invented values. The agentic loop now re-asks inside the
  conversation, so the tool transcripts stay model-visible, and merges the directive with the
  force-final ask rather than stacking a second user turn. The validate/repair loop re-asks the
  gen's own model once on "No data to validate", with the same system prompt and cacheable
  prefix and the directive on the uncached tail, so the cache region stays byte-identical.
  Consensus passes and `enrich` sub-gens follow the same rule: honest failure over invention.
  `mode :decision` gens keep the pre-#273 deterministic tail (DEC-009b / DEC-011 pins).
- **The agentic re-ask now reaches the run it was written for (#273).** `forceFinal` fires at
  `totalToolCalls >= maxToolCalls`, so a run spending its budget one tool call per turn reaches
  the forced-final turn on the loop's *last* iteration — exactly where the `turn < maxToolCalls`
  guard is false. The model did all the tool work, wrote it up in prose, and the run died with a
  trace claiming a re-ask that never happened. Iterations are now bounded by a mutable
  `turnLimit` that the re-ask raises by one, once; it buys no extra tool calls, since
  `forceFinal` is already true on the turn it buys.
- **`stop_on_no_improvement` no longer files a no-data run as a repair (#273).** Two prose
  answers carry identical error counts, so the improvement check won the race and filed the run
  as `RepairStopped(no_improvement)` — naming a repair that never ran and contradicting the
  loop's own documented terminal row. The no-data class is decided first, on its own terms;
  everything else falls through unchanged.
- **The field-values verifier accepts scale-stated numbers (#274).** `$13,769 million` failed
  against a filing printing `Revenue $13,769` under "(in millions, except per share amounts)" —
  the number was right and the model was being more explicit than its source. When the whole
  value is `<currency?><number><scale>` (thousand/K, million/M/mm, billion/B/bn, trillion/T) and
  both exact attempts miss, the matcher retries on the bare number. Narrow by construction:
  ranges and alphanumerics are untouched, the bare number needs three or more digits, and the
  retry runs last, so nothing that passed before changes behavior or its reported `matched_via`.
  Deliberately not gated on the document declaring a matching scale — one filing commonly carries
  several, and a document-wide check would pass a thousands value under a millions header while
  looking like it had verified magnitude. This checks presence, not magnitude.
- **`effort` now reaches the model (#299).** A gen could declare `effort "high"`, watch it
  compile into the IR, and still run at the model's default effort. Every step handler
  passed the value correctly; the runner-level dispatcher between them accepted it and
  dropped it, on both the single-shot and agentic paths. It type-checked because the call
  sites are typed against `GenerateTextFn` — which does declare `effort` — and a narrower
  closure is structurally assignable to a wider signature, so nothing flagged the missing
  field. Coverage existed on the compile side (golden IR) and on the provider side
  (request-body builder) and nowhere across the seam that was broken. `effort` has never
  worked end to end: 0.9.0 shipped it crashing the compiler, 0.10.0 fixed the crash and
  left it silently inert through 0.13.0.
  `constrain :compound` review now inherits the gen's `effort` too, but only when it runs
  on the gen's own model — a separately declared review model keeps provider defaults,
  the rule the `repair` slot already followed (RED-176).
  No IR, trace, or request-body change for any gen that does not declare `effort`.

### Upgrade from 0.13.0

Nothing in the DSL, the IR, or the serve wire requires a change, and every gen compiles
byte-identically. No `error.kind` moved. Three behaviors differ for existing gens, plus one note
for anything that consumes traces.

**A gen that returns no parseable JSON now behaves differently, and it costs one extra model
call (#273).** Before, the run went to structural repair and often shipped a schema-valid result
built from nothing. Now it re-asks the gen's own model once, then fails honestly if that also
returns no JSON. If you have runs that were passing on fabricated output, they will start
failing — that is the fix, not a regression. Budget accordingly: one additional call on the
affected path, and agentic runs may take one more turn (it buys no extra tool calls).

**Gens with `grounded_in ... verify: :field_values` may now pass where they failed (#274).** A
value written as `$13,769 million` against a source printing `13,769` under a millions header is
no longer a false positive. If you were working around this by loosening the verifier or
post-editing values, remove the workaround.

**Every gen that declares `effort` will change behavior (#299).** `effort` has never reached the
provider, so those gens have been running at the model's default, which is `high`. A gen
declaring `effort :high` is unaffected. One declaring `:low` or `:medium` gets cheaper and
faster. One declaring `:xhigh` or `:max` gets slower and more expensive — and better — because
it will finally run at what it asked for. Expect a one-time prompt-cache miss on the first run of
each affected gen: changing effort invalidates the messages cache, so a grounded gen re-bills its
document at cache-write cost once.

**Trace consumers see two new step types (#273).** `ReaskForJson` and `ValidateAfterReask`.
Additive — nothing was renamed or removed — but a consumer that exhaustively switches on step
type needs the two new names. One that ignores unrecognized rows needs nothing.

## [0.13.0] — 2026-09-18 — The Verdict

A palette gen declared two correctors, `hex_normalize` and then `contrast_floor`. A
low-contrast candidate passed the first, failed the second, and went to repair. The
repair came back schema-valid, with placeholder strings where the colours should have
been, and the run ended `ok: true`. The only corrector that checked the repaired output
was the one that had asked for the repair, and it skips colours it can't parse, because
parsing is `hex_normalize`'s job. `hex_normalize` had approved the palette before the
repair and was never asked again, so its verdict stood on bytes that no longer existed.
A `--mock` run made it visible. A live model can do the same thing.

Every corrector's verdict is now taken on the bytes that ship. After a repair, each
earlier corrector re-verifies before the triggering one re-runs (#214), and the whole
declaration-order pass repeats while any corrector is still changing the output, up to
three passes (#266). If they can't converge, a `CorrectSweepExhausted` row in the trace
says so. Before, the same run passed with nothing in the trace to show it. Gens with one
corrector don't change at all.

The other verdict is the one a gen is asked to return. Many LLM calls are forced
choices: route this ticket, is this a duplicate, which of these three. Until now each
one went to a frontier model that was told the options and trusted to pick one of them.
`mode :decision` sends them to a decision model instead, through the new built-in
`typesafe` provider (Jev). The `returns do … end` block *is* the question set, the
answer is one of the declared options by construction, and the provider's own
confidence and probabilities come back beside it in `_decision`.

`cambium promote` is for a run worth keeping. One command turns the run's input into a
fixture, mints a `--mock` snapshot for it, and wires the golden test, with no hand edits.
That was the last manual step in the run → trace → fixture → golden → corrector loop.

The rest of the release closes declarations that were accepted and then ignored. `mode
:agenic` used to compile into a gen that quietly ran in the default mode. `mode` is now
a closed enum, and a typo is a compile error. A `returns` field named `__proto__`
vanished from the generated TypeScript types. The output template told the model "no
extra keys" even when the schema allowed them. Two HIGH dependency advisories
(`smol-toml`, `fast-uri`) are patched as well.

### Breaking Changes

- **`mode` is now a closed enum — an unrecognised mode is a compile error (#275).** `mode(m)` stored `m.to_s` unchecked, so `mode :Decision`, `mode :agenic`, or any other typo compiled silently into a gen that ran in the default non-agentic mode — the declaration was accepted and then ignored. It is now validated against `agentic` / `retro` / `decision` and raises `CompileError` naming the valid set. This is a **narrowing of an accepted value set**, which `COMPATIBILITY.md` § 1 classifies as a MAJOR break for the Ruby DSL surface; it lands pre-1.0 deliberately, so it does not have to happen after. A gen that declares one of the three real modes is unaffected. If a workspace has a gen that compiles today and fails after this upgrade, the mode string was never doing anything — the error is telling you what the silent default had already been doing.

### Added

- **`mode :decision` — forced-choice/yes-no gens route through a lightweight decision model instead of a frontier LLM (#275).** Declare `mode :decision` alongside `model "typesafe:jev-latest"` and a `returns do … end` block whose fields are `String` + `enum:` (a choice) or `Boolean` (a yes/no); the framework derives one Jev-shaped question per field (the field's `description:` becomes the question, in declaration order), and a run produces the chosen option(s) plus a `_decision` envelope carrying per-answer confidence and probabilities — both in the output (readable from a pipeline via `bind(:step)._decision.<field>.confidence`, a value lookup, not orchestration-layer inference) and in the trace's `Generate` step (`meta.mode`, `meta.decision`). `enum:` widens to accept a Hash (`{ key => description }`) for per-option criteria — decision mode only; elsewhere it's a compile error. `typesafe` ships as a new built-in provider (Jev by TypeSafe AI, raw `fetch`, no SDK): `CAMBIUM_TYPESAFE_API_KEY` (or bare `TYPESAFE_API_KEY`), optional `CAMBIUM_TYPESAFE_BASEURL`. A validation failure in decision mode is terminal, not a repair opportunity — by construction the answer is drawn from the declared set, so an AJV failure on an answer field is a provider bug, not something a text model should be asked to patch (the #273 precedent: a deterministic `Repair { ok: false, meta.deterministic: true }` step, `handleRepair` never invoked). The `_decision` envelope is a different story: it's the provider's own numbers (confidence, probabilities), validated for shape and finiteness but not for range, completeness, or sum-to-one — a choice field's `probabilities` map keeps its declared option keys as documentation but isn't a closed contract, so a vendor-side additive change isn't a terminal outage for the whole mode. **One-way doors**: the `decision` IR field and the compiler-injected `_decision` schema property are promised IR shape; the optional `decide()` method on `CambiumProvider` is a promised runner-library extension point. Confidence is exposed, not acted on — no auto-fallback-to-a-bigger-model, no `branch_on` confidence routing; `extract` + `on` is today's mechanism for turning a low score into a deterministic action. Every pre-existing gen and pipeline compiles byte-identically (the `decision` IR key and `mode: "decision"` value are additive, omitted when unused). Docs: [`P - mode`](docs/GenDSL%20Docs/P%20-%20mode.md) § `mode :decision` semantics, [`N - Model Identifiers`](docs/GenDSL%20Docs/N%20-%20Model%20Identifiers.md) § Supported providers / Custom providers, [`P - returns`](docs/GenDSL%20Docs/P%20-%20returns.md) § Hash `enum:`, [`C - IR (Intermediate Representation)`](docs/GenDSL%20Docs/C%20-%20IR%20%28Intermediate%20Representation%29.md), [`C - Trace (observability)`](docs/GenDSL%20Docs/C%20-%20Trace%20%28observability%29.md).

- **`cambium promote <run-id|path>` — turn a prior run into a fixture + golden test in one move (#199).** Closes the last manual rung of the accretion loop (run → trace → fixture → golden → corrector): `cambium promote <run-id>` writes the run's input document into `<app>/examples/fixtures/`, mints a deterministic `--mock` snapshot for it, and wires (or extends) `<app>/tests/<snake>.test.ts` to both — the resulting golden passes immediately, with no hand edits. It's a mint, never a copy: promote always spawns a fresh `cambium run ... --mock` against the just-promoted fixture and snapshots that run's stdout, rather than copying the source run's `output.json` — the only semantic under which a promoted **real** (non-mock, or failed) run yields a golden that actually passes on first execution. `--source <key>` disambiguates which `ir.context` key to promote when there's more than one eligible; `--force` overwrites an existing fixture/snapshot (never a wired test file — that's governed by its own three-case rule, and a hand-edited test is never rewritten). Both RED-286 layouts (`[workspace]`, `[package]`) work; engine mode and pipeline-run promotion are deliberate non-goals, refused with a named error. New verb module `cli/promote.mjs`; `cli/generate.mjs`'s agent scaffold test template is extracted into a shared, parameterized `goldenTestSource` so promote reuses it byte-for-byte instead of duplicating it. Docs: [`P - cambium promote`](docs/GenDSL%20Docs/P%20-%20cambium%20promote.md). **The run directory promote reads is treated as untrusted input**: every consumed `ir.json` field (`entry.class`, `entry.method`, `entry.source`) is validated fail-closed before use — an identifier guard on the first two, and a realpath + workspace-containment check on the third (which would otherwise reach a child-process spawn that compiles it as Ruby) — closing an RCE and a path-traversal write found in security review before ship.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.13.0`, and the
  CLI's runner dependency pin moves `0.12.0` → `0.13.0` in lockstep. `package-lock.json` was
  regenerated; no dependency resolution changed.

- **`cambium-client` (Python) stays at `0.2.0`.** It is independently versioned and nothing under
  `packages/cambium-client-python/` changed in this window. No `error.kind` was added or removed in
  0.13, so an existing client keeps working without regeneration.

### Fixed

- **`contracts.generated.ts` silently dropped a field named `__proto__` (#276).** `cli/contracts-emitter.mjs` quoted a property key only when it wasn't a bare identifier — and `__proto__` *is* a bare identifier, so a `returns do … end` block declaring `field :__proto__, …` emitted `__proto__: Type.Number()` unquoted into the generated TypeBox. In a JS object literal an unquoted `__proto__:` key sets the literal's prototype instead of defining a property, so the generated type silently lacked the field the schema declared — a schema/type divergence with no error anywhere. Pre-existing RED-419 behaviour, reproducible on `main`; surfaced by the #275 audit because decision-mode option keys become property names under `_decision.<field>.probabilities`, and option keys are far more likely to be data-derived than field names are. `tsKey` now quotes `__proto__`, `constructor` and `prototype` unconditionally. Runtime validation was never affected (it resolves the inline IR schema, not this file); the divergence was in the typed consumer imports the file exists to provide.

- **Scaffolded tests baked the scaffolding machine's absolute paths into committed files (#282).** `cambium new agent`, `cambium new pipeline` and `cambium promote` emitted `const GEN = "/Users/<author>/dev/…"` — a committed test that passes only on the machine that generated it, and fails every collaborator, every fresh clone and every CI checkout with `cannot load such file`. Introduced after 0.12.0 and fixed before any release shipped it: #199 extracted `cambium new agent`'s golden template into the shared `goldenTestSource` so `promote` could reuse it byte-for-byte, and switched the three path constants from repo-relative joins to absolute literals (DEC-009) to avoid `join(REPO_ROOT, '<absolute path>')` doubling the path — fixing the double-join by hardcoding the one value that cannot be hardcoded. It stayed invisible because every in-tree golden predates #199 and was already repo-relative; the first test committed from the new template (#275's `ticket_router.test.ts`) turned CI red. All three emitters now anchor on the test file's own location — `const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))`, since the file always lands at `<appPkgRoot>/tests/` — which is independent of both cwd and the RED-286 layout, unlike `join(REPO_ROOT, …)`. `promote` keeps **reading** the pre-#282 absolute shape (test files it did not write still carry it): both line regexes match either form, and only what promote *writes* moves to the anchored form. #199 DEC-012's `JSON.stringify` sink rule is preserved on every path — a quote or backtick in a promoted path still cannot close the literal early.

- **`OUTPUT_JSON_TEMPLATE` no longer contradicts the SCHEMA block on extra keys (#230).** Two sites — `buildCacheablePrefix`'s cached-prefix tail and `handleRepair`'s structural repair prompt — hardcoded "no extra keys" regardless of what the schema actually allowed, while `schemaPromptBlock`'s SCHEMA-block footer already told the model the truth via a three-state check (`closed` / `open` / `mixed`, RED-211). For a hand-authored `returns :Symbol` schema that opts into an open or partially-open shape (the `returns do…end` block always emits `additionalProperties: false`, so this never fires there), the model was told in one paragraph that extras were welcome and in the next that there must be none. Both sites now classify additionalProperties through the same `schema-describe.ts` helper (`additionalPropertiesState`, extracted from `schemaPromptBlock`'s own logic) and only vary the wording when the schema is actually open or mixed. **Cache-safety property**: for every schema that forbids extra keys at every level — today's in-tree norm, and the shape every existing gen ships — both sites emit byte-identical text to before this fix, so no warm Anthropic prompt-cache entry (C-1/#228) is invalidated by this change.

- **A repair for one corrector could regress fields an earlier corrector already approved, unflagged (#214).** Correctors run in declaration order, each with its own repair-and-rerun loop (RED-296/298); after a repair passed schema revalidation, only the SAME corrector re-ran (`CorrectAfterRepair`) — a corrector declared earlier, which had already approved the pre-repair output, was never asked again. A repair prompt says "edit ONLY the fields named in the errors," which a model (or, deterministically, `--mock`) does not always honor: `ThemePalette`'s `contrast_floor` repair could return a schema-valid palette of placeholder color strings, and the run ended `ok: true` with those placeholders shipped as colour values because `hex_normalize` (declared first) never re-checked them. Fixed: after every accepted corrector-driven repair, every corrector declared EARLIER than the one that triggered the repair re-verifies first, in declaration order (new `CorrectReverifyEarlier` trace step, verification-only), before the existing same-corrector rerun closes the pass. Regressions fold into the triggering corrector's own `max_attempts` budget — no corrector's own repair loop is ever re-entered — and an earlier corrector still unhealed at loop exit gets its own terminal `CorrectAcceptedWithErrors` row (`regressed_during`). Single-corrector gens (most in-tree gens) are byte-identical: the earlier-corrector set is empty. Docs: [`C - Repair Loop`](docs/GenDSL%20Docs/C%20-%20Repair%20Loop.md) § Corrector-feedback repair, [`C - Trace (observability)`](docs/GenDSL%20Docs/C%20-%20Trace%20%28observability%29.md).
- **Corrector approvals were sequential within a pass (#266).** #214 re-checked earlier correctors only inside the triggering corrector's repair chain, so two verdicts were still taken on bytes that no longer existed: the regressed corrector's own re-check (it runs *before* the re-verify pass it closes), and — with three or more correctors — every peer between it and the trigger. A corrector could therefore approve field X, watch a later corrector flip X, and still hand the run an `ok: true` chain that never judged the shipped bytes. The whole declaration-order pass now replays while any corrector mutated the output — cap 3, `maxSweeps = 1` for single-corrector gens so their traces and compiled IR stay byte-identical — and ends in `CorrectSweepExhausted` (`ok: false`, `meta.sweeps: 3`) when they cannot converge: accept-and-flag, never hang, never silent. Termination stays a fixed bound (passes × each corrector's own `max_attempts`, clamp untouched), the #214 ordering contract is replayed rather than rewritten (earlier correctors re-verify first, the regressed one still runs last), and "refuse on unhealed errors" remains the caller's job — what changed is that the caller can now see it. Closes the corrector half of AUD-214-001 and the deterministic-mutation half PLAN-214 DEC-007-ii deferred; the "not re-run by design" wording in `C - Repair Loop.md` becomes "not re-run *within* a pass, and the pass itself repeats". Strictly additive: no new DSL keyword, no IR change, no re-minted golden. Re-pins #214's characterization test from "ship the regression unflagged" to "flag it". ([#266](https://source.deerlarch.net/sbkeider/cambium/issues/266))

- **VS Code LSP schema-name discovery was a sixth un-migrated `export const` regex — the editor could no longer see what the compiler could (#255).** #210/#212 unified five regex definitions of "is this schema exported?" into one canonical `cli/schema-export.mjs` (+ Ruby mirror), but missed the LSP's own two scan sites (`schemas.ts` in engine mode, `contracts.ts` in app mode) — a schema exported via `export { X }` / `export function X` / any alias form compiled and linted fine but was invisible to hover/completions, the exact CLI-vs-editor inconsistency #210 fixed everywhere else. Both sites now go through the canonical module's `listExports`, resolved **from the workspace being served** rather than bundled or copied: `<workspaceRoot>/cli/schema-export.mjs` for the in-tree monorepo, else `require.resolve('@redwood-labs/cambium/cli/schema-export.mjs')` anchored at the workspace root for an external app's own installed dependency — so an old workspace gets its own version's semantics, never whatever the extension shipped with. New helper `vscode/cambium-syntax/src/schema-names.js` (plain CJS, no `vscode-languageserver` import, unit-tested from `packages/cambium/tests/lsp_schema_names.test.ts`); an unresolvable workspace (non-Cambium folder, a pre-#255 install) degrades to no schema-name enrichment plus one quiet log line — never a thrown error, and the deleted regex never comes back as a fallback. No new dependency, no build step, no third independently-maintained pattern copy under `vscode/`.

- **The test suite failed depending on where it ran, not on the code under test (#263, #267, #288).** `golden/acceptance.test.ts` collects `app/gens/` at load time, while `promote_e2e.test.ts` scaffolds throwaway gens into that same real directory and deletes them afterwards, so the golden corpus could collect a gen that was already gone by compile time. Any basename carrying `_e2e_probe` is now excluded from collection outright, which closes the race structurally instead of narrowing its timing window (#263). `firecracker-allowlist.test.ts` assumed `process.cwd()` sits outside every forbidden guest prefix, which fails in a worktree under `/tmp`; it now asks `validateAllowlistPath` which of cwd, home and tmpdir is safe (#267). Five `promote` / LSP assertions compared real paths against an unresolved `mkdtemp()` path and failed on every Mac, where `tmpdir()` sits under `/var` → `/private/var`; and the `better-sqlite3` availability test treated a successful import as proof of availability, but the native binding loads lazily on construct, so a binding built for another Node ABI failed it while the probe itself was correctly reporting `false` (#288). Test-only: no product code changed. Linux CI saw none of the last three.

### Security

- **`fast-uri` pinned to 3.1.7 via `overrides` — four HIGH advisories (GHSA-jqff-g426-hqxp, GHSA-f65p-4m7j-42xc, GHSA-fph4-wmhf-6fwf, GHSA-5jgf-p345-68v8).** Host confusion via percent-encoded scheme normalization and via skipped IDN canonicalization, plus SSRF via malformed IPv6 normalization and via repeated hostname percent-decoding; all four fixed in 3.1.6. `fast-uri` is transitive (`@redwood-labs/cambium-runner` → `ajv@8.18.0` → `fast-uri`), so remediation is an exact `overrides` entry rather than a direct bump. **Cambium's own egress guard never used it** — `network-guard.ts` parses with node's `new URL()`, so the SSRF advisories do not touch `guardedFetch` / `checkAndResolve`; the reachable surface is ajv's own `$ref` / `$id` URI resolution over workspace-authored schemas. 3.1.7 specifically: it is the newest version that is simultaneously ≥ 3.1.6 (all four fixed), at least 7 days old (16 at the time of the pin, so no `CAMBIUM_DEP_AGE_ALLOWLIST` entry), and inside ajv's declared `^3.0.1` range. `npm audit fix` would have selected 3.1.8 (3 days old) or the 4.x line (outside ajv's range) — which is why the override is written by hand and pinned exact. Note for the next person: after adding the override, `npm install` alone does **not** re-resolve an already-installed transitive dep — `npm update fast-uri` is what rewrites the lockfile entry.

- **`smol-toml` 1.6.1 → 1.7.2 — CVE-2026-85730 / GHSA-7w5x-hrqm-74c2 (HIGH, DoS).** `parse()` could be driven into an infinite loop by a value inside an array or inline table followed by a comment with no trailing newline (`a=[1 #`): the parser failed to break out of its end-of-structure search and reset the cursor to the start of the string, pinning a CPU indefinitely. Cambium parses TOML in four places, all of them a workspace's own `Genfile.toml` — `genfile.ts`, `serve/gen-catalog.ts`, `cli/workspace-shape.mjs`, `cli/lint.mjs` — so the practical exposure is limited to pointing `cambium serve --workspace` / `cambium mcp --workspace` at a workspace someone else controls, not to arbitrary untrusted TOML. Fixed regardless: it's a direct, exact-pinned dependency, so remediation is a version change in `package.json` (root + runner) with no `overrides` entry needed. 1.7.2 rather than the advisory's minimum 1.7.1 — latest patch in the same minor line, 38 days old at the time of the bump, comfortably clear of the 7-day `minimum-release-age` gate (`npm run audit:ages`: 181/181 pass). The advisory's own proof-of-concept now throws `TomlError: cannot find end of structure` in ~1 ms.

### Upgrade from 0.12.0

Nothing in the IR or the serve wire requires a change, and every gen that declares a real mode
compiles byte-identically. `mode :decision`, the `typesafe` provider, the provider `decide()` hook
and `cambium promote` are all additive: nothing changes unless you use them. No `error.kind` moved.
Three behaviors differ, plus one step for apps that depend on the runner.

**A `mode` other than `agentic`, `retro` or `decision` is now a compile error (#275).** It was
never doing anything: the gen ran in the default non-agentic mode. If the gen works as it is,
delete the line. If you meant `:agentic` and fix the spelling instead, you are turning agentic mode
on for the first time. Test it as a new behavior, not an old one restored.

**Gens with two or more correctors can spend more on repair, and their traces carry new rows (#214,
#266).** Earlier correctors now re-verify after every repair, and the pass repeats while the output
keeps changing, up to three passes. A regression that used to ship silently now counts against the
triggering corrector's `max_attempts` and can buy another repair, so a run that repaired once may
repair again. The ceiling is three passes times each corrector's own `max_attempts`, whose [1, 3]
clamp is unchanged. `trace.final.ok` does not change: the new signals are trace rows
(`CorrectReverifyEarlier`, `CorrectAcceptedWithErrors` with `meta.regressed_during`, and
`CorrectSweepExhausted` at `ok: false`). If you gate on unhealed corrector errors with
`select(.ok == false)` over the steps, that gate now catches cross-corrector regressions too.
Single-corrector gens are byte-identical.

**A hand-authored `returns :Symbol` schema that allows extra keys gets a different prompt (#230).**
The output template and the structural repair prompt now say extra keys are allowed instead of
contradicting the schema. The prompt text changes, so a warm Anthropic prompt-cache entry for that
gen misses once. Closed schemas, which include every `returns do … end` block, are byte-identical.

**If your app depends on `@redwood-labs/cambium-runner`, check its lockfile for `fast-uri`.** The
3.1.7 pin is an `overrides` entry, and npm applies overrides only in the root project, so it does
not reach your app. A lockfile that already resolved `fast-uri` below 3.1.6 keeps it; run
`npm update fast-uri`, or add the same exact override to your own `package.json`.

## [0.12.0] — 2026-09-09 — The Catalog

To find out what a Cambium workspace could do, you read its source. There was no
other way. A gen's purpose lived in a `.cmb.rb` file and nowhere else — not in the
IR, not on the wire, not anywhere a program could ask.

This release gives that answer a place to live and three ways to read it.
`describe` is a one-line class-level declaration that compiles to a top-level IR
field. `GET /v1/gens` serves the catalog built from it — description, methods,
per-method output schema, budget ceilings, model and fallbacks, egress posture,
exec disclosure, and a worked `/v1/run` body — assembled at boot from the same
cached IRs `/v1/run` dispatches against, so it cannot drift from what actually
runs. And `cambium mcp` adapts that catalog into typed MCP tools over stdio, one
per gen×method, so an MCP client gets a Cambium workspace's whole surface without
knowing Cambium exists.

The adapter is deliberately thin. It boots `runServe`'s own HTTP core on a private
socket and relays, so dispatch, error mapping, and boot are reused byte-for-byte
rather than reimplemented — which is why a failed `tools/call` carries the
`/v1/run` error envelope verbatim instead of a second classification that could
drift from the first.

The other half of the release is gates that turned out not to be watching. CI had
never run the unit suite, so every "tests pass" claim rested on the author having
run them locally. CI review computed a tip-to-tip diff instead of a merge-base one
and reviewed unrelated commits. Five independent regexes disagreed about what
"exported from `contracts.ts`" means. And `budget per_run: { max_calls: }` charged
every agentic tool call twice, so the cap silently meant half what it said. Each
of those was load-bearing, and each was wrong in the direction that looks fine.

### Breaking Changes

- **`cambium_ci_review.pipeline.rb`'s `--arg` is now a JSON object, not raw diff text (#233).** The pipeline gained a second `input :surfaces` slot alongside `input :diff`, making it multi-slot — which #226 (0.11.0) enforces fail-closed: `--arg` must supply every declared slot as a JSON object. `.forgejo/workflows/ci-review.yml` builds `{"diff": "...", "surfaces": [...]}` via `scripts/ci-review-input.mjs`; a caller still passing a raw diff string (or file path) to `--arg` now gets #226's "must be a JSON object" error instead of a review. Scoped to this one shipped example pipeline — no change to the multi-slot mechanism itself, which #226 already covers.

### Added

- **`cambium mcp` — gen catalog as typed MCP tools over stdio (#198).** `cambium mcp --workspace <path>` speaks MCP over stdio: an MCP client can `initialize`, get one typed tool per gen×method from `tools/list` (`<GenName>__<method>`, input schema derived per catalog entry, output schema from `returns`), and `tools/call` end-to-end. It's a pure adapter — boots `runServe`'s HTTP core in-process on a private socket (a fresh `mkdtemp` unix socket on POSIX, a named pipe on win32) and relays `GET /v1/gens` + `POST /v1/run` traffic into MCP's shape, so dispatch and boot are reused byte-for-byte rather than reimplemented. Dispatch failures come back as tool results (`isError: true`) carrying the `/v1/run` error envelope verbatim in both `content` and `structuredContent`; protocol-level failures (unknown tool, malformed params, JSON-RPC batching) stay JSON-RPC errors. No new `error.kind` values, no changes to any existing `/v1` route. Zero new dependencies — framing is hand-rolled newline-delimited JSON-RPC 2.0 on `node:http`/`process.stdin`/`stdout`. `--precompiled`/`--ir-dir`/`--mock` mirror `cambium serve`'s own flags. Protocol core: `packages/cambium-runner/src/mcp/mcp-stdio.ts` (`runMcpStdio` — plus its `McpStdioOptions`/`McpStdioHandle` types — exported alongside `runServe`, for engine-mode hosts that want to embed the MCP adapter directly rather than shell out to `cambium mcp`); CLI glue: `cli/mcp.mjs`. Docs: [`C - MCP Mode`](docs/GenDSL%20Docs/C%20-%20MCP%20Mode.md). **Hardened in an audit-response follow-up (same #198):** `tools/call` arguments are now validated structurally against the tool's own advertised `inputSchema` *before* dispatch — a missing or mistyped `input` is rejected with `-32602`, never silently dispatched against an empty document; a single stdin line is capped at 16 MiB, with discard-until-newline resync on overflow (bounded memory, no process kill); a boot failure now cleans up its private socket tmpdir; and `process.stdout.write` itself (not just `console.log`) is rebound to stderr for the process's lifetime, so an in-process plugin can't corrupt the protocol stream either.

- **First vendored third-party source: Omarchy's `MenuModel.js` (#201).** `packages/cambium/app/correctors/vendor/omarchy/menu_model.cjs` — a byte-for-byte copy (pinned commit, header names upstream repo/branch/commit/path) of Omarchy's real menu-entry parser, loaded via `createRequire` so the new `MenuEntry` gen's corrector validates proposals against the actual consumer instead of reimplementing its inference rules. `app/correctors/vendor/<upstream>/` is now a documented convention (`P - corrects (correctors).md`) for non-corrector support code; it's inert to corrector discovery, which only scans `*.corrector.ts` non-recursively. Not a dependency-policy change — CLAUDE.md's dependency-policy cluster (npm/Ruby) doesn't cover vendored source yet; noted here for discoverability, not as new policy.

- **`compileRb` option on `RunGenOptions` / `RunGenFromIrOptions`.** An explicit path to
  `ruby/cambium/compile.rb` for hosts that know where theirs lives. Purely additive —
  omitting it selects the same default chain described below, so existing callers are
  unaffected. Part of #219.

- **`scripts/new-worktree.mjs` — worktree isolation helper (#243).** The obvious
  shortcut for a parallel `git worktree` — symlink `node_modules` in from the main
  checkout to skip the install — is unsafe here: npm workspaces self-link
  `@redwood-labs/cambium-runner` into `node_modules` as a *relative* symlink, which
  resolves back into the checkout it was borrowed from rather than the worktree,
  silently testing the wrong code. This script creates the worktree off `main`, runs a
  real `npm ci` inside it, and asserts the workspace symlink resolves inside the new
  worktree before declaring success. See `CONTRIBUTING.md` § Working in a second
  worktree.

- **Deterministic `touched_surfaces` floor for CI Review (#233).** `CambiumDiffAnalyzer`'s own classification could (and did, on #231's 1,666-line diff) drop a surface the diff plainly touches — a docs-only PR reviewed as though it carried no docs, despite two rounds of prompt hardening. `packages/cambium/src/contracts.ts` now exports `classifyTouchedSurfaces`, an executable form of the path→label associations already documented as comments on `CAMBIUM_SURFACE`; `.forgejo/workflows/ci-review.yml` computes it from the PR's changed-file list (`scripts/ci-review-input.mjs`) and passes it to `cambium_ci_review.pipeline.rb` as a second declared input, threaded to Stage 2 alongside Stage 1's analysis. `CambiumPrReviewer`'s system prompt now treats the union of the two lists as authoritative for *presence* — a deterministic label can be added to by the model (`trace`, and anything else a bare path can't reveal) but never subtracted. `tests_only` is a whole-set predicate ("every changed file is a test"), not a per-file label (OQ-001); it's computed as a separate pass over the full changed-file list rather than folded into the per-path table.

- **CI now runs the unit suite on every PR (#244).** Neither `.forgejo/workflows/golden-ir.yml` (50 IR-compiler fixtures) nor `ci-review.yml` (build + dep audit + LLM review) executed `npm test` — the ~2200-test vitest suite had never run in CI; every "gates green" claim rested on the author having run it locally. A new `Unit Test Suite` workflow (`.forgejo/workflows/unit-tests.yml`, mirrored to `.github/workflows/unit-tests.yml` for external GitHub-only PRs, same rationale as the golden-ir GitHub mirror) runs `npm test` on push-to-main and every PR. No native deps are installed, so the ~20 `better-sqlite3`/`sqlite-vec`-gated memory tests (#245) are expected to skip; vitest's default reporter prints per-file and aggregate skip counts unsuppressed, which is what makes "skipped as designed" distinguishable from "silently vanished." Split into its own workflow file rather than added as a job to `golden-ir.yml` or `ci-review.yml`: each existing file already has a distinct trigger shape and a single stated concern, and a job pays its own checkout/setup cost regardless of which file hosts it.

- **`GET /v1/gens` — self-describing catalog route on `cambium serve` (#197).** Additive route returning, per booted gen/pipeline: `name`, `kind`, `description` (the `describe` IR field, #196), `methods[]`, a Draft-07 JSON Schema per method (`returns` — inline, or resolved from `[types].contracts` for `returns :Symbol` gens, reusing serve boot's existing precompiled-mode contracts-resolution path rather than a second one), budget ceilings (`ir.policies.budget`, verbatim, `_packs` stripped whether inline or pack-sourced), model id + fallbacks (`null` for pipelines — no single top-level model), an egress posture summary (`none` / `allowlist` from `ir.policies.security.network`, keyed on effective permissiveness — an empty allowlist reports `none`, not `allowlist`), an `exec` disclosure field (`security exec:`, verbatim per-runtime — `runtime`/`unsafe_native`/`network`, `null` when undeclared; not kind-gated, pipelines can carry it too), and one example `/v1/run` invocation body. Built once at boot from the same cached IRs `/v1/run` dispatches against — zero inference, no new Ruby spawn. Healthz-style: **never** gated by `--max-inflight`. Adds no `error.kind` values (see `COMPATIBILITY.md` § Serve `/v1` wire format) and changes no existing route's response. Docs: [`C - Serve Mode`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md) § Catalog.

- **`describe` primitive — machine-readable gen description (#196).** `describe "Extracts a 26-key semantic palette from wallpaper swatches"` is a new class-level, optional DSL declaration; the compiler emits it as a top-level IR `description` field (distinct from the per-field `description:` kwarg nested under `returnSchema/properties/*`) for a self-description surface (`/v1/gens`, MCP `tools/list`, a shim `--catalog`) to read instead of the gen's source. Metadata only — never reaches prompt assembly. Additive: absent declaration → the IR key is omitted entirely, so every existing gen compiles byte-identically. `cambium new agent` / `cambium new engine` scaffolds now include a `describe` line. Covered by `packages/cambium/tests/compile_describe.test.ts`, which pins both halves of the contract: the declared text reaching the top-level IR field, and the key being **absent** (not `null`) when undeclared — the property the byte-identical guarantee rests on.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.12.0`, and the
  CLI's runner dependency pin moves `0.11.0` → `0.12.0` in lockstep. `package-lock.json` was
  regenerated; no dependency resolution changed.

- **`cambium-client` (Python) stays at `0.2.0`.** It is independently versioned and nothing under
  `packages/cambium-client-python/` changed in this window. No `error.kind` was added or removed in
  0.12 — `/v1/gens` is a new route, not a new error — so an existing client keeps working without
  regeneration.

### Fixed

- **The CI-review surface test no longer fails the Ruby 3.x container gate (#233 follow-up).** One
  pin in `ci_review_surface_classification.test.ts` shells out to `git ls-files -z` to assert that
  the repo's real em-dash-named docs paths classify as `docs` without git's C-quoting in the way.
  The Ruby 3.x gate (`scripts/test-on-ruby.mjs`) runs the suite against a `git archive HEAD` export
  — tracked files, **no `.git`** — so `git` exits 128 there and the test failed on an environment
  that cannot host the behavior it pins. It now skips on a `git rev-parse --is-inside-work-tree`
  probe, the same shape as the `rangeReachable()` guard the file already used for its
  history-dependent block; that guard covered the shallow-clone case but was never extended to the
  one test that needs only a repo, not history. Caught by the release gate for 0.12.0 — the suite is
  green on a developer checkout and in CI, where `.git` is always present.

- **Agentic tool calls were billed twice against `per_run` (#254, contrib by kennethsqe).** Every
  agentic tool call was charged at two sites: `handleToolCall` charged it at dispatch, and
  `trackBudgetFromTraceStep` charged it *again* walking `AgenticTurn.meta.tool_calls`. A
  `budget per_run: { max_calls: N }` therefore refused at roughly `N/2` real calls — the cap
  silently meant half what it said, and the tighter the budget the sooner a healthy run died. The
  trace-step site no longer charges agentic calls (it still counts token usage); the loop is the
  single charging site. Paired with the inverse bug in the same PR: a call that *dispatched and
  threw* was charged nothing, so a deterministically-failing tool could be retried for free until
  `maxToolCalls` ran out. The loop's catch now charges it. A call refused by the gate is still
  charged nothing — `checkBeforeCall` rejected it, so it never ran. The full contract is now
  written on `Budget.addToolCall`: succeeded `1x`, dispatched-and-threw `1x`, memoized duplicate
  `1x`, refused-by-gate `0x`. Closes #254.

- **`cambium mcp` refuses an over-length private socket path instead of misbinding.** The private
  socket is built under `TMPDIR`, and a unix socket path has to fit `sockaddr_un.sun_path` — 104
  bytes on macOS and the BSDs, 108 on Linux. A long `TMPDIR` pushed it over, and what happened next
  depended on the Node version: `>=23` failed the `listen` with a bare `EINVAL` naming no cause,
  while `<23` silently **truncated** the path. Truncation is the dangerous half. At best `listen`
  succeeds at an address that is not the one handed to the HTTP client, and every `tools/call` then
  fails to reach a server that is demonstrably running. At worst the cut falls *past* the
  freshly-created `0700` `mkdtemp` directory, and the socket lands directly under a shared ancestor
  — `TMPDIR` itself — where it is connectable by any co-resident local user, because a unix
  socket's access control is nothing but the filesystem permissions on its path. That turns a
  private, same-user-only transport into a local one, silently. `makePrivateBind` now measures the
  path before binding and refuses with the byte count, the platform's limit, and the fact that
  `TMPDIR` is the knob — fail-closed on every Node version and platform, never dependent on kernel
  truncation behavior, and it removes the version probe the test for this had to carry.

- **Single-sourced "is this schema exported?" across the JS/Ruby boundary, and two remaining scaffolder fail-opens closed (#210, #212).** Five independent regex definitions of "exported" — the scaffolder, two `cambium lint` sites, and the Ruby compiler's `returns`/`input schema:` validation — disagreed with each other, so `cambium new schema` could correctly skip an already-exported name (e.g. `const X = …; export { X }`) and the very next `cambium compile` would then die with `Unknown schema 'X'` and an empty "Available schemas" list, misdirecting the user toward a typo that didn't exist (#210 / AUD-206-01). Separately, the scaffolder's own detection still missed `export function`/`class`/`enum`/`let`/`var`/`namespace <Name>` (appending a colliding declaration that broke the next `tsc`) and couldn't see a barrel `export * from './domain'` at all (silently shadowing the re-exported name with no build error) (#212 / AUD-206-02/03). Both are now one definition, expressed twice: `cli/schema-export.mjs` (canonical) and `ruby/cambium/schema_export.rb` (mirror), answering a tri-state `classify(content, name) → 'exported' | 'absent' | 'unknowable'` — `unknowable` covers a file whose export set a regex genuinely cannot resolve (`export *`), and each of the five call sites maps it to its own non-destructive direction: the scaffolder skips rather than risks corrupting or shadowing a file, the compiler and lint accept and defer to the runtime's own-property lookup rather than raise a dead end. A checked-in corpus (`packages/cambium/tests/fixtures/schema-export-corpus.json`) plus a parity test (`schema_export_parity.test.ts`) run both implementations over the same fixtures and fail CI on any divergence between them.

- **`enrich` gens no longer require the Cambium monorepo as the working directory (#219).**
  Two independent lookups inside the Enrich step assumed it. The sub-agent compile spawned
  `ruby ruby/cambium/compile.rb …` **relative to `process.cwd()`**, and the sub-agent's own
  `.cmb.rb` was searched for at a **relative, hardcoded** `packages/cambium/app/gens/…`.
  Either one is fatal outside the monorepo, so a gen declaring `enrich` failed from an
  external `[package]` workspace, from an engine-mode host, and under `cambium serve`
  (whose cwd is the workspace) — the first with `No such file or directory —
  ruby/cambium/compile.rb`, the second with `Agent file not found`. The RED-380 note in
  `N - App Mode vs Engine Mode` claiming no spawn site depended on cwd had missed both.

  The compile path now resolves through the same precedence chain the two existing
  resolvers use — explicit option → `CAMBIUM_COMPILE_RB` → `createRequire` sibling lookup
  → in-tree fallback — with no `process.cwd()` at any link. The agent-file lookup now
  anchors on the `appPkgRoot` `runGen` already resolves from `ir.entry.source`, the same
  root tool, action, provider and log-sink discovery use, so it is correct for **both**
  project shapes (RED-286): `<root>/packages/cambium/app/gens/` for a `[workspace]`
  Genfile and `<root>/app/gens/` for a flat `[package]` one.

  The spawn also moved from `execSync` with the agent path interpolated into a shell
  string to `spawnSync` with an argv array and no shell.

  Found while planning #195, which sidesteps the whole area by refusing `enrich` gens on
  the precompiled-artifact path.

- **Memory tests skip, rather than fail, when the optional native SQLite deps aren't
  installed.** `better-sqlite3` and `sqlite-vec` are `optionalDependencies` of
  `@redwood-labs/cambium-runner`; the test suite now honors that on a box without the
  native build instead of reporting 20 failures for a dependency the framework never
  required in the first place. A genuine resolvability probe gates the affected tests
  with `describe.skipIf` / `it.skipIf` — they still run (and must still pass) wherever
  the native deps are present.

- **CI Review reads the same diff a human reviews (#235).** `.forgejo/workflows/ci-review.yml` computed `git diff <base.sha>..HEAD` — a tip-to-tip diff, not a merge-base diff — so a branch forked before an unrelated `main` change got that change folded into its own review, and the review read a different diff than the one the Forgejo/GitHub PR page renders. Now `git diff <base.sha>...HEAD` (three-dot), matching what a human reviewer sees.

- **`runGen` no longer leaks a `process` `"exit"` listener per call (#250).** The memory-cleanup hook was registered with `process.once('exit', ...)` unconditionally, before the code even knew whether the gen declared memory — and it was never released. `cambium serve` calls `runGenFromIr` once per HTTP request in a long-lived process, so listeners grew without bound and Node emitted `MaxListenersExceededWarning` from the 11th request on. The hook now registers only when the gen actually declares memory, and is released (`process.off`) at every path that reaches the end of memory handling — the normal post-run `closeBackends` call and the `BudgetParseFailed` early return, which now also closes the backends synchronously there since it returns before `main()`'s `process.exit(1)` bailout would otherwise trigger the deferred flush.

- **One resolver for `ruby/cambium/compile.rb`, replacing three independently-maintained copies that had drifted (#242).** `enrich.ts`, `pipeline.ts`, and `serve.ts` each carried their own version of the same explicit → `CAMBIUM_COMPILE_RB` → `createRequire` sibling → in-tree fallback chain, and the three had drifted apart. All three now call `resolveCompileRb` from a single new module (`packages/cambium-runner/src/compile-rb.ts`); a source-scanning test (`compile-rb-divergence.test.ts`) fails if a fourth divergent copy reappears. Two observable behavior deltas: `pipeline.ts` now honors the `CAMBIUM_COMPILE_RB` env var and the explicit `compileRb` option (it previously had neither escape hatch, only the sibling + in-tree links); `serve.ts` gains the `createRequire` sibling lookup, fixing resolution under a real npm/pnpm/yarn install — previously it fell straight from the env var to a bare monorepo-relative path with no existence check, silently wrong outside the cambium repo and deferred to an opaque ruby `LoadError` at first gen compile (RED-376).

### Upgrade from 0.11.0

Nothing in the DSL, the IR, or the serve wire requires a change. `describe`, `GET /v1/gens`, and
`cambium mcp` are all additive: a gen that declares no `describe` compiles byte-identically, no
existing route's response changed, and no `error.kind` moved. Two behaviors differ.

**`budget per_run: { max_calls: N }` now actually means N (#254).** Agentic tool calls were charged
at two sites, so the cap was really enforcing about `N/2` — and the tighter the budget, the sooner a
healthy run died on it. Charging now happens once, at dispatch. If you tuned `max_calls` against the
doubled accounting, your effective allowance roughly doubles on upgrade; halve the declared number
to keep the behavior you had. Paired with the inverse fix in the same change: a tool that dispatched
and *threw* used to be charged nothing, so a deterministically failing tool could be retried for
free until `maxToolCalls` ran out. It is charged now. A call refused by the gate is still charged
nothing, because it never ran.

**`cambium_ci_review.pipeline.rb` takes a JSON object (#233).** The shipped CI-review pipeline
gained a second `input :surfaces` slot, making it multi-slot, and 0.11.0's #226 requires every
declared slot be supplied as a JSON object. A caller still passing a raw diff string or file path to
`--arg` gets #226's "must be a JSON object" error instead of a review. `.forgejo/workflows/ci-review.yml`
already builds the object via `scripts/ci-review-input.mjs`; if you forked that workflow, take the
same change. Scoped to this one shipped example — the multi-slot mechanism itself is unchanged.

**`cambium mcp` on macOS, if you hit it.** The private socket is built under `TMPDIR` and must fit
`sockaddr_un.sun_path` — 104 bytes on macOS, where `os.tmpdir()` is already ~49 chars. An
over-length path now gets a clear refusal at boot naming the byte count, the limit, and `TMPDIR`,
where it previously failed with a bare `EINVAL` or, on Node <23, silently bound at a truncated path.
Set `TMPDIR` to something shorter.

## [0.11.0] — 2026-09-07 — The Meter

An agentic run died at 39 turns. A quantized 35B model got an unsatisfying
`web_search` result, re-issued the identical query verbatim, and kept going until
the 87k-token transcript tripped the inference server's context window and the
run 400'd. The only backstop was `budget per_run: { max_calls: }` — which catches
this only when set tight enough to also reject legitimate retries on healthy runs.

That run is the shape of the release. Cambium could tell you in exhaustive detail
what a run *did* and almost nothing about what it *cost* — and the two places cost
actually accumulates, the agentic loop and the repair loop, were the two places
nothing was watching. Every agentic turn re-sent the whole transcript at full
price, because that path placed no cache breakpoints inside the messages array at
all. Repair passes ran on whatever frontier model the gen declared, doing
janitorial work at frontier rates. A model that asked the same question twice got
billed twice.

Each of those now has a lever: prompt caching on the agentic path, a `repair`
model slot that sends the janitorial passes somewhere cheap, a duplicate tool-call
guard, and `exclude_from_prefix` for the one per-call key that would otherwise
shard a cache entry per fan-out branch. Precompiled-IR distribution takes the Ruby
toolchain out of the serving path entirely.

The other half is provenance, and that half fails closed. A grounded run can no
longer pass by deleting the citations it could not verify — a repair that removes
them fails the run rather than reporting `ok: true` with nothing checked. A
pipeline no longer runs on inputs nobody supplied, whether the caller omitted
`--arg` entirely or handed over an object with slots missing. Both were silent
before. Neither is now.

### Breaking Changes

- **A grounded run can no longer pass by deleting its citations (#175).** The grounding re-verify
  (`GroundingCheckAfterRepair`, `GroundingFieldValueCheckAfterRepair`) now counts citations — or grounded
  values, under `verify: :field_values` — on the output repair was handed and on the output it returned.
  Fewer after than before means the "fix" was a deletion: the step reports `ok: false` with
  `deleted_by_repair: true`, the run's `ok` flips to `false`, and the caller gets `validation_failed`
  instead of `200`. Runs this changes: a `grounded_in` gen whose model fabricated a quote and whose repair
  then dropped the citation — `ok: true` / `totalChecked: 0` before, `ok: false` / `deleted_by_repair: true`
  now. **Migration:** if you read `totalChecked: 0` as "grounded", read
  `citations_after > 0 and deleted_by_repair != true` (or `values_after`) instead. Deliberately unchanged:
  unhealed-but-undeleted findings still ship `ok: false` on the step with `ok: true` on the run (RED-298),
  and an output that never had citations is not a deletion. Breaks promised surface 4 (trace step
  vocabulary) inside the pre-1.0 window, per `COMPATIBILITY.md` — that window is why it was taken now.
  Closes #175.

- **`cambium run <pipeline>` with no `--arg` now refuses instead of running on a substituted `'{}'`
  (#223).** A declared `input :name, schema:` slot has no `optional:`/`default:` — it is mandatory by
  construction — so an omitted `--arg` against a pipeline with one or more input slots was never a
  legitimate invocation, only a caller mistake that used to run anyway: single-slot pipelines received
  the literal 2-char string `"{}"` as their document, and multi-slot pipelines bound every declared slot
  to `undefined` with no error (`JSON.parse('{}')` happening to succeed, not a designed affordance). Both
  are now a hard CLI error, exit `2`, printed before the runner loads and before any model call or spend
  — naming the pipeline, the declared slot names, and the three ways to supply a value.
  **Migration:** a command like `cambium run app/pipelines/foo.pipeline.rb --method run` that relied on
  the substitution now fails; supply `--arg <path>` (read a file), `--arg -` (pipe stdin), or remove the
  `input` declaration if the pipeline genuinely needs no input. `runs/<id>/ir.json` no longer records a
  substituted `context._pipeline_arg` — only a value the caller actually supplied. `cambium serve`,
  `cambium replay`, and library callers of `runPipelineFromIr` are unaffected: the refusal lives only in
  the CLI, the one layer that saw the argv and can tell "the caller supplied nothing" from "the caller
  supplied emptiness" (two earlier designs tried putting it in the binder or in `compile.rb` and both
  leaked into those callers — see #220). Breaks promised surface §6 (CLI — a flag's meaning) inside the
  pre-1.0 window, per `COMPATIBILITY.md`. §2 (IR JSON shape) is **not** broken: `context._pipeline_arg`
  is unchanged in name, type and meaning — what changed is which invocations produce an IR at all. That
  window is why it was taken now, in one release, with no deprecation cycle: no caller in-tree depends on
  the old behavior, and the new behavior is itself a loud, actionable error rather than a silent change.
  Closes #223.

- **A multi-slot pipeline no longer runs on a partially-populated `--arg` object (#226).**
  `parsePipelineInputs` bound every declared slot from the supplied JSON object with a plain
  property read, so a slot **missing** from that object bound `undefined` and the pipeline ran
  anyway — reaching the same all-or-partly-unbound end state that the adjacent non-object branch
  exists to reject, by a path that happens to satisfy the type check. Every declared slot is
  mandatory by construction: `input(name, schema:)` takes no `optional:` and no `default:`. A
  parseable object that leaves any declared slot unbound now raises, naming **the missing slots
  specifically** rather than re-listing every declared one.

  The read is now own-property only. `NAME_RE` (`/\A[a-z][a-z0-9_]*\z/`) permits `constructor`,
  so `input :constructor` is a legal declaration on which the old plain read bound
  `Object.prototype.constructor` — a function — and reported nothing missing. That is fail-open
  through the documented DSL, and the same guard family as #195's `returnSchemaId` lookup closes
  it. A slot supplied as `null` is *present*, not missing; judging its value is the schema's job.

  **Migration:** supply every declared slot in the `--arg` object. Unlike #223, this one lives in
  the **binder**, so it reaches `cambium serve`, `cambium replay`, and library callers of
  `runPipelineFromIr` — that difference is exactly why it could not ride along with #223 and
  needed its own decision. Blast radius in-tree is nil: all three in-tree pipelines declare a
  single `input` and return before this branch. Pre-1.0 break taken in one release with no
  deprecation cycle, on the same reasoning as #223 — the new behavior is a loud, actionable error
  replacing a silent wrong one. Whether pipeline `input` should gain `optional:` / `default:` at
  all is a DSL vocabulary question (`COMPATIBILITY.md` §1) and deliberately not folded in here.
  Closes #226.

### Added

- **Prompt caching on the agentic path (`mode :agentic`).** An agentic turn
  carried exactly two cache breakpoints — the `system` block and the last tool
  — and **none inside the messages array**, so every turn re-sent the entire
  transcript, shared document included, at full price. Cost grew quadratically
  in turn count: measured on an ungrounded agentic gen with a 6 KB document,
  the uncached payload went 6,102 bytes on turn 1 to 16,056 on turn 8, the
  document re-billed every time. Now the shared head of the first user message
  (document + non-primary context sections) is split into a cacheable prefix
  and marked, and the request asks for Anthropic's **automatic** breakpoint — a
  top-level `cache_control` the API advances through the transcript itself,
  rather than a marker Cambium places and has to keep in sync with the loop.
  The allocation is exactly Anthropic's ceiling of four: `system` +
  `tools[last]` + user-prefix + automatic. Because the automatic breakpoint
  consumes one of those four and a fifth explicit marker is an HTTP 400, the
  now-redundant last-document marker is suppressed on this path (documents sit
  before the prefix in the same message, and a cache region extends *backward*
  from its marker, so they were already covered). Eligibility here is
  **size-only** — no `grounded_in` requirement, unlike the single-turn path —
  because an agentic prefix is re-sent every turn, so the write pays for itself
  from turn 2 onward; a gen that answers on turn 1 pays a write with no read.
  The single-turn path is untouched and byte-identical. A fan-out no longer
  prewarms an agentic branch: prewarm fires through the single-turn path, which
  sends no tools, and Anthropic builds cache prefixes `tools` → `system` →
  `messages`, so the warm-up diverged at the first level and wrote an entry the
  branch could never read. Closes #228.

  **Semantic repair does not ride this entry, and cannot.** Repair dispatches
  through the single-turn, tools-less path, so it differs from an agentic
  Generate at the first level of Anthropic's `tools` → `system` → `messages`
  prefix hierarchy — the same reason prewarm skips agentic branches. Repair
  therefore keeps building through the non-agentic assembler variant for every
  gen, which is also the accurate description of the request it makes: no tools
  are wired up, and the `REPAIR RULES` block names `OUTPUT_JSON_TEMPLATE` by
  hand. Repair prompts are byte-identical whether or not the gen declares
  `mode :agentic`. Recorded rather than "fixed" (#232).

  **Prompt layout change, Anthropic only.** For an agentic gen whose prefix
  clears the ~4 KB cache floor, the same prompt text is now laid out
  prefix-first: the per-call instruction moves from the **head** of the user
  message to its **tail**, and the `\n\n` that separated instruction from
  document is dropped (measured: 6,069 → 6,067 characters). This is required —
  instruction-first would put the varying text inside the backward-extending
  cached region and defeat the cache — and it is the layout the single-turn
  path has used since 0.8.1. Prompt *content* is unchanged. Gens below the
  cache floor, and every non-Anthropic provider, keep the legacy
  `<instruction>\n\n<document>` ordering byte-for-byte. If you have tuned an
  agentic prompt against the old ordering on Anthropic, re-read it. See
  [`N - Model Identifiers`](docs/GenDSL%20Docs/N%20-%20Model%20Identifiers.md)
  § Anthropic prompt caching → Agentic → Ordering note.

  **Custom-provider authors: action required if you set
  `supportsPromptCacheControl: true`.** That flag previously gated forwarding
  of `GenerateTextOpts.cachedPrefix` only; it now also gates the new
  `GenerateWithToolsOpts.cachedPrefix`. A provider that sets the flag and
  consumes `cachedPrefix` in `generateText` but not in `generateWithTools`
  will **silently drop the prefix** — the whole document and context payload —
  on every agentic run, with no error and no trace signal. Consume it in both
  methods. No in-tree provider is affected. Recorded in `COMPATIBILITY.md`
  § Behavior register.

- **`exclude_from_prefix` — keep a per-call context key out of the prompt-cache
  prefix.** A `fan_out` of 200 reviewers over one large grounded document, where
  each branch carries its own `page_id` from a pipeline binding, shared *nothing*:
  provider prompt caches address the prefix by a content hash, so that single
  per-branch key gave every branch its own prefix, the prewarm found no two
  branches alike and skipped entirely (`meta.prewarm.skipped: "no-shared-prefix"`),
  and all 200 raced cold for the same document. The only way to keep a key out of
  the prefix was to rename it with a leading `_` — which also hides it from the
  model entirely, so a value that has to be *visible* had nowhere to live.

  ```ruby
  class PageReviewer < GenModel
    grounded_in :raw_diff, require_citations: true
    exclude_from_prefix :page_id
  end
  ```

  Named keys still reach the model — they render as their usual `<KEY>:` section
  into the **uncached tail** of the user prompt, appended after the `generate`
  instruction, where the provider's backward-extending cache region can't reach
  them. Only their position changes. With the declaration, those 200 branches
  collapse to **one** prewarm group.

  Declared on the gen, not on the key: prefix identity is a property of the gen,
  and in the reproducing case `page_id` arrives from a *pipeline* `fan_out`
  binding, so a per-key marker would have put a gen-tuning knob in the pipeline
  author's hands. Naming the `grounded_in` source is a compile error (the document
  is the largest stable payload in the prefix and the reason it exists); so is
  naming a `_`-prefixed key (a no-op that reads as if it did something). The `_`
  convention keeps its exact current meaning — hidden **and** excluded — untouched.

  The declaration only takes effect where it can help: on a provider that can
  mark a cache breakpoint, with the prefix over the ~4 KB floor. Everywhere else
  — oMLX and Ollama always, Anthropic below the floor — it is a **no-op** and the
  prompt is byte-identical to a gen that declared nothing, rather than a
  reordering bought for zero caching benefit. One caveat worth knowing: excluding
  a *large* key can itself drop the prefix under the floor and switch caching
  off, the inverse of the intent, so every `Generate` step now carries
  `meta.cache_prefix: { judged_chars, used, excluded_chars }` and the runner prints one
  stderr line when a declaration is specifically the reason caching went off.

  Nothing changes for a gen that doesn't declare it: no `excludeFromPrefix` IR
  field is emitted (absent, not `[]`), and the assembled system block, cacheable
  prefix and user prompt are byte-identical on all three paths — single-turn,
  agentic, **and semantic repair**. Prompt-cache keys are content hashes, so that
  is the whole ballgame: `npm run test:golden` stays at 50 passed across the
  corpus. Additive under `COMPATIBILITY.md` §1 (DSL vocabulary), §2 (IR JSON
  shape) and §4 (trace vocabulary) — nothing to migrate. Closes #182.

- **Precompiled-IR distribution: `cambium serve --precompiled`/`--ir-dir` and
  `cambium run --ir` execute compiled `.ir.json` artifacts with no Ruby on the
  target machine.** The runtime was already Ruby-free — `runGenFromIr` consumes
  IR JSON, nothing else — but the two operational entry points still spawned
  `ruby compile.rb` on every boot or run, so "ship compiled IR; Ruby is a
  build-time dependency" wasn't reachable through the CLI. `cambium compile
  --write` / `--out-dir` already produced the artifacts; now `cambium serve
  --precompiled` (sibling `<gen>.ir.json`) / `--ir-dir <dir>` (flat by
  basename) read them at boot instead of compiling, and `cambium run --ir
  <file.ir.json>` executes one directly. A precompiled artifact must be a
  closed gen IR — a pipeline, an `enrich` gen, or a retro memory-write agent
  is refused at boot/startup, never a first-request surprise, since each
  still needs Ruby per sub-gen; a symbol-form gen (`returns :Symbol`) without
  a declared `[types].contracts` is refused the same way. Discovery for
  tools/correctors/contracts anchors on the artifact's own on-disk location,
  not the build-machine path recorded in `entry.source`. Same workspace,
  same request, byte-identical response either boot path. Library consumers
  (engine-mode hosts embedding the runner) get the same reader:
  `readIrArtifactFile`, `resolveArtifactAnchors`, `needsContracts` and
  `injectContextInput` are now named exports of
  `@redwood-labs/cambium-runner`, alongside `IrArtifactError` and the two
  limits needed to interpret a throw (`SUPPORTED_IR_VERSIONS`,
  `MAX_IR_ARTIFACT_BYTES`). Additive under COMPATIBILITY.md §5 — nothing to
  migrate. The validator's internals stay package-private. Closes #195.

- **Format-aware grounding text (`grounded_in ... format:`).** A gen grounded in a
  Markdown or JSON source used to reject correct quotes as fabricated: the matcher
  normalizes case and whitespace and then substring-matches, so `**` and `\n` stayed
  in the haystack and a model quoting `Revenue grew 12% in Q3` from
  `Revenue grew **12%** in Q3` was told it made the quote up — firing the repair loop
  against an output that was right. `format: :markdown | :json | :text` gives the
  verifier a derived plain-text view of the source (visible Markdown text; decoded
  JSON strings, so `\n`, `\"` and `\u00fc` match what the model read, and a compact
  source matches a pretty-printed quote). Usually you never write it: the compiler
  infers it from the extension of whichever path supplied the value — `--arg
  notes.md` over `from: "notes.md"`. Matching is any-of, raw first, so a model that
  quotes the literal markup passes exactly as before, and `matched_via: "derived"` on
  a passing citation says it verified only because of the new view. What the *model*
  sees does not change: the derived text is verifier-only and never enters the prompt,
  so no prompt-cache prefix moves. Gens that set no format compile byte-identically.
  Closes #169.

- **`repair` model slot (`app/config/models.rb`).** Repair passes can now run on a
  dedicated, cheaper model instead of inheriting the gen's frontier model:
  `repair "omlx:nemotron-3-nano-4b", max_tokens: 16000, temperature: 0`. Workspace-
  authoritative — there is no per-gen `repair:` — and structural-only: the schema-
  validation and consensus-shape repair sites, plus the `enrich` sub-gen's own repair
  loop. Semantic repair (review, consensus disagreement, corrector feedback, grounding)
  runs on the gen's model — the model that has to read a 40-page filing to answer the
  complaint (#175).
  Omit the slot and IR is byte-identical to before. Declaring `repair` also makes
  `model :repair` a compile error — it is a slot, not an alias. Closes #176.

- **Exact-duplicate tool-call guard (RED-184).** Within one agentic run, a tool
  call with a (tool name, arguments) pair that has already *returned* is not
  re-dispatched: the model gets a synthetic `duplicate: true` result telling it the
  call already ran (with the prior result attached) and to change tack or answer.
  The call still counts toward `max_calls` and still appears in the trace
  (`AgenticTurn.meta.results[].duplicate`), so this is a faster trigger for the
  budget backstop rather than a replacement for it. Only successful dispatches are
  remembered — a call that threw is retried normally, since a throw is a fact about
  that attempt and not about the call. Exact match only — zero false positives on
  reworded near-duplicates, and a duplicate `read_file` after a write returns the
  pre-write result.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.11.0`, and the
  CLI's runner dependency pin moves `0.10.1` → `0.11.0` in lockstep. `package-lock.json` was
  regenerated; no dependency resolution changed.

- **`cambium-client` (Python) stays at `0.2.0`.** It is independently versioned and nothing under
  `packages/cambium-client-python/` changed in this window. `error.kind` is unchanged in 0.11 —
  none added, none removed — so a client on `0.1.0` or `0.2.0` talks to a `0.11.0` server without
  regeneration.

### Fixed

- **`cambium run` no longer clobbers a `from:` bake-in with a literal `"{}"` (#220).**
  `cambium run <gen.cmb.rb> --method <m>` with no `--arg` forged `--arg -` plus a
  stdin payload of `'{}'` for every omission, so a `grounded_in :doc, from:
  "notes.md"` gen ran with `context.doc` set to the two-character string `"{}"`
  instead of the document `from:` was supposed to bake in at compile time — and,
  less visibly, suppressed #169's `format:` inference along with it, since both
  read the same "was anything supplied?" check. For a `require_citations` gen this
  surfaced as a grounding failure that looked like a bad model response, not a CLI
  bug; for a gen with no citation checks it was invisible. An omitted `--arg` is
  now forwarded to `compile.rb` as an omission — no flag at all — so `cambium run`
  produces exactly the IR `cambium compile`, `cambium run --ir`, and the golden
  corpus already agreed on: the `from:` bake-in and its inferred format apply, or
  `context.<source>` is `''` when there is no bake-in (a second, convergent
  behavior change from the CLI's previous `'{}'` default — no in-tree gen depended
  on the old value). Pipelines were left on their pre-#220 `'{}'` default by
  this fix — that default was applied by the CLI itself, immediately after
  compiling and reading back the IR's own `kind` (`compile.rb`'s class
  registry answer, not a second guess at it), not inside the compiler and not
  inside the pipeline runtime's input binder. **#223 (see Changed, above)
  removed that default outright**: `cambium run <pipeline>` with no `--arg`
  against a pipeline with declared `input` slots now refuses instead of
  running on a substituted `'{}'`. The design history below is why the
  default (and, after #223, the refusal that replaced it) lives in the CLI
  and not in the binder or the compiler — both of which end this change
  untouched. An earlier version of this fix put the default in the binder
  instead and shipped it; an audit caught
  that it reached `cambium serve`'s dispatch, `cambium replay`, and any library
  caller of `runPipelineFromIr` too, turning a served pipeline request with no
  `input` key into one where the model saw the literal string `{}` as its
  document, and flipping a multi-slot pipeline's clear "must be a JSON object"
  error into a silent all-`undefined` bind. Neither ever shipped past the same
  pre-release branch this bullet describes; the default lived — and #223's
  refusal now lives — only where the CLI itself sees the argv at all, which is
  the one piece of information the binder never had.

  Two gen shapes that `cambium run` previously ran green now fail the way
  `cambium compile` and `cambium run --ir` always have, because the same "was
  anything supplied?" check gates all four of its consumers, not just the two
  named above: `grounded_in ..., from: <binary>, format: :<text>` now raises the
  DEC-011 contradiction at compile time (`format:` claims a text view of
  something that resolved to a base64 envelope — drop `format:` or point `from:`
  at a text file), and `from:` pointing at a PDF or image now emits the real
  document envelope instead of the forged `'{}'`, so a non-`anthropic:` model
  fails the native-document gate at dispatch (switch to an `anthropic:` model, or
  pre-extract the text and pass it as a plain string) rather than silently
  running with no document at all. Both are the correct outcome — those gens were
  already broken under every sibling verb — but they are a migration worth
  naming: a `from: <pdf>` gen now performs real PDF extraction under `--mock` too
  and base64-embeds the document into `runs/<id>/ir.json`, which it did not
  before.

  Two more consequences of the same check: a `from:` PDF that `pdfjs` cannot
  parse — or one that is scanned/image-only and extracts to no text, even on an
  `anthropic:` model that passes the native-document gate — now fails the run at
  `DocumentExtractionFailed` instead of silently running with `"{}"` (pre-extract
  the text and pass it as a plain string; OCR is not supported in v1), and a gen
  method that parses its own argument (`JSON.parse(input)` in the method body)
  now raises `JSON::ParserError` on `''` where the forged `'{}'` previously
  parsed clean. Both already failed this way under `cambium compile` and
  `cambium run --ir` — this is convergence, not a new failure mode, and neither
  should be "fixed" by resurrecting the old default. `cambium schedule compile`
  manifests invoke `cambium run <gen> --method <m>` with no `--arg`, so a
  deployed schedule picks up either shape on its next fire, not just on an
  interactive run.

- **`--mock` output is derived from the gen's schema (#205).** Every gen scaffolded
  after RED-419 failed `--mock` at Validate: the mock provider knew three framework
  schema ids and one `AnalysisReport`-shaped default, so a `returns do … end` block
  with any other field set came back missing every required field, repair replayed
  the same stub, and the run exited 1 — the golden test `cambium new agent`
  scaffolds could never produce its first snapshot, and the 26-key ThemePalette gen
  had pinned its own failure as the "expected" mock behavior. `mockGenerate` now
  delegates to `mock-output.ts`: the three canned ids and the default payload are
  unchanged (the default still wins whenever it validates against the schema —
  decided by the same AJV configuration the Validate step uses, not a shape
  heuristic — so every mock output that passed before is byte-identical), and for
  everything else
  a deterministic walker derives a schema-valid placeholder from the schema itself
  (`const` → first `enum` → `default` → by type: `"mock <field>"`, `0`, `false`, one
  array element, nested objects, `$ref`). The agentic `--mock` path receives the
  step schema too. Placeholders are shape, not quality: correctors and citation
  checks still flag them, so a mock run of a gen with correctors or `grounded_in`
  now ends accepted-with-errors instead of dying at Validate — which is the
  snapshot a golden is meant to pin. Tests that relied on the mock being *unable*
  to satisfy a schema now inject the failure with an unsatisfiable `{ not: {} }`
  property. Closes #205.

- **A Genfile without `[types]` is not "no Genfile" (#205 A-002/A-003).** `cambium
  run` crashed with `Error [ERR_MODULE_NOT_FOUND]: Cannot find module
  '<workspace>/packages/cambium/src/contracts.ts'` for any flat `[package]`
  workspace whose `Genfile.toml` declared no `[types]` section — the normal shape
  for an app whose gens use 100% inline `returns do … end` schemas (RED-419) and
  never needed a contracts file at all. `runGenFromIr` treated "Genfile with no
  `[types]`" the same as "no Genfile found," falling back to importing the
  in-tree monorepo's own contracts.ts before Generate ever ran, even though the
  inline schema meant that module was never going to be read. It now branches on
  whether a Genfile reached by walking up from the gen's source was found, not on
  whether it declared contracts and not on whether cwd merely happens to contain
  an unrelated one: a `[types]`-less Genfile in the gen's own workspace is app
  mode with no contracts (inline-schema gens run with nothing else needed; a
  symbol-form gen fails loudly at "Schema not found," naming `[types].contracts`,
  instead of crashing on a missing module), app correctors are discovered either
  way, cwd's own declared contracts are still consulted as a fallback exactly as
  before when the gen has no workspace of its own, and only a genuinely missing
  Genfile anywhere still falls back to the monorepo's own contracts.ts.

- **Repair now sees what it is fixing (#175).** Every semantic repair site — Review,
  consensus disagreement, corrector feedback, grounding citations, grounding
  field-values — hands `handleRepair` the task text and the source document, built
  through the same `buildGenSystem` / `buildCacheablePrefix` the Generate step used, so
  a fabricated quote can be corrected against the source instead of deleted. Before
  this, repair was handed the complaint and not the material: a grounded gen could come
  back with its citations removed and `ok: true`, and the operator had no way to see it.
  Structural repair (schema shape, consensus-pass shape) keeps the lean, context-free
  prompt byte-for-byte. `Repair.meta` gains `source_chars`, `source_docs` and
  `source_doc_bytes` (all three `0` = context-free pass; a semantic pass over a
  native PDF has no extracted text, so `source_chars` alone would read as
  context-free). The guard that catches a deletion anyway is the `### Changed` entry above.

- **CI review no longer blocks on docs it cannot see.** The two-stage review
  pipeline made the Stage 2 reviewer confirm "docs exist in the diff" without
  ever receiving the diff — so PRs with complete docs got false `request_changes`
  (PR #191, twice). Stage 1 now classifies docs presence and must excerpt the
  `P - *.md` / `C - IR` / `C - Trace` hunks alongside the code; Stage 2 judges
  missing-docs claims from that evidence and blocks only on true absence or on
  doc-vs-code contradictions.

- **A fan-out with nothing to share stops paying for it (RED-183).** The automatic cache prewarm gated on *finding* a cacheable prefix (`groups.size === 0` skips) but not on *sharing* one, so a heterogeneous `fan_out` — every reviewer with its own system prompt or its own source document — still fired one warm-up per branch and cached a prefix exactly one branch would read, one tick later. On a 200-page reviewer sweep that was 200 wasted LLM calls; `meta.prewarm` reported them faithfully as 200 groups and 200 warm-ups, but nothing in the run distinguished "helped" from "could not have helped". A fan-out whose cacheable branches all land in singleton groups now skips the prewarm, logs the reason to stderr, and records `meta.prewarm.skipped: "no-shared-prefix"` on the `PipelineFanOut` step. The comparison counts *eligible* (cacheable) branches rather than declared ones — five branches with three ungrounded and two distinct groups have nothing to warm either — and the compile-once memo is still built, so `runBranch` keeps reusing it. Fan-outs that do share a prefix are byte-for-byte unchanged.

### Upgrade from 0.10.1

Nothing in the DSL, the IR, or the serve wire requires a change: every keyword this release adds is
opt-in, a gen that declares none of them compiles byte-identically, and `error.kind` is unchanged.
Three behaviors differ. All three are cases that used to succeed quietly and now fail loudly.

**Grounded gens whose repair deleted citations (#175).** 0.10.1 filed those runs as `ok: true` with
`totalChecked: 0` — the citations the model could not support were simply gone, and the run was
reported as grounded anyway. 0.11.0 counts citations (or grounded values, under
`verify: :field_values`) on the output repair was handed and on the output it returned, and a drop
fails the run: `deleted_by_repair: true` on the step, `validation_failed` at the caller. If you
read `totalChecked: 0` as "grounded", read `citations_after > 0 and deleted_by_repair != true`
instead. Expect this on any `grounded_in` gen whose model has been fabricating quotes — those runs
were already wrong; what changes is that they now say so.

**`cambium run <pipeline>` with no `--arg` (#223).** An omitted `--arg` used to substitute the
literal two-character string `"{}"`. It is now a hard CLI error, exit `2`, printed before the runner
loads and before any model call or spend. Supply `--arg <path>`, pipe with `--arg -`, or drop the
`input` declaration if the pipeline genuinely takes none. Scripts and CI jobs that leaned on the
substitution are what to check. `cambium serve`, `cambium replay`, and library callers of
`runPipelineFromIr` are unaffected — the refusal lives only in the CLI.

**Multi-slot pipelines with a partial `--arg` object (#226).** A declared `input` slot missing from
the supplied JSON object used to bind `undefined` and run anyway. It now raises, naming the missing
slots specifically. Unlike #223 this one lives in the binder, so it reaches `cambium serve`,
`cambium replay`, and `runPipelineFromIr` as well as the CLI. Supply every declared slot; a slot
supplied as `null` counts as present, and judging that value is the schema's job.

Two more changes alter outcomes without requiring action.

**Agentic gens (`mode :agentic`).** Prompt caching now places a breakpoint inside the messages
array, so turns after the first read the shared head from cache — a cost change, not a behavior
one. Separately, an exact-duplicate tool call (same name, same arguments, already returned
successfully) is answered from memory with `duplicate: true` rather than re-dispatched. Exact match
only, and only successful calls are remembered, so a retry after a failure still dispatches. The
ceiling worth knowing: a duplicate `read_file` issued after a write returns the pre-write result.

**Grounded gens over Markdown or JSON sources (#169).** The verifier now also matches against a
derived plain-text view, inferred from the extension of whichever path supplied the value. A gen
that was failing verification because the model quoted `Revenue grew 12% in Q3` from
`Revenue grew **12%** in Q3` starts passing, with `matched_via: "derived"` on the citation saying
why. This only ever loosens — raw matching is tried first and is unchanged — and the derived text
is verifier-only, so no prompt-cache prefix moves.

## [0.10.1] — 2026-08-27

Every Anthropic call was going out malformed. RED-325 built the provider on a premise that
never held: Anthropic never renamed `max_tokens` to `max_output_tokens`, and `effort` was
never a top-level request parameter — it nests inside `output_config`. The token-field switch
was keyed on an accept-list of four model prefixes; every other model — opus-5, sonnet-5,
opus-4-7, opus-4-8, fable-5 — took the else branch and sent the invalid field on every request,
effort or no effort. Requests 400'd on the missing required `max_tokens` field before the
unknown `effort` field was even reached.

### Fixed

- **Anthropic wire params corrected: `max_tokens`, nested `output_config.effort`.** The provider
  now sends `max_tokens` (not `max_output_tokens`) on every model, and nests `effort` inside
  `output_config` instead of at the top level. Fixes every non-legacy Anthropic model, which
  could not previously complete a single request.

### Added

- **`xhigh` effort value.** Widens the `effort` enum to include `xhigh`, which the API has
  accepted since Opus 4.7. Additive on the DSL vocab, IR, and runner library API surfaces.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.10.1`.

## [0.10.0] — 2026-08-23 — The Ground Floor

The release that makes the front door work. `cambium init` wrote a workspace that could not run, `cambium new` scaffolded into a directory `init` never created, `cambium doctor` green-lit an end-of-life Ruby, and `cambium compile` refused a flag combination its own help text advertised — the first five minutes of Cambium were the least reliable part of it. All of that is fixed, and the scaffolders now key on what is actually on disk rather than on assumptions about the Cambium monorepo.

Underneath sit two failures that had been misreporting themselves. `effort` shipped in 0.9.0 unusable: an invisible U+2028 between `&.` and `start_with?` crashed the compiler for any gen that declared it, and no in-tree gen did, so nothing caught it. And hitting `max_tokens` was reported as malformed JSON from the model rather than as a ceiling the runner itself imposed — then handed to a repair loop that regenerated under the same ceiling and truncated in the same place, burning every attempt. It now fails immediately as `output_ceiling`, the twelfth and final `error.kind`: the enum closes at 1.0, so this was the last window in which a kind could be added at all.

The ground floor is what you stand on before you build anything. This release is about it holding.

### Breaking Changes

- **`output_ceiling` — the twelfth `error.kind` (RED-174).** Serve `/v1` gains one error kind, and
  the Python client the matching `OutputCeilingError`. Added in this window deliberately:
  `error.kind` becomes a closed enum at 1.0, so 0.10 is the last release in which a kind can be
  added without a `/v2`. It earns its own kind because it is mechanically recoverable — raise
  `max_tokens` (or narrow the `returns` schema) and retry — and a caller can branch on a kind but
  not on a message string. See `COMPATIBILITY.md` § The `error.kind` closed enum.

- **A ceiling now fails the run instead of silently degrading it (RED-174).** This is a runtime
  behavior change, not only a new error kind. A gen whose output was being truncated at
  `max_tokens` previously produced one of two outcomes: a `validation` failure after the repair
  loop burned every attempt, or — when the truncated fragment happened to parse — a schema-valid
  object silently missing content. Both now fail immediately as `output_ceiling`. Runs that were
  quietly returning partial output will start failing loudly on upgrade. That is the intent; see
  *Upgrade from 0.9.0*.

### Added

- **`stopReason` on the provider contract (RED-174).** `GenerateResult` and
  `GenerateWithToolsResult` carry an optional `stopReason` (`stop` / `length` / `tool_use` /
  `other`), and `normalizeStopReason` maps each provider's native spelling onto it — Anthropic
  `stop_reason: "max_tokens"`, OpenAI-compatible `finish_reason: "length"`, Ollama
  `done_reason: "length"`. Both are exported from the package root as part of the
  custom-provider contract. Additive and optional: a provider that sets nothing behaves exactly
  as before.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.10.0`, and the
  CLI's runner dependency pin moves `0.9.0` → `0.10.0` in lockstep.

- **`cambium-client` (Python) bumps to `0.2.0`** (independent versioning, as with the VS Code
  extension). It gains `OutputCeilingError` and its `error.kind` mapping entry; both are inert
  until published to PyPI. A client still on `0.1.0` talking to a `0.10.0` server does not break —
  an unmapped kind surfaces as the umbrella `CambiumError` carrying the real `kind` string, which
  is the designed fallback (`COMPATIBILITY.md` § The `error.kind` closed enum).

- **`package-lock.json` regenerated.** It still carried `node: ">=22.13.0"` for both workspace
  packages after the `engines` declaration landed, so the lockfile disagreed with the manifests.

### Fixed

- **Hitting `max_tokens` was reported as a JSON parse error (RED-174).** A truncated completion
  fails to parse, and the runner blamed the model's JSON for a ceiling it had set itself — then
  fed the fragment to the repair loop, which regenerated under the *same* `max_tokens`, truncated
  in the same place, and burned every attempt before failing as `validation`. Nothing in the
  trace named the ceiling, on any provider. The default is `max_tokens ?? 1200` at all three
  dispatch sites, so this is the ordinary path for any gen with a moderately large `returns`
  schema, not an edge case. A ceiling now fails immediately with `error.kind: "output_ceiling"`,
  skips the repair loop, and reports which limit applied and whether it came from the gen or the
  1200 default. A reported ceiling fails even when the fragment happens to parse —
  `extractJsonObject` slices to the last `}`, so a truncated response can yield a *prefix* object
  that validates while silently missing content. Providers that report nothing are covered by a
  usage-vs-ceiling fallback, consulted only after a parse has already failed so it can never fail
  an otherwise-good run. The agentic path, which previously swallowed this in a bare `catch` with
  no reason recorded at all, is covered too.

- **The `effort` primitive crashed the compiler (RED-325 follow-up).** Any gen declaring `effort`
  died with ``undefined method ` start_with?'``. The character between `&.` and `start_with?` in
  the Anthropic-model guard was not a space but U+2028 LINE SEPARATOR, which renders like one and
  which Ruby folds into the method name. `effort` was therefore unusable from the DSL in the
  release that introduced it. It survived review because no in-tree gen declared `effort` — all
  12 golden fixtures carried `"effort": null`, so the validation branch never ran, and the
  runner-side tests drive the provider directly without touching the compiler. Now covered by an
  in-tree gen pinned to an `anthropic:` model plus two golden rejection cases.

- **`effort` is emitted only when set.** It was written into every IR unconditionally as
  `"effort": null`, so upgrading diffed every downstream golden snapshot for a primitive the gen
  never used. It now follows the same absent-when-unset rule as `model.fallbacks` (RED-421); all
  12 in-tree gen fixtures are byte-for-byte identical to their pre-`effort` versions again.
  Additive-legal either way — this is about not churning consumers.

- **`cambium init` and `cambium new` disagreed on where the app lives (#159).**
  `detectWorkspaceShape` hardcoded `<root>/packages/cambium` for every `[workspace]` Genfile and
  never read `members`, so `cambium init demoapp` wrote `packages/demoapp/` while
  `cambium new agent Foo` scaffolded into an orphaned `packages/cambium/`. Only
  `cambium init cambium` worked. `appPkgRoot` now resolves from `members`, preferring a member
  declaring `kinds = ["app"]`; with several candidates the one containing the working directory
  wins, and a genuinely ambiguous workspace reports it instead of guessing. `members` is
  user-authored input joined onto a path, so it is guarded like `Genfile.toml [types].contracts`
  (RED-274): no absolute patterns, no `..`, and an escape check after resolve.

- **Scaffolded runner imports assumed the cambium monorepo (#159).** The tool, action, corrector,
  provider and golden-test scaffolds picked their import specifier with
  `ctx.shape === 'workspace'` — but `cambium init` also produces a `[workspace]` Genfile, and
  that workspace has no `packages/cambium-runner/`. Every scaffolded file landed with an import
  resolving to nothing (`ERR_MODULE_NOT_FOUND` on first run). The choice now keys on whether the
  runner source is actually reachable. Two further bugs surfaced with it: the golden-test import
  used the `app/<type>/` depth for a file that lands in `tests/` (so an in-tree
  `cambium new agent` produced a test that could not load at all), and the generated test
  anchored `cli/cambium.mjs` and `ruby/cambium/compile.rb` on `process.cwd()` — paths that exist
  only in the Cambium repo. It now emits a shape-appropriate CLI invocation and compiles through
  `cambium compile`.

- **`cambium init` produced a workspace that could not run (#161).** No `package.json` was
  written at all, so Node resolved module type from nothing and the scaffolded `src/contracts.ts`
  loaded as CJS — `cambium run` died with `ERR_REQUIRE_CYCLE_MODULE`, and `cambium test` (which
  shells out to `npx vitest run`) had no vitest to find. `init` now writes a workspace-root
  `package.json` declaring `"type": "module"`, the `packages/*` npm workspace matching the
  Genfile's `members` glob, a `test` script, and exact pins for `@sinclair/typebox` and `vitest`.
  Cambium's own version is read at scaffold time so a fresh workspace depends on the CLI that
  created it. The next-steps text now leads with `npm install`.

- **`cambium doctor` green-lit EOL Ruby (#161).** The Ruby check parsed the version and then
  returned `ok: true` unconditionally, so an interpreter below the declared Ruby 3.0 floor
  (README § Requirements) reported a green check — masking exactly the RED-377 class of bug,
  where a construct removed in Ruby 3.x runs fine on a dev machine's 2.6 and fails only on the
  Alpine/Ruby-3.4 deploy target. It now uses the `cmdVersion` helper that was already there and
  already applied to Node.

- **`cambium compile <file>` without `--method` was documented but unreachable (#162).** The
  usage text and `CLAUDE.md` both promised "without `--method` emits a `{method → IR}` map", and
  the Ruby layer has supported it since RED-360, but the JS wrapper bailed with
  `Missing --method`. The flag is now optional at the wrapper too: supplied, you get a bare
  single-method IR (unchanged); omitted, the `{ method => ir }` map. `--help` no longer shows it
  as required.

- **`cambium doctor` checked the wrong Node floor.** It gated on `>= 18` and compared major versions only, so it reported a green check on every Node the packages no longer support. It now checks `>= 22.19` with minor-version precision — relevant because the floor is not major-aligned, and a bare major check would pass 22.0–22.18.

- **Node floor is now declared.** Both published packages gain `engines.node: ">=22.19.0"`. The floor itself is unchanged — `undici` 8.x has required `>=22.19.0` since 8.5.0, which 0.9.0 already shipped — but nothing declared it, so npm had no root `engines` to check and a consumer below the floor hit it as a runtime failure inside a gen instead of an install-time `EBADENGINE`. Note `undici`, not the `pdfjs-dist` 6.x bump, is the binding constraint: pdfjs 6.x requires only `>=22.13.0`. See `COMPATIBILITY.md` § Runtime requirements.

### Security

- **Dependency CVE sweep.** Cleared every high/moderate advisory in the tree (`npm audit`: 6 → 1, the remainder a low-severity esbuild dev-server issue reachable only via `tsx` on Windows).
  - `pdfjs-dist` 5.6.205 → 6.2.108 — GHSA-hq66-cqwq-w95j, arbitrary JavaScript execution on opening a malicious PDF. This reaches Cambium through `grounded_in` over `base64_pdf` context. The advisory covers `>=5.6.83 <6.2.108`; **6.2.108 is the only fixed version**, so the major bump is the sole remedy.
  - `undici` 8.5.0 → 8.10.0 — response desynchronization via the retry interceptor, cross-user disclosure via cache directives, CRLF injection, cookie attribute injection.
  - `postcss` 8.5.19 → 8.5.26 — arbitrary `.map` file read via attacker-controlled `sourceMappingURL`.
- **Pinned two floating transitive ranges.** `@napi-rs/canvas` (a `pdfjs-dist` optional dependency declared as `^1.0.0`) and `get-tsconfig` are now pinned exactly via `overrides`. A floating range on a prebuilt native-binary package means every fresh install pulls whatever was published most recently, which defeats the 7-day minimum-release-age policy non-deterministically.

### Upgrade from 0.9.0

Nothing in the DSL, the IR, or the CLI requires a change. One runtime behavior differs.

**`output_ceiling` (RED-174) — runs that silently truncated now fail.** If a gen was hitting its
output ceiling, 0.9.0 either failed it as `validation` after exhausting the repair loop or, when
the truncated fragment happened to parse, returned a schema-valid object with content missing.
0.10.0 fails it immediately with `error.kind: "output_ceiling"` and names the limit that applied.

Expect this on any gen with a large `returns` schema: the default is `max_tokens ?? 1200` at every
dispatch site, so an undeclared ceiling is the common case rather than an exotic one. The fix is
whichever the trace points at — raise `max_tokens` on the gen, or narrow the `returns` schema.

**Serve clients.** `output_ceiling` is a twelfth `error.kind`. A typed client generated against
0.9.0's eleven values keeps working — the unmapped kind falls through to the umbrella error with
the real `kind` string — but it will not have a dedicated exception class until regenerated.
Python callers wanting `OutputCeilingError` need `cambium-client` `0.2.0`.

**Custom providers.** No change required. `stopReason` is optional on `GenerateResult`; a provider
that sets nothing behaves exactly as it did. Setting it is what buys the precise diagnosis rather
than the usage-based fallback — map your API's native field through `normalizeStopReason`.

## [0.9.0] — 2026-08-14 — The Contract

The last-call release: every break Cambium wanted lands at once — strict exec by default, an opaque `IR` type, four DSL keyword renames — under a golden corpus that pins the DSL → IR mapping snapshot-by-snapshot, and a compatibility document that states, surface by surface, what 1.0 will promise.

### Breaking Changes

- **`security exec:` strict default (Road to 1.0, Gate 3).** `security exec: { allowed: true }` (with no explicit `runtime:`) and `security exec: { runtime: :native }` are now compile errors by default. Unsandboxed native execution is available only via the explicit opt-out `security exec: { unsafe_native: true }`, which continues to emit the `tool.exec.unsandboxed` trace step and a per-run stderr warning. `CAMBIUM_STRICT_EXEC=1` now additionally prohibits `unsafe_native: true` (org-wide lockdown). Migrate existing gens with `{ allowed: true }` to `{ runtime: :wasm }` (sandboxed, recommended) or `{ unsafe_native: true }` (explicit sharp-knife).

- **DSL naming sweep (Road to 1.0, Gate 5).** Four DSL keywords renamed for naming-convention consistency. Old names are now loud errors (no deprecation shims).

  | Old | New | Surface |
  |-----|-----|---------|
  | `write_memory_via` | `writes_memory_via` | `GenModel` class-level keyword (aligns tense with its twin `reads_trace_of`) |
  | `prewarm_cache` | `prewarm` | `fan_out` block option; IR operator key `prewarm_cache` → `prewarm` |
  | `pass_context` | `context` | `fan_out` block option; IR operator key `pass_context` → `context` |
  | `on :value do` (inside `branch_on`) | `match :value do` | `branch_on` block value-matcher (gen-level trigger `on` is unchanged) |

  `grounded_in` was reviewed in the same sweep and deliberately kept (its past-participle form is the clearer UX).

### Added

- **Golden IR corpus — the DSL → IR contract as a failing test (Road to 1.0, Gate 4).** The mapping from Ruby DSL to JSON IR *is* the 1.0 contract, and nothing pinned it directly before now. Two halves land together: an **acceptance** corpus (15 committed JSON snapshots — 12 gens + 3 pipelines — compiled from the in-tree sources and diffed on every run) and a **rejection** corpus (29 cases covering every DSL keyword family, pinning the exact error text malformed DSL produces, because a good error message is a promised surface too). `npm run test:golden` runs offline in ~1s; a Forgejo CI workflow (`.forgejo/workflows/golden-ir.yml`) enforces it on every push and PR. This landed *first* in the 0.9 window, deliberately — it is the safety net the rest of the release's breaks fell under.

- **Automatic fan-out prompt-cache prewarm (contrib by kennethsqe, ref AIE-1046).** When a `fan_out` has `concurrency > 1` and its branches share a grounded cacheable prefix, the branches previously dispatched in one tick and raced cold — each writing its own copy of the shared prefix at full price. The runner now fires one tiny warm-up per distinct (model tier × prefix) before dispatch, so the branches read the prefix from cache instead; this removes the hand-written tier-matched warm-up gens workspaces were carrying. The prewarm path and the real gen path build the prefix through the *same* assemblers (`buildGenSystem` / `buildCacheablePrefix`, extracted from `handleGenerate`) — byte-identity is the cache-hit precondition. Best-effort by construction: every failure path is swallowed, and a warm-up that throws just leaves those branches on the cold path. Gated off for `concurrency 1`, single-branch, ungrounded, sub-floor prefixes, and `--mock`; opt out per fan-out with `prewarm false`. Adds IR field `operators[].prewarm` (absent when unset → IR byte-identical to 0.8.1 for existing pipelines) and trace field `PipelineFanOut.meta.prewarm`.

- **`COMPATIBILITY.md` — the 1.0 compatibility promise (Road to 1.0, Gate 6).** A repo-root document formalizing which six surfaces semver covers — Ruby DSL vocabulary, IR JSON shape, serve `/v1` wire format, trace step vocabulary, runner library API, CLI surface — the precise additivity rule per surface, the explicit *not-promised* list (IR TypeScript type, runner internals, `--mock` bytes, golden snapshot bytes), and the deprecation register (`registerAppCorrectors`, `policies.constraints.budget` — deprecated 0.9 → removed 1.0). Also proves the three headline post-1.0 deferrals (retrieval/corpora, streaming, async retro-agents) each have an additive landing path. `error.kind` is frozen at 11 values; cooperative cancellation is modeled as a non-error outcome rather than a 12th kind.

- **`budget per_run:` extended metrics.** The `budget` primitive's `per_run:` hash now accepts `max_tokens` (positive integer, token cap per run), `max_duration` (string `^(\d+)(s|m|h)$` — e.g. `"5m"`, `"30s"`, `"1h"`, enforced as elapsed wall time), and `max_calls` (positive integer, tool-call cap; aliased to `max_tool_calls` on read). All three are enforced at runtime by the existing `Budget` class. Unknown metrics continue to raise `ArgumentError` at compile time.

  ```ruby
  budget per_run: { max_tokens: 5000, max_duration: "5m", max_calls: 10 }
  ```

### Changed

- **`IR` type made opaque (Road to 1.0, Gate 1).** `export type IR` is now a phantom-branded opaque handle — reading its fields is a compile error. Consumers obtain `IR` via `JSON.parse(irText)` (any → IR) or from runner result objects (`RunGenResult.ir`). See `C - IR (Intermediate Representation)` § Two-level contract. Supersedes the RED-354 entry's "sharpening to a structured interface is a follow-up" note.

- **Provider errors surface the upstream body, uniformly and redacted.** Four divergent provider error paths collapse into one format — `{label} error: HTTP {status} — {redactedBody}` (body omitted when empty) — across all six throw sites in `factories.ts` (`openaiCompatible`, `anthropicCompatible`) and `builtins.ts` (Ollama `generateText` + `generateWithTools`). A pure helper, `redactErrorBody()` in `providers/redact.ts`, strips bearer tokens, labelled API-key/secret fields, and `sk-`/`ak-`/`rk-`/`tok-` prefixed tokens (case-insensitively) before truncating to 1500 chars. The `surfaceErrorBody` config knob is **removed** — body surfacing is always on now that it is redacted; custom providers built on the factories inherit the behavior and should drop the flag.

### Fixed

- **Anthropic: `temperature` omitted for models that reject sampling params.** Newer Anthropic models (Opus 4.7+, Fable 5, Mythos 5, and unknown future ids) removed support for `temperature`/`top_p`/`top_k` entirely — sending them produces an HTTP 400. The provider now checks an accept-list via the exported helper `acceptsSamplingParams(model)`: known-accepting prefixes (`claude-3*`, `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-haiku-4-5`) continue to receive `temperature: opts.temperature ?? 0.2`; everything else — including unknown/future ids — falls through to omission, the safe default.

### Security

- **npm audit sweep — vitest RCE, `fast-uri` (shipped runtime dep), postcss/vite.** Clears four of five flagged advisories, including both that carried real exposure. `vitest` 3.2.4 → 3.2.7 closes a critical Vitest UI-server arbitrary file read/exec (GHSA-5xrq-8626-4rwp, dev tooling). `fast-uri` 3.1.0 → 3.1.4 — transitive under `ajv`, and therefore a *shipped* runtime dependency — closes a path traversal + host confusion pair (GHSA-q3j6-qgpj-74h6 and siblings); this is the one downstream-facing fix. `overrides` pins `postcss` 8.5.19 and `vite` 7.3.6 for three dev-chain highs (GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849, GHSA-fx2h-pf6j-xcff) — chosen as the oldest patched versions clearing the 7-day minimum-release-age gate, since `npm audit fix` wanted a 3-day-old postcss the age policy rejects. Deferred: the esbuild Windows dev-server file read (GHSA-g7r4-m6w7-qqqr) is unreachable in Cambium's usage and needs a `tsx` runtime-dep bump; tracked separately.

### Deprecated

- **`constrain :budget` / `policies.constraints.budget` (Road to 1.0, Gate 2).** The `constrain :budget, max_tool_calls: N, max_duration: "5m"` DSL form and its compiled IR shape `policies.constraints.budget` are deprecated and will be removed in Cambium 1.0. The runner now emits a one-time stderr warning when this shape is encountered. Migrate to the `budget` primitive:

  ```ruby
  # Before (deprecated):
  constrain :budget, max_tool_calls: 10, max_tokens: 5000, max_duration: "5m"

  # After:
  budget per_run: { max_calls: 10, max_tokens: 5000, max_duration: "5m" }
  ```

- **`registerAppCorrectors` (Road to 1.0, Gate 2).** The `registerAppCorrectors` module-global remains deprecated — the runner has emitted a one-time stderr warning since the per-run corrector registry landed (RED-299), and 0.9 formalizes it in the `COMPATIBILITY.md` deprecation register. Migrate to `RunGenOptions.correctors` in `runGen` calls (per-`runGen`, no module-global state). Removal is scheduled for Cambium 1.0. No code change in this release.

### Upgrade from 0.8.1

Four mechanical renames and one default flip. Everything else in 0.9 is additive.

1. **DSL renames** — old names now raise. `write_memory_via` → `writes_memory_via`; in `fan_out` blocks, `prewarm_cache` → `prewarm` and `pass_context` → `context`; inside `branch_on`, `on :value do` → `match :value do` (the gen-level trigger `on` is unchanged).
2. **Exec sandboxing** — `security exec: { allowed: true }` and `runtime: :native` are now compile errors. Move to `{ runtime: :wasm }` (recommended) or, if you genuinely need unsandboxed native, the explicit `{ unsafe_native: true }` — which stays loud (`tool.exec.unsandboxed` trace step + per-run stderr warning) and can be prohibited org-wide with `CAMBIUM_STRICT_EXEC=1`.
3. **Budgets** — `constrain :budget, …` still works but now warns. Move to `budget per_run: { max_calls:, max_tokens:, max_duration: }`; it is removed at 1.0.
4. **Library consumers** — if you read fields off the exported `IR` type, that is now a compile error. Obtain the IR via `JSON.parse(irText)` or `RunGenResult.ir`. The IR *JSON shape* is unchanged and remains a promised, additive-only surface.
5. **Custom providers** — drop the `surfaceErrorBody` flag if you passed it to `openaiCompatible` / `anthropicCompatible`; redacted body surfacing is now always on.

Recompiled IR is byte-identical to 0.8.1 for any gen or pipeline that doesn't use the renamed keywords.

## [0.8.1] — 2026-06-28 — The Provider Horizon

Parity closes: engine-mode custom providers land with the same guards, scaffolding, and LSP support as app-mode. A community contribution cuts fan-out input costs by more than half, and a security patch rolls undici forward past four advisories.

### Added

- **Engine-mode custom providers via `<prefix>.provider.ts` flat siblings (RED-424).** `runGen` now loads `*.provider.ts` siblings from the engine directory (new `loadFromEngineDir` path in `ProviderRegistry`), enabling `model "myprovider:..."` in engine-mode hosts without an `app/` tree. Only files named exactly `<prefix>.provider.ts` are loaded — non-provider siblings (`schemas.ts`, `index.ts`, etc.) are ignored, closing a file-confusion gap in `loadFromDir`. The same security guards apply: basename regex, realpath escape check, name/filename agreement, dual-method check. Precedence: builtin < app < engine < test-injected. `cambium new provider` scaffolds engine-mode providers, `cambium lint` validates them, and the VS Code LSP resolves their model-id prefixes for hover/goto/completion.
- **Anthropic user-prompt-prefix caching for grounded fan-out gens (PR #18, contrib by kennethsqe).** When a gen has `grounded_in` set and the shared user-prompt payload (DOCUMENT + non-primary context + `OUTPUT_JSON_TEMPLATE`) clears Anthropic's cache floor, `handleGenerate` splits the prompt into a cacheable prefix block and a per-call instruction; the Anthropic provider emits the prefix as a separate text block with `cache_control: ephemeral`. In a fan-out sharing the same grounded document, branch 1 writes the cache and branches 2..N read it — estimated 55–65% input-cost reduction on large fan-out shapes. Non-grounded gens, gens below the cache floor, and non-Anthropic providers receive the byte-identical single-string prompt as before (the runner flattens upstream for providers that don't declare `supportsPromptCacheControl`). The agentic `generateWithTools` path is intentionally unchanged. **Migration note (AUD-002):** grounded Anthropic gens whose shared payload clears `MIN_CACHE_PREFIX_CHARS` (~4 KB) now place the document/context block *before* the per-call instruction in the Anthropic user message (prefix-first ordering required by Anthropic's caching contract). This aligns with Anthropic's "put longform data before the query" guidance and is neutral-to-beneficial for output quality. Under `--mock` (and therefore in golden tests) output is unchanged — the runner flattens to the legacy instruction-first layout, so committed snapshots still pass. The reorder is visible **only against live Anthropic** above the floor and may shift model output for prompts tuned pre-0.8.1; if you pin live output, re-capture and commit the new baseline per `P - Golden Tests` §Step 4 (`cambium run … --mock` is *not* sufficient — these snapshots come from live runs).

### Security

- **undici 8.1.0 → 8.5.0 (CVE-2026-6734 + 3 advisories).** Closes the SOCKS5 connection-pool reuse cross-origin request leak (CVE-2026-6734, GHSA-cxrh-j4jr-qwg3) plus three further advisories including a cumulative-fragment DoS regression specific to 8.1.0. undici backs the runner's SSRF guard (`network-guard.ts`); the `Agent`/`fetch`/`buildConnector` API is unchanged across the minor. 8.5.0 published 2026-06-15, clear of the 7-day age gate; no allowlist needed.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.8.1`.

## [0.8.0] — 2026-06-15 — The Surface Wave

The on-ramp release: declare a gen's output schema in one file, fall over across providers, and pin output with golden regression tests — plus a pipeline correctness fix.

### Added

- **Schema as build artifact (RED-419).** A `returns do … end` field-declaration block declares a gen's output schema in Ruby — closed vocabulary (`String`/`Integer`/`Float`/`Boolean`, arrays, nested objects, array-of-object, `enum:` on `String`, `optional:`, `description:`) — compiled to a Draft-07 JSON Schema inline in the IR plus an auto-generated `src/contracts.generated.ts` (TypeBox + inferred TS types) behind a sentinel-guarded code-gen path (the compiler refuses to overwrite any file lacking the generated-file header). `cambium new agent` now scaffolds the block by default; `returns :Symbol` (hand-written TypeBox in `contracts.ts`) remains supported as the escape hatch.
- **Multi-provider fallback (RED-421).** `model "anthropic:…", "bedrock:…"` accepts an ordered fallback list (varargs). On a *transient* failure of the primary — connection-level errors (surfaced as a typed `ProviderConnectionError`) or HTTP 5xx / 429 / 408 / 425 — the runner walks the chain in order through the per-run `ProviderRegistry`; deterministic 4xx and untyped custom-provider errors fail fast (no fan-out). Adds the additive `model.fallbacks` IR field and a new `ModelFallback` trace step.
- **Golden regression tests are public API (RED-140).** `goldenTest` and the field normalizers (`stripCitations`, `normalizeNumbers`, `normalizeStrings`, `normalizeDates`) are now exported from `@redwood-labs/cambium-runner`. `cambium new agent` scaffolds a golden regression test (fixture + committed snapshot, deterministic via `--mock`).

### Fixed

- **`pass_context` now reaches operators nested inside `branch_on` / `fan_out` (Pipeline).** A `fan_out` nested in a `branch_on` block silently dropped its `pass_context` fields — the pipeline returned `ok` but the nested branch received no upstream context, degrading output with zero signal. The prior-operator inference now threads a running output through operator dispatch instead of an id-search against the top-level operator list.
- **Reconciled the CLI → runner dependency pin** (the `@redwood-labs/cambium` root declared `@redwood-labs/cambium-runner@0.7.1` while the runner shipped `0.7.2`).

## [0.7.2] — 2026-06-08

Patch release. Four fixes surfaced by engine-mode dogfood (`cambium-lnd` v0 on runner 0.6.0→0.7.0) plus a socket.dev hardening item.

### Added

- **`RunGenOptions.persistRun?: boolean` — opt-in run artifact persistence (RED-420 Issue 5).** When `true`, `runGen` writes `runs/<id>/{ir,trace,output}.json` to disk before returning — the same layout the CLI and `cambium inspect` already consume. Defaults to `false`; existing library callers are unaffected. Write failures push a `PersistRunFailed` trace step and never fail the run (same stance as log-sink failures). Eliminates the boilerplate every engine-mode library host was reimplementing to get observable runs.
- **Pre-publish dist/source parity check (`[1.5/6]` in `scripts/pre-publish-check.mjs`).** A new step between pack and install extraction extracts the named exports from four critical `.ts` source files (`field_values`, `network-guard`, `registry`, `wasm`) and verifies each appears in the corresponding `.js` dist file. Catches the 0.6.0 class of divergence where a source fix is present but the committed dist was not rebuilt. Covers `export function/const/class`, `export { Name }` re-exports, and `export type` forms.

### Fixed

- **`smol-toml` missing from `cambium-runner` declared dependencies (RED-420 Issue 2).** `smol-toml` was imported in `dist/genfile.js` and `dist/serve/gen-catalog.js` but absent from `packages/cambium-runner/package.json`'s `dependencies`. Hosts installing the runner without separately vendoring `smol-toml` hit `Cannot find module 'smol-toml'` at runtime. Declared at `1.6.1` (already locked in the monorepo).
- **`log :datadog` endpoint is now required — no silent default (socket.dev hardening).** The runner's `DEFAULT_ENDPOINT` constant (`https://http-intake.logs.datadoghq.com/api/v2/logs`) was hardcoded as a runtime fallback, flagged by socket.dev as a potential telemetry signal. Removed. A `log :datadog` destination without an explicit `endpoint:` now throws a clear error at run time. The `cambium new log_profile` scaffolder already generates `endpoint: ENV["DD_LOG_INTAKE_URL"]` — no template change needed for new projects. **Migration for existing users:** add `endpoint: ENV["DD_LOG_INTAKE_URL"]` (or your region's intake URL) to your `:datadog` destination declaration.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.7.2`. No CLI surface removals.

## [0.7.1] — 2026-06-07

Patch release. Fixes `README.md` missing from both published tarballs — both packages declare an explicit `files` allowlist, which overrides npm's default README-always-included behavior. `README.md` added to the `files` array in each `package.json`. No code changes.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.7.1`. `README.md` added to `files` in both `package.json`s.

## [0.7.0] — 2026-06-07

Minor release. Headliners: **grounding verification is end-to-end**, **the security surface is hardened**, and **the inspect viewer grows a replay shortcut**.

0.6.0 introduced `grounded_in verify: :field_values` — cross-checking structured output values against the grounding document. The gap was the repair loop: if a grounding check raised issues that fed a repair, the corrector didn't re-run against the repaired output. That's fixed. Both citation grounding and field-value grounding now re-verify after any repair that passes schema revalidation, emitting dedicated `GroundingCheckAfterRepair` / `GroundingFieldValueCheckAfterRepair` trace steps. Field-values precision also improves: a new `fields:` allowlist limits checks to named top-level keys, and short values (trimmed length < 3) no longer produce false-positive mismatches.

The security story is a full audit pass (2026-06-06): SSRF hardening for IPv4-mapped IPv6 addresses, fail-closed filesystem policy on empty roots, WASM `evalCode` moved off the main event loop (now runs in a Worker thread with a kill timer), AJV input validation wired into every tool dispatch before `impl` resolution, and a `system :symbol` path-traversal guard that was missing despite the same pattern existing at every other symbol→path join site. The `cambium new tool` scaffolder also gains a red-flag scan that spots `child_process`/`eval`/`spawn` and permission-vs-body mismatches before writing the file.

### Added

- **`grounded_in :source, fields: [...]` — field allowlist for `verify: :field_values` (RED-399).** `grounded_in` gains a `fields:` kwarg accepting an array of symbols. When set, only the named top-level keys of the output are cross-checked against the grounding document; all others skip with reason `not in fields allowlist`. Nested keys inside an allowed top-level key are always checked. Compile-time validation: `fields:` requires `verify: :field_values` (otherwise `ArgumentError`), must be non-empty. Emitted as `ir.policies.grounding.fields` (array of strings). Precision improvement riding alongside: leaf values with trimmed length < 3 now skip with reason `too short for reliable match` — the normalization that trims before matching was already applied to the candidate but not to the minimum-length guard, producing false-positive mismatches on short scalars (single-letter codes, small integers). LSP hover gains the `fields:` line for editor parity. Documented in [`P - grounded_in`](docs/GenDSL%20Docs/P%20-%20grounded_in.md).
- **Replay-from-step button in `cambium inspect` (RED-406).** Gen-run nodes that have a recorded output now display a clipboard-copy button that fills with the ready-to-run `cambium replay <run-id> --from-step <type>` command. Client-only — no new server endpoint. When the selected step type appears more than once in the trace and the node isn't the last of that type, a muted note explains that `--from-step` resolves to the last occurrence (replay addresses by type, not node identity). Documented in [`N - Visual Trace Renderer`](docs/GenDSL%20Docs/N%20-%20Visual%20Trace%20Renderer.md).
- **WASM `evalCode` runs in a Worker thread (AUD-003).** `evalCode` previously ran synchronously on the main event loop — under `cambium serve` mode, a long-running WASM execution blocked all concurrent requests for its duration. `execute_code` now spawns a `worker_threads` worker (`exec-substrate/wasm-worker.mjs`) that receives only `{ code, memory, timeout, maxOutputBytes }` (policy objects are intentionally excluded — `ctx.fetch` and filesystem access are unavailable inside the worker). The parent holds a hard-kill timer at `timeout + 500ms`; the main loop is free the entire time. An event-loop-responsiveness canary in the escape test suite catches any regression back to synchronous dispatch.
- **AJV input validation for tool dispatch (AUD-007).** `loadFromDir` now compiles an AJV validator per tool against its `inputSchema` at load time. `handleToolCall` validates the model-supplied input before impl resolution and before `buildToolContext` — the gate sits between `assertAllowed` / `env.budget?.checkBeforeCall` and `buildToolContext`, preserving the existing dispatch order. A malformed `inputSchema` (that fails AJV compilation) emits a stderr `WARNING` and degrades to no-validation for that tool rather than failing the run. `execute_code.tool.json` gains `maxLength: 1_000_000` on the `code` field. The new gate is documented in the CLAUDE.md dispatch-order invariant cluster.

### Fixed

- **Re-verify grounding after repair (RED-398).** After a grounding-fed repair passes schema revalidation, the same grounding corrector now re-runs. Citation grounding emits `GroundingCheckAfterRepair`; field-value grounding emits `GroundingFieldValueCheckAfterRepair`. Both emit `ok: false` when errors persist (the run is accepted, one attempt, greppable by type) and `ok: true` when the repair resolved all mismatches. The `grounding.fields` allowlist from RED-399 is threaded into the field-values re-verify call. Prior behavior: a grounding-issue → repair → schema-revalidation cycle considered the corrector done after schema revalidation passed, never asking whether the grounding conditions were now satisfied. New trace step types documented in [`C - Trace`](docs/GenDSL%20Docs/C%20-%20Trace%20%28observability%29.md); repair-loop semantics in [`C - Repair Loop`](docs/GenDSL%20Docs/C%20-%20Repair%20Loop.md).
- **Musl-aware `sqlite-vec` load failure message for semantic memory (RED-408).** `initSemantic` now wraps `sqliteVec.load` in a `try/catch` and branches on `detectMuslHost()` (an Alpine/musl loader probe). On a musl system the error names the actual problem — `sqlite-vec` ships no musl build — instead of a raw ELF format error that pointed nowhere useful. Testable without module mocking via a `_testOverrides` seam mirroring `testOverrideHandlers`.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.7.0`. No CLI surface removals.
- `CLAUDE.md` "Non-obvious invariants › Tool / action dispatch + egress" documents the new AJV input-validation gate: position in `handleToolCall` (after budget, before `buildToolContext`), the `testOverrideHandlers` carve-out, and the `!valid`-is-the-sole-gate rule.

### Security

- **SSRF: IPv4-mapped IPv6 bypass closed (AUD-001 + AUD-F1).** `isPrivateIp()` previously extracted the embedded IPv4 from `::ffff:*` addresses before checking CIDRs, but `checkHost()`'s synchronous metadata gate did not — under `block_private: false, block_metadata: true`, the IMDS literal `::ffff:a9fe:a9fe` bypassed `METADATA_HOSTNAMES`. Fix: canonicalize at `checkHost` entry so every downstream check (metadata, denylist, private-range, allowlist) sees the embedded v4 form; the per-path extraction at `isPrivateIp` and the post-DNS loop remains as defense-in-depth. 13 regression tests total across the two fix commits pin the `block_private: false` band specifically. Shared `ip-util.ts` with `extractIPv4MappedV6()` is the single source of truth for the pattern.
- **`read_file` fail-closed on empty roots (AUD-002).** An empty `filesystemPolicy.roots` array previously skipped the roots check entirely, allowing unrestricted reads. Now throws a deny-all error. A boot-time `validateToolPermissions` violation also fires when a filesystem-capable tool's policy declares empty roots — earlier, friendlier failure than the runtime throw.
- **Numeric exec-policy bounds re-enforced in TS (AUD-004).** `permissions.ts` now clamps `cpu`, `memory`, `timeout`, and `maxOutputBytes` to the same numeric ranges the Ruby DSL enforces — a hand-crafted IR with out-of-range values can no longer produce unexpected substrate behavior.
- **`system :symbol` path-traversal guard (AUD-005).** `compile.rb` now applies the same `/\A[a-z][a-z0-9_]*\z/` regex to `system:` symbol names that every other symbol→path join site (policy packs, memory pools, grounded_in sources, model aliases, scaffolded tool names) already required. The gap existed because `system:` was added before the guard pattern was established.
- **`cambium new tool` red-flag scan (AUD-006 + follow-up).** The scaffolder now scans the generated TypeScript source before the write confirm for `child_process`/`eval`/`spawn` patterns and for mismatches between declared `permissions` and body calls that imply filesystem access (`readFile`, `writeFile`, `import fs`, `createReadStream`, `createWriteStream`) — surfaces a warning rather than silently writing a file that would fail a security review later.
- **`execute_code` language enum widened to match handler (AUD-F2).** The `inputSchema` enum was `["python", "node"]`; `normalizeLanguage` accepted `python`, `py`, `node`, `js`, `javascript`. AJV validation (AUD-007) would now reject the extras. Enum widened to match the handler; stale handler comment updated.
- **Inspect viewer XSS: `esc()` on enum fields (AUD-009).** `run.kind`, `run.status`, and node `.status` were rendered without HTML-escaping in `cambium inspect`'s viewer. Wrapped in the existing `esc()` helper.

## [0.6.0] — 2026-05-30

Minor release. Headline: **the run is replayable — and legible**. 0.5.0 made multi-gen orchestration first-class; 0.6.0 makes those compound runs **observable and recoverable**. The trace was always append-only — now it's also a re-execution checkpoint (`cambium replay`) *and* a visual artifact (`cambium inspect`). Pipeline traces compound across steps, fan-outs, and branches; before this release that richness sat inert in JSON. Now you can resume a failed pipeline from its last good step without re-paying upstream cost, and you can open the whole execution graph in a browser to see what each node did.

Riding along: a **pluggable provider registry** (custom model backends without forking the runner), a **value-level grounding mode** (`grounded_in verify: :field_values`), a workspace-wide `cambium compile`, and Ruby 3.x hardening that closes the gap RED-377 bit in 0.4.1 — a docker-test gate plus an audit-time compat lint so the EOL-2.x dev interpreter can never again mask an Alpine/Ruby-3.4 break.

### Added

- **`cambium replay <run-id|path>` (RED-312 + RED-385 Phase A/B).** First-class CLI verb to re-execute a prior run's post-Generate tail (validate → repair → correct → grounding → signals) against its candidate `output.json`, **skipping the expensive Generate** (and the agentic tool loop + enrichments). No model/tool call fires unless a downstream repair genuinely needs one. `--edit` opens the candidate in `$EDITOR` (git-commit-style); `--from-step <type>` resumes a gen from a trace step's recorded output. **Pipelines** resume the operator DAG from the first incomplete operator (or `--from-op <id>`), rehydrating `stepResults` from the per-operator outputs now persisted in the trace (Phase A) — `step` + `branch_on` resume fully; a `fan_out` at/after the resume point re-runs all its branches. The new run's trace carries `parent_run_id` (lineage) + `trace.replay` (pipeline); budget meta seeds from the parent so the cap spans the replay chain. Library equivalents: `runGenFromIr({ ir, candidate, fromStep, parentRunId })` / `runPipelineFromIr({ ir, replay: { priorTrace, parentRunId, fromOp } })`. Full design at [`P - cambium replay`](docs/GenDSL%20Docs/P%20-%20cambium%20replay.md).
- **`cambium inspect` — local visual trace renderer (RED-313).** A drop-in, read-only browser UI that reads the same `runs/<id>/` artifacts the CLI already writes — no new data model, no instrumentation, just a different projection of the trace. `cambium inspect` serves a local SPA (default port 3210) listing the workspace's runs; click one to render its execution graph as an SVG, color-coded by step status, with a per-node side panel of full meta + inputs + outputs. Pipeline nesting (`PipelineRun → PipelineStep → PipelineFanOut → sub-gen`) renders natively. `cambium inspect <run-id>` deep-links a run; `cambium inspect <path>` takes a run directory. Engine mode reads `<engineDir>/runs/`. Auto-refresh via fs-watch → SSE so new runs appear live. Ships as static assets inside the published CLI tarball — no build step, no framework dependency. Documented at [`N - Visual Trace Renderer`](docs/GenDSL%20Docs/N%20-%20Visual%20Trace%20Renderer.md).
- **Pluggable provider registry + custom providers (RED-393).** Every model call now resolves its model-id prefix through a per-run `ProviderRegistry` (`packages/cambium-runner/src/providers/`) instead of a hardcoded if/else chain. Built-ins (`anthropic`, `omlx`, `ollama`) register first; app-supplied `app/providers/<name>.ts` (filename = model-id prefix) shadow them. The dispatcher owns the cross-cutting gates (doc-support, `--mock`, fetch-hint, inline tool-call parsing); a provider does only build→fetch→normalize. Author custom backends (Bedrock, Azure OpenAI, Vertex, self-hosted gateways) with the `openaiCompatible` / `anthropicCompatible` factories (Tier 1) or `defineProvider` (Tier 2) — all exported from `@redwood-labs/cambium-runner`, **zero new dependencies**. App-root anchoring for `app/providers/` discovery is single-sourced on `ir.entry.source` (the run-from-anywhere invariant), with `provider-app-root.e2e.test.ts` guarding the divergent-cwd case. **`cambium new provider <Name>`** scaffolds an `app/providers/` file from the `openaiCompatible` template — the `validateProviderBaseUrl` SSRF guard is pre-wired and the `name` matches the filename — and **`cambium lint`** validates every provider file (basename regex, `export default`, name/filename agreement) before the first model dispatch. See [`N - Model Identifiers`](docs/GenDSL%20Docs/N%20-%20Model%20Identifiers.md) § Custom providers.
- **`grounded_in :source, verify: :field_values` — value-level grounding (RED-392).** Generalizes `grounded_in` from a citation-only primitive into a family of verification modes. The new `field_values` corrector (`packages/cambium-runner/src/correctors/field_values.ts`) cross-checks each structured output field's value against the grounding document via a deterministic normalized-substring match, auto-invoked by `grounded_in verify: :field_values`. Mismatches surface as severity-error issues that feed the existing repair loop. Known v1 precision limitations (false-pass on very short values; no per-field allowlist) are documented in [`P - grounded_in`](docs/GenDSL%20Docs/P%20-%20grounded_in.md) and tracked for a follow-up.
- **`cambium compile` with no file argument — recompile the whole workspace (RED-407).** Changing a workspace-level input (a model alias in `app/config/models.rb`, a memory policy, a shared schema) invalidates every committed `<gen>.ir.json` at once. A bare `cambium compile` now enumerates and recompiles every gen + pipeline in the workspace (from `[exports.gens]` / `[exports.pipelines]` when present, else by scanning `app/gens/` + `app/pipelines/`; engine mode scans `cambium.engine.json` siblings). Engine mode writes each `<base>.ir.json`; app mode validates only (no cruft) unless `--out-dir` / `--write` materializes them. Compiles all-then-reports, exiting non-zero if any file failed. `cambium compile <file>` is unchanged.
- **Ruby 3.x test coverage — pre-publish docker gate (RED-378).** `node scripts/test-on-ruby.mjs [--ruby-version 3.4]` builds a `ruby:<v>-alpine` + Node image and runs `npm ci && npm test` inside it against a clean `git archive HEAD` (no host `node_modules` contamination), reproducing the Alpine/Ruby-3.4 deploy target that RED-377 bit but the EOL-2.x dev interpreter masked. Wired as gated step `[7/7]` in `pre-publish-check.mjs`. (Semantic-memory tests skip under it because `sqlite-vec` ships no musl build — an optional native dep, not a Ruby issue; tracked separately.)
- **Ruby 3.x compat lint — audit-time guard (RED-379).** `scripts/check-ruby-compat.mjs` (`npm run audit:ruby-compat`, folded into `npm run audit:all` and the pre-publish gate) sweeps `ruby/**` for a closed enum of removed-in-3.x patterns: `Proc.new` implicit-block capture (the RED-377 bug — Ruby 3.0), `Kernel#open` URL fetching (3.0), `Object#=~` on non-string receivers (3.2), and the taint mechanism (3.2). Cheap audit-time complement to RED-378's run-it-for-real docker test — defense in depth. The pattern list is closed-enum on purpose; extending it is a deliberate edit, not regex sprawl. Not Rubocop (that's a gem, which would violate the stdlib-only stance).

### Fixed

- **Piped stdin dropped for explicit `--arg -` (RED-397).** `cambium run <gen> --arg -` (the conventional "read from stdin" form) silently discarded piped input. Now forwarded correctly.
- **Retro-memory agents work outside the monorepo (RED-380).** `retro-agent.ts` resolved its `cli/cambium.mjs` spawn target relative to `process.cwd()`, so retro-memory writes only worked when cwd happened to be the Cambium monorepo root. Now resolved relative to the module's own location (`import.meta.url`) with a precedence chain — same family as 0.4.1's `cambium serve` fix.
- **Sub-gen tool discovery from external workspaces (RED-391).** Pipeline sub-gen dispatch now propagates the resolved `workspaceDir` into each sub-gen's `runGen` call, so `app/tools/` (and the other `app/<type>/` plugin surfaces) discover from the gen's own workspace rather than `process.cwd()` — the same source-anchored invariant RED-393 later closed for providers.
- **Ruby stdlib-only compliance: drop `require 'base64'`.** Replaced with core `Array#pack('m0')` to keep the Ruby surface within the stdlib allowlist (`json` + `digest` only) enforced by `scripts/check-ruby-deps.mjs`.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.6.0`. No CLI surface removals.
- **VS Code extension `cambium-syntax`** bumps to `0.7.1` (independent versioning) — grammar + LSP-hover touch-ups for the `field_values` verify mode, plus model-id **provider-prefix completion / hover / go-to-definition** inside `model "<prefix>:..."` and `embed: "<prefix>:..."` literals (RED-401). The LSP now scans `app/providers/*.ts` and offers framework built-ins (`anthropic` / `omlx` / `ollama`) + discovered app providers as prefix completions; hovering a prefix shows its origin; go-to-def on an app-provider prefix jumps to the file. Completes the `app/providers/` meta-tooling parity alongside the `cambium new provider` scaffolder + lint pass.
- `CLAUDE.md` "CLI commands" gains the `cambium replay`, `cambium inspect`, and bare `cambium compile` rows; "Key concepts" gains the `field_values` corrector note and the `grounded_in verify: :field_values` line; "Development" gains the provider-dispatch + Ruby-3.x-gate notes; project-structure tree adds `app/providers/` and the runner `inspect/` + `providers/` source trees.
- `docs/GenDSL Docs/` adds [`P - cambium replay`](docs/GenDSL%20Docs/P%20-%20cambium%20replay.md) and [`N - Visual Trace Renderer`](docs/GenDSL%20Docs/N%20-%20Visual%20Trace%20Renderer.md); `N - Model Identifiers` gains a Custom providers section; `P - grounded_in` documents `verify: :field_values`; `C - Trace` gains the `GroundingFieldValueCheck` row and the replay-lineage fields.
- `README.md` Key features + project-structure tree updated for `cambium inspect`, custom providers, and the runner source layout.

### Security

- **`cambium inspect` is localhost-only and read-only.** No auth, no hosted/multi-user mode, no write surface — running it in a shared environment requires an SSH port-forward, not built-in auth. The server only reads `runs/` artifacts and serves static assets; cambium-security review findings on the inspect server (path handling on the run-id lookup) were addressed before merge.
- **Provider registry preserves all RED-137 dispatch invariants.** Custom providers do only build→fetch→normalize; the dispatcher retains ownership of the egress guard, `--mock` gate, and tool-call parsing. A provider that issued raw `globalThis.fetch` would bypass the SSRF guard — cambium-security review confirmed the built-ins and the factory surface route network access through the dispatcher's fetch path.

## [0.5.0] — 2026-05-20

Minor release. Headline: **the orchestration layer**. `Pipeline` is now a first-class Cambium primitive — a declarative DSL for composing sub-gens via `step` (sequential), `fan_out` (parallel branches with concurrency / threshold / failure modes), and `branch_on :signal` (deterministic conditional routing). Rollup IR / trace / budget owned by the framework. Load-bearing invariant: **zero inference at the orchestration layer** — the DSL compiles to a deterministic IR DAG; LLM calls happen only inside sub-gens. Multi-gen pipelines used to require a `.mjs` driver gluing `runGen` calls together; this release replaces that pattern with a typed, traced, budget-capped primitive that's a peer to `enrich` / `compound` / `cron` / `log` / `memory` in scope and stance.

Also lands five real-world bug fixes surfaced from the PixelWorlds dogfood (the first external downstream app on the orchestration layer), a `grounded_in` ergonomics expansion (the `from:` kwarg loads file contents into the gen IR at compile time), and a Cambium-on-Cambium CI Review pipeline that you can wire into GitHub Actions today to review your own PRs.

### Added

- **`Pipeline` primitive (RED-374 / RED-381).** New top-level DSL class for multi-gen composition. Three operators: `step` (sequential), `fan_out` (parallel; concurrency cap, `require :all | :at_least, N` threshold, `on_branch_failure :continue | :fail_fast`, `pass_context`, homogeneous-fan-out sugar), `branch_on :signal` (deterministic conditional routing; explicit `default do ... end` required in v1). Class-level declarations: `input :name, schema: X`, `output do ... end` (composition), `bind_defaults :explicit | :pass_through`, `budget tokens: N, tool_calls: N` (pipeline-level cap, ceiling-not-quota semantics), `security :pack_name` (inherits into sub-gens with per-slot override), `memory :slot, strategy: :sym` (pipeline-shared scratchpad, see below). 1:1 stance: one class, one method, one operator chain. File location `app/pipelines/<name>.pipeline.rb`. Compile-time validation: bind() refs against input slots + step schemas, branch_on exhaustiveness, branch_on signals must be `bind(:step).field` refs, file basename regex `/^[a-z][a-z0-9_]*$/`, 1:1 enforcement. Trace shape: `PipelineRun` wraps `PipelineStep` / `PipelineFanOut` / `PipelineBranchOn` entries with nested sub-gen traces; `PipelineBudgetExceeded` step type for cap trips. Full design + 20+ load-bearing decisions documented at [`docs/GenDSL Docs/N - Orchestration Layer.md`](docs/GenDSL%20Docs/N%20-%20Orchestration%20Layer.md).
- **Pipeline-shared memory scope `:pipeline_run` (RED-381 Phase E).** New scope keyword alongside `:session` / `:global` / `:schedule` / `<pool_name>`. Pipeline declares the slot with strategy/embed/keyed_by/retain (authoritative); sub-gens opt in via `memory :name, scope: :pipeline_run` carrying reader knobs only (`size`, `top_k`). Bucket lives at `<runsRoot>/memory/pipeline_run/<pipelineRunId>/<name>.sqlite` — all sub-gens of one pipeline run see the same bucket; sub-gens of different pipeline runs see different buckets. Direct `cambium run` of a `:pipeline_run`-scoped gen (outside a pipeline) errors clearly at plan time — silent writes to an unkeyed bucket would be the worst failure mode.
- **`[exports.pipelines]` Genfile section + per-pipeline `cambium serve` endpoints (RED-381 Phase F.3).** Parallel to `[exports.gens]`. Names MUST be unique across the union — duplicates raise at boot. File-extension check (`.cmb.rb` for gens, `.pipeline.rb` for pipelines) enforced. The `/v1/run` wire format's `gen` field carries the catalog name regardless of kind; the server routes by `ir.kind` to either `runGenFromIr` or `runPipelineFromIr`. `/v1/healthz` lists both gen + pipeline names in the catalog response.
- **`cron` + `log` on Pipeline classes (RED-381 Phase F.1+F.2).** Declared on a `Pipeline` class fires the whole pipeline on schedule. `cambium schedule list / compile` walks `.pipeline.rb` files alongside `.cmb.rb`. `--fired-by schedule:<id>` validates against pipeline IR at startup. `log :stdout` (and the other built-in destinations) emits run-level events through the existing `buildRunLogEvent` plumbing — same `<snake_class>.<method>.<event>` vocabulary gens use (`complete`, `failed`, with `reason: budget_exceeded | validation_failed | error`).
- **`cambium new pipeline <Name>` scaffolder (RED-381 Phase G).** Emits `app/pipelines/<snake>.pipeline.rb` with input + step + fan_out/branch_on/output examples commented out, plus a vitest stub under `tests/`. `cambium lint` walks `app/pipelines/` checking basename regex, Pipeline inheritance, 1:1 stance, input schema resolution. VS Code extension `cambium-syntax@0.7.0`: `.pipeline.rb` registered, syntax highlighting + LSP hover for `Pipeline` / `step` / `fan_out` / `branch_on` / `input` / `output` / `bind_defaults` / `bind`, five new snippets (`pipeline`, `pstep`, `fanout`, `branchon`, `poutput`), `app/pipelines/` scanned for `gen:` kwarg completions.
- **`grounded_in :source, from: "<path>"` kwarg (RED-383 v1).** Loads a file at compile time and bakes it into `ir.context[<source>]`. `.pdf` → `base64_pdf` envelope (consumed by Anthropic native PDF blocks + the extracted-text fallback for other providers). `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` → `base64_image` envelope. Everything else → plain string. Path resolution: relative paths anchor to the gen file's directory (not cwd); absolute paths pass through. CLI `--arg` still wins at runtime — `from:` is a default, not a lock. Closes the canonical "ground in this PDF on disk" friction without forcing the operator to thread the file through `--arg` every invocation. URL fetching + magic-byte sniffing defer to RED-383 v2.
- **Cambium CI Review pipeline (real POC, not a fixture).** `packages/cambium/app/pipelines/cambium_ci_review.pipeline.rb` — a real two-stage pipeline that reviews Cambium PRs. Stage 1 (`CambiumDiffAnalyzer`) classifies the diff into structured Cambium-flavored labels: touched subsystems (ruby_dsl, ts_runner, tool_dispatch, exec_substrate, memory, ...), risk categories (new_dsl_primitive, new_ir_field, tool_dispatch_change, wire_format_change, ...), magnitude, key excerpts. Stage 2 (`CambiumPrReviewer`) reasons from the structured analysis (it doesn't re-read the diff) and produces a typed `CambiumCiReview` with severity-tagged concerns + verdict. The reviewer's system prompt is Cambium-aware — it references CLAUDE.md's "Non-obvious invariants" clusters explicitly, knows when to flag missing-doc-on-new-primitive as `blocking`, knows the `:native` exec substrate is a fig-leaf, knows the v1 wire format is locked. Schemas in `src/contracts.ts`; gens + system prompts ship alongside.
- **Forgejo Actions workflow for CI Review (`.forgejo/workflows/ci-review.yml`).** Wires the `cambium_ci_review` pipeline into every PR: checks out PR head, computes diff against base, runs the pipeline, posts the typed review (verdict + grouped concerns) as a PR comment via the Forgejo/GitHub-compatible `/repos/{owner}/{repo}/issues/{N}/comments` API. The pipeline's gens use `model :default` (= `omlx:Qwen3.5-27B-4bit` per `app/config/models.rb`), so the workflow needs a LAN-reachable oMLX endpoint — configured via the `CAMBIUM_OMLX_BASEURL` repo secret. Pre-run probe of `/v1/models`; falls back to `--mock` if the secret is unset or the endpoint is unreachable, so the workflow stays green on first install. Lives under `.forgejo/workflows/` rather than `.github/workflows/` because real-LLM mode depends on local-network inference; public GitHub runners can't reach the LAN.

### Fixed

- **Pipeline run from external `[package]` workspaces (RED-381 followup).** Three drifts surfaced building PixelWorlds: (a) sub-gen `compile.rb` lookup was anchored to `process.cwd()` — broke from any workspace outside the Cambium repo. Fix: `compileRb` option threaded through the dispatch context; CLI + serve pass their resolved paths; library callers without an explicit path get a best-effort `resolveDefaultCompileRb()` that tries `createRequire('@redwood-labs/cambium/package.json')` first, then falls back to an in-tree dev resolution. (b) App correctors weren't auto-loaded in the pipeline runtime — sub-gens declaring `corrects :foo` for any non-builtin threw "Unknown corrector" at runtime. Fix: load app correctors at the top of `runPipelineFromIr`, pass through to every sub-gen's `runGen` call. (c) `CAMBIUM_OMLX_BASEURL` with a trailing `/v1` (the form LM Studio docs) produced doubled-path 404s. Fix: `normalizeOmlxBaseUrl()` strips trailing `/v1` with a one-time stderr nudge.
- **Multi-bind pipeline prompt rendering (RED-382).** The pipeline runner spread bindings into `subIr.context` cleanly, but the prompt-build path silently dropped them — only `*_enriched` keys (the enrich primitive's convention) made it into the prompt, and `getGroundingDocument()` returned `''` for any non-string value. Symptom: SceneComposer hallucinating prompts unrelated to its rolled axes. Fix: (a) `getGroundingDocument` now JSON-serializes non-string values (typed envelopes preserved for the documents path); (b) new `appendNonPrimaryContextSections` helper iterates every key in `ir.context`, emitting each as a `<KEY>:` block. `*_enriched` keys keep their `<KEY>_ANALYSIS:` legacy label for back-compat.
- **`guardedFetch` hang on multi-MB responses (RED-137 followup).** The undici dispatcher was being closed in `finally` BEFORE callers could consume the response body — orphaned the stream silently. Small responses (~KB) survived via TCP receive buffer; multi-MB responses (PDF / image / multi-MB JSON downloads) hit a closed dispatcher mid-read and the returned Promise never resolved nor kept the event loop alive. Symptom: host process exits cleanly with "Detected unsettled top-level await" (Node 23+) or hangs indefinitely (Node 22). Fix: fully read the body via `arrayBuffer()` before the `finally` closes the dispatcher; return a fresh Response with the buffered bytes. Discovered via PixelWorlds's ComfyUI render action downloading a 1.4 MB PNG through `ctx.fetch`.
- **Two pre-existing schema-validation test failures (RED-373 fallout).** Temp-dir fixture tests in `compile_schema_validation.test.ts` and `cambium_compile_subcommand.test.ts` used flat layouts that didn't trigger post-RED-373 source-anchored schema discovery. Fix: write a sibling `schemas.ts` (engine-sibling discovery) into the temp dir so the validation arm runs honestly.

### Changed

- **`grounded_in` strict pre-flight check (migration note).** A gen declaring `grounded_in :source` that's invoked with missing/empty `ir.context.<source>` now hard-fails at `runGen` entry with a `GroundingMissing` trace step — BEFORE any LLM dispatch. Pre-0.5.0, `getGroundingDocument` returned `''` silently and the model produced output hallucinated from the schema shape alone (with `require_citations: false`) or failed at the citation-verification step (with `require_citations: true`). The new behavior is strictly better: empty context never reaches the model. **What might break:** gens that previously relied on the silent-empty behavior to "skip" grounding at runtime. The fix is to either (a) provide a real value (recommended — `from:` makes this one line now) or (b) drop the `grounded_in` declaration. Mock-mode (`CAMBIUM_ALLOW_MOCK=1`) skips the pre-flight check so framework tests with empty mock contexts continue to work.
- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.5.0`. No CLI surface removals.
- **VS Code extension `cambium-syntax`** bumps to `0.7.0` (independent versioning).
- `CLAUDE.md` "Key concepts" gains a `Pipeline` bullet; project-structure tree adds `app/pipelines/`; `cambium new ... |pipeline` added to CLI commands; new "Pipeline orchestration runtime" non-obvious-invariants cluster (9 bullets) with a naming-note callout disambiguating from the pre-existing "Pipeline structure + compile-time enforcement" cluster (which is about gen-side correctors/repair, not the orchestration-layer `Pipeline` primitive).
- `docs/GenDSL Docs/` adds [`N - Orchestration Layer.md`](docs/GenDSL%20Docs/N%20-%20Orchestration%20Layer.md). `C - IR` extends with a "Pipeline IR fields" section; `C - Trace` gains five new step-type rows; `C - Serve Mode` updates the lifecycle for the kind-based dispatch; `P - Memory` adds `:pipeline_run` to the scope list; `P - cron` / `P - log` / `P - grounded_in` gain cross-refs + `from:` documentation.
- `README.md` Key features gains an "Orchestration layer" bullet.

### Security

- **Pipeline `method:` shell-injection guard (RED-381 followup).** The three `execSync` sites in `pipeline.ts` that spawn `ruby compile.rb` previously interpolated the `method` value without quoting or regex validation. The IR is `any`-typed and accepted from external callers via `runPipelineFromIr({ ir })`; a hand-crafted IR with `method: "analyze; rm -rf"` would have executed arbitrary shell. Fix: `assertSafeMethodName` enforces `/^[a-z][a-z0-9_]*$/` (same regex pack names, memory pools, app correctors, grounded_in sources, and model aliases already use) before every `execSync`. Belt-and-suspenders: `method` is also quoted at each shell-string interpolation site.
- **`grounded_in` strict pre-flight as a hardening measure.** See "Changed" above — the previous silent-empty behavior was a latent footgun (gens that thought they were grounded weren't); the new hard-fail is observably stricter but eliminates the silent-hallucination class.

## [0.4.1] — 2026-05-13

Patch release. Three urgent fixes for downstream users on npm-installed Cambium + modern Ruby, surfaced an hour after 0.4.0 shipped:

### Fixed

- **`cambium serve` can now locate `compile.rb` when installed from npm (RED-376).** The default compile-script path was computed as 4-levels-up from `packages/cambium-runner/{src,dist}/serve/serve.{ts,js}` — the workspace root in the monorepo, but `node_modules/` once installed. First `/v1/run` request blew up with ENOENT on `node_modules/ruby/cambium/compile.rb`. Fix layered three ways (highest precedence first): new `compileRb` option on `RunServeOptions`, `CAMBIUM_COMPILE_RB` env-var escape hatch, monorepo-relative fallback for in-tree tests. `cli/serve.mjs` computes the path relative to `import.meta.url` and threads it through. The CLI package definitionally ships its own `ruby/` directory next to `cli/`, so the resolution works regardless of where npm hoists. Mirrors `cli/cambium.mjs`'s pattern; see [`C - Serve Mode.md`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md) § "Locating `compile.rb`".
- **`generate` DSL works on Ruby 3.0+ (RED-377).** `ruby/cambium/runtime.rb` used `Proc.new` (no explicit block arg) to capture the calling block — implicit-block-capture was Ruby-2.7-deprecated and Ruby-3.0-removed. Alpine ships Ruby 3.4; any `cambium serve` running in a modern container hit `ArgumentError: tried to create Proc object without a block` on the first gen using block-form `generate`. Switched to the standard `&block` parameter pattern already used by `enrich` and `on` in the same file. No behavior change on Ruby 2.x; restores compilation on Ruby 3.x. Local-dev Ruby 2.6.10 masked the bug; CI doesn't yet exercise Ruby 3.x (filed as follow-up).
- **`--mock` now honors `mode :agentic` (RED-375).** The single-shot text path (`generateText`) gated on `CAMBIUM_ALLOW_MOCK` before any provider fetch; the agentic tool-calling path (`generateWithTools`) had no such gate and went straight to the provider, so `cambium run --mock` on any `mode :agentic` gen either hit a real LLM (Ollama/oMLX if reachable) or hard-errored on missing `ANTHROPIC_API_KEY`. `--mock` was a lie there. Added the same gate at the top of `generateWithTools`: return one turn of `mockGenerate(...)` with an empty `tool_calls` array, which terminates the agentic loop after one turn with the mock content as the final answer. Same semantic as the non-agentic mock path. `runner_mock_smoke.test.ts` now covers `data_analyst` (the first in-tree `mode :agentic` gen) under `--mock`. Extends the parallel-gap note in [`N - App Mode vs Engine Mode (RED-220)`](docs/GenDSL%20Docs/N%20-%20App%20Mode%20vs%20Engine%20Mode%20%28RED-220%29.md) item 4.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.4.1`. No CLI surface changes; new `compileRb` option on `RunServeOptions` is additive.

## [0.4.0] — 2026-05-13

Minor release. Headline: **serve mode + first-party Python client**. Cambium can now run as a long-lived HTTP server (`cambium serve`) hosting every gen in a workspace, and a `pip install cambium-client` Python package talks to it natively with one sync+async `CambiumClient` API. The migration target — a FastAPI service swapping its subprocess wrapper for the client with one import change and calling warm Cambium on the request path — is now real.

Also lands three smaller follow-ups: profile-driven model selection in `models.rb`, file-based enrichment for PDFs, and a compile-time contracts-search fix that surfaced during the PyPI publish-validation smoke.

### Added

- **`cambium serve --workspace <path> --bind <uri>` (RED-360).** Long-lived HTTP server hosting every gen in a workspace. The transport for non-Node hosts (FastAPI, Django, Go, Elixir, anything that speaks HTTP + JSON). v1 wire format locked: `POST /v1/run`, `GET /v1/healthz`. Closed 11-kind `error.kind` enum (`unknown_gen`, `unknown_method`, `input_invalid`, `validation_failed`, `budget_exhausted`, `tool_dispatch_failed`, `runner_error`, `timeout`, `overloaded`, `booting`, `not_found`) with HTTP status mapping. `run_id` always present on the response (`null` on pre-dispatch errors). Three operational flags: `--max-inflight` (overloaded 503), `--run-timeout` (timeout 504), `--shutdown-timeout` (bounded drain with force-close on deadline). `--allow-remote` opt-in for non-loopback tcp:// binds; loopback-only by default. Bind URIs: `tcp://`, `unix://`, `pipe://` (Windows named pipes). Boot-time pre-compile of every (gen × method) means the server fails fast if any gen has a Ruby-side syntax error — half-loaded servers are not a state v1 allows. Full design at [`docs/GenDSL Docs/C - Serve Mode.md`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md).
- **`cambium-client` Python package (RED-361, published to PyPI as `cambium-client@0.1.0`).** First-party client for `cambium serve`. Sync + async on one `CambiumClient` (`run`, `run_async`, `healthz`, `healthz_async`), shared `httpx` connection pool, context-manager protocol both ways. One exception subclass per wire `error.kind` (`UnknownGenError`, `CambiumTimeoutError`, etc.). Connection failures re-raised as `CambiumConnectionError`. Back-compat aliases (`CambiumNotFoundError = CambiumConnectionError`, `CambiumRunError = RunnerError`) preserve existing subprocess-wrapper naming. TCP + UDS transports in v1; `pipe://` raises `NotImplementedError` (v1.1 follow-up). `py.typed` PEP-561 marker so mypy/pyright work for callers. `pre_publish_check.py` script gates publishing on a clean wheel install in a fresh venv.
- **`compile.rb` polymorphic on `--method` (RED-360).** Bare-mode (no `--method`) emits a `{method → IR}` map for every public user method on the GenModel; `--method X` still emits a single IR. `cambium compile <file>` defaults to the bare form. Existing `cambium run` (always passes `--method`) and engine-mode build steps unchanged. This is what serve-mode boot consumes — one Ruby invocation per gen catalogs every (method, IR) pair.
- **`profile :dev / :prod` blocks in `app/config/models.rb` (RED-326).** Workspace aliases (RED-237) now pivot by environment. `profile :dev do default "omlx:..." end` + `profile :prod do default "anthropic:..." end` swap the model literal based on the active profile. Resolution priority: `--profile <name>` CLI flag → `CAMBIUM_PROFILE` env var → profile literally named `:dev` (implicit default) → first declared profile. Aliases outside any profile are globals shared across all profiles. Back-compat: workspaces with no `profile` blocks behave exactly as RED-237. New `--profile <name>` flag on `cambium run` / `cambium compile`. Error-message context now names the active profile + declared profiles list. Full design at [`docs/GenDSL Docs/N - Model Identifiers.md`](docs/GenDSL%20Docs/N%20-%20Model%20Identifiers.md) under "Profile-driven model selection".
- **File-based `enrich` accepting `base64_pdf` envelopes (RED-327).** Closes the asymmetry between `grounded_in` and `enrich`: `grounded_in` has read PDFs natively since RED-323, but `enrich` was passing the raw envelope to the sub-agent. Now the runner routes `base64_pdf` context values through the same `extractDocuments` plumbing `grounded_in` uses — the sub-agent receives `ctx.input` as extracted PDF text. `base64_image` envelopes surface as `EnrichSkipped` with a clear "no extractable text" reason (vision-model sub-agent integration is a documented follow-up). Plain strings/dicts/lists pass through unchanged. New `resolveEnrichmentInput` helper in `enrich.ts` is the dispatch decision; `isDocumentEntry` exported from `documents.ts` so envelope detection lives in one place.

### Fixed

- **`compile.rb` schema validator no longer picks the wrong workspace's contracts.ts via a cwd-relative fallback (RED-373).** Two stacked bugs: the workspace-dir candidate was one level too shallow (`<workspace>/app/src/contracts.ts` instead of `<workspace>/src/contracts.ts`), AND a cwd-relative `packages/cambium/src/contracts.ts` fallback could match the WRONG workspace's contracts when an operator ran `cambium serve --workspace <other>` from a Cambium repo cwd. Fix: walk TWO levels up to the real workspace root, drop the cwd-relative fallback entirely (post-0.3.3 the TS runtime walks up from `ir.entry.source` for contracts, so compile-time validation can rely on the same source-anchored discovery). Surfaced during the RED-361 PyPI publish-validation smoke test (2026-05-13). Benign in the common operator flows — bites only the development scenario where the operator runs the server against an external workspace from their cambium checkout.

### Changed

- **`@redwood-labs/cambium`** and **`@redwood-labs/cambium-runner`** bump to `0.4.0`. No CLI surface removals; the only new commands are `cambium serve` (additive) and `cambium compile` without `--method` (additive — `--method` still works exactly as before).
- `CLAUDE.md` CLI commands list updated for `cambium serve` and the new `cambium compile [--method]` shape. Project-structure tree now includes `packages/cambium-runner/src/serve/` and `packages/cambium-client-python/`.
- `README.md` Key features lists serve mode + links to `cambium-client`.
- `docs/GenDSL Docs/` adds [`C - Serve Mode.md`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md), extends `P - enrich.md` with the document-envelope section, and `N - Model Identifiers.md` with the profile-selection section. Docs map index updated.

### Security

- **Serve mode boundary `parseMemoryKeys` validation (defense in depth).** Wire-format `memory_keys` is validated at the HTTP handler in addition to the existing deep-in-`runGen` `validateSafeSegment` check, so a future refactor of the runGen → runGenFromIr call path can't silently drop the path-traversal protection.
- **`unix://` bind URIs reject `..` segments.** Node's `server.listen(path)` silently normalises `/tmp/../etc/foo` to `/etc/foo` before binding; the bind URI parser rejects any `..` segment so a wrapper script constructing `--bind` URIs from user input can't surprise the operator.
- **Python client subprocess-fixture UDS path enforces macOS `sun_path` limit.** Defensive against an unusually long `TMPDIR` — raises a clear length-exceeded message rather than letting `bind()` fail with an obscure OSError.

## [0.3.3] — 2026-05-07

Patch release. Closes the cross-environment debugging story for downstream
adopters running Cambium in containers, CI, and across machines. Five
small, complementary changes: two fixes to path resolution, one
operator-facing diagnostic, one DX export, and one security guard caught
during the security review of the diagnostic.

### Fixed

- **`Genfile.toml [types].contracts` is now resolved relative to the
  gen's package, not the runner's cwd.** Pre-0.3.3, `runGenFromIr`
  walked up from `process.cwd()` looking for `Genfile.toml`. When a
  Cambium app ran with cwd inside a *different* Cambium workspace
  (host running a downstream tool against another project; container
  with a mismatched cwd), it loaded the wrong workspace's contracts —
  resolving `returnSchemaId` against unrelated schemas, with confusing
  "schema not found" errors. The Genfile lookup now walks up from
  `ir.entry.source` first (the gen file is the source of truth), with
  cwd as a fallback. Mirrors the engine-mode (RED-287) and
  ModelAliases (RED-237) stance — the gen's package is authoritative,
  not the host's cwd. New `findGenfileDir(sourcePath)` in
  `packages/cambium-runner/src/genfile.ts`.
- **Engine detection has a cwd-fallback for cross-env IRs (RED-353).**
  When `ir.entry.source` is an absolute host path that doesn't exist
  at run time (canonical case: IR compiled on the host with
  `/Users/Steve/...` baked in by automated tooling, run in a container
  with a different filesystem layout), `resolveEngineDir(entry.source)`
  returns null and the runner would silently fall through to app
  mode — misrouting engine schema loading and producing a confusing
  "schema not found" error. New `findEngineDirFromCwd(cwd)` in
  `engine-root.ts` is the fallback: walk up from cwd looking for the
  same `cambium.engine.json` sentinel. `runGenFromIr` invokes it only
  when source-based detection fails AND `entry.source` is unreachable
  on disk — source-anchored detection still wins when the path
  exists, so the explicit "engine discovery follows source not cwd"
  property of `engine_mode_e2e` (run-from-anywhere) is preserved
  verbatim. Operator contract: at run time, cwd is the engine dir or
  an ancestor of it. Resolved `engineDir` is also passed explicitly
  to `runGen` so the inner re-detection doesn't undo the cwd
  resolution.

### Added

- **`[cambium] run <id> dir=<abs> trace=<abs>` emitted to stderr at
  run start (RED-330).** The runner used to print the trace path
  *after* the run completed — a run that aborted before completion
  (early validation failure, OOM, killed mid-call) left the operator
  with stderr only and no audit trail. `runGenFromIr` now emits the
  run dir and trace path before any heavy work (memory planning,
  document extraction, schema validation, LLM calls). Every exit
  path leaves a discoverable artifact location on stderr; downstream
  tooling (loop drivers, CI scripts) can grep `[cambium] run` to
  find traces without scanning the FS. Format is single-line
  key=value so it stays parseable. Eager mkdir of the run dir; if
  mkdir fails (FS error, permissions), the line carries a
  `(not yet created)` suffix.
- **`IR` type re-exported from `@redwood-labs/cambium-runner` (RED-354).**
  Consumers can now write `import type { IR } from '@redwood-labs/cambium-runner'`
  instead of `as any`-casting at every call site. The type is still
  a loose alias (`type IR = any`) — sharpening to a structured
  interface is a follow-up; the export gives consumers a stable
  name to import today.
- **`runId?` optional field on `RunGenOptions`.** Library callers
  that want the emitted run dir / trace path to match a value they
  generated can pin the run id. Auto-generated otherwise.

### Security

- **Path-traversal guard on `opts.runId`.** Caught during security
  review of RED-330: `opts.runId` joins into `runs/<runId>/...` for
  the eager mkdir + stderr emit and into per-step trace refs without
  any validation. `node:path.join` silently normalizes `..`, so a
  hostile library caller passing `runId: '../../etc/foo'` would
  resolve outside the intended runs root. The runner now reuses the
  same `SAFE_VALUE_RE` (`/^[a-zA-Z0-9_\-]+$/`, 128-char max) and
  `validateSafeSegment` helper as `--memory-key` and
  `CAMBIUM_SESSION_ID` (RED-215 phase 3). Auto-generated runIds
  (`run_<UTC>_<rand>`) trivially pass; legitimate library callers
  are unaffected. `validateSafeSegment` was promoted from
  module-private to exported so the regex lives in one place.

### Changed

- **`@redwood-labs/cambium`** bumps runner dep pin from `0.3.2` →
  `0.3.3`. No CLI surface changes.
- `CLAUDE.md` documents two new invariants in the "Code-gen +
  path-traversal guards" cluster: the source-anchored Genfile picker
  vs. the validator, and the engine cwd-fallback contract.
- `docs/GenDSL Docs/N - App Mode vs Engine Mode (RED-220).md` item 6
  (engine-mode runtime catch-up) documents the cross-env fallback
  and the operator contract.
- `packages/cambium-runner/README.md` options block lists the new
  `runId` field; type re-export list includes `IR`.

### Closes

- **RED-353** — IR compiler emits absolute paths, breaking
  cross-environment portability. Fixed at the runner side via the
  cwd-fallback (deliberate scope: keep the IR shape stable; the
  in-process "run from anywhere" pattern in engine_mode_e2e
  required preserving the absolute-path-when-reachable behavior).
- **RED-330** — Trace path discoverability for early-abort runs.
- **RED-354** — Runner package doesn't export IR type.

### Upgrade from 0.3.2

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

No breaking changes for the common case (in-tree gens where cwd is
the workspace root). Two new invariants worth knowing:

- **Library callers passing `runGen({ runId: '...' })`** must use
  safe path-segment characters (`/^[a-zA-Z0-9_\-]+$/`, max 128 chars).
  Auto-generated runIds trivially pass; only callers that synthesize
  their own runId need to be aware.
- **Cross-env deployments** (Docker, CI, peer-machine): when running
  an IR whose `entry.source` doesn't exist on the executing machine,
  cwd at run time should be the engine dir or workspace root. The
  cwd-fallback walks up from there to find `cambium.engine.json` or
  `Genfile.toml`. Same-host runs (cambium run + execute in one
  process) are unaffected.

## [0.3.2] — 2026-04-25

Patch release. Six adjacent items bundled together: configurable compound
review, real bug fixes in runReview's exception handling, cleaner
thinking-mode suppression, debugger-friendly oMLX errors, provider
base-URL validation, and a notation that 0.3.1 already closed the latent
GroundingCheck dead-code path.

### Fixed

- **`runReview` no longer crashes the host gen on provider failure.**
  runReview is documented as advisory ("review failures should be
  skippable") but pre-0.3.2 a single flaky 30-second API call would
  crash the gen hosting `constrain :compound, strategy: :review`.
  Provider exceptions now produce `{ok: false, meta: { skipped_reason:
  'provider_error', error: <message> }}` and the gen continues to render
  + commit. Trace consumers can branch on `review.ok` to distinguish
  "review ran and found nothing" from "review couldn't run."
- **`runReview` default `max_tokens` raised from 300 → 2000.** 300 was
  too small for any non-trivial review; even a short `{"issues": [...]}`
  envelope with 5–10 items would truncate, silently degrading the
  grounding feedback that flows into repair. The new default fits real
  reviews. Per-gen override available — see Added below.
- **Provider-error ergonomics for oMLX.** Pre-0.3.2 the runner threw
  `oMLX error: HTTP <status>` and `oMLX: missing choices[0].message.content`
  with no upstream body — every provider quirk became a 30-minute
  detective session. Both error paths now include up to 1500 chars of
  the upstream response. Anthropic's path is UNCHANGED — Anthropic 401/403
  bodies can echo credential fragments, so its `HTTP <status>` posture
  from 0.3.0 is preserved.
- **`content || reasoning_content` fallback for OpenAI-compat thinking
  models.** Some Qwen builds leak final output to `reasoning_content`
  rather than `content`. Pre-0.3.2 Cambium failed; now it falls back to
  `reasoning_content` with a stderr warning pointing at `disable_thinking`
  as the cleaner fix. Less correct than fixing the source, but stops a
  silent failure when an unknown thinking-model variant slips past
  auto-detection.

### Added

- **Per-gen review knobs (RED-325 Part 1).** Three optional kwargs on
  `constrain :compound, strategy: :review`:
  - `max_tokens:` — defaults to 2000 (raised from 300)
  - `temperature:` — defaults to 0.1
  - `model:` — defaults to inheriting `ir.model.id`. The high-leverage
    one: a gen running its main call on Sonnet 4.6 can run its review
    on Haiku, cutting review cost ~3-4x without quality loss for
    "internally consistent" checks.
  
  Unknown kwargs raise a clear compile-time error so typos
  (`max_token: 2000`) don't silently fall through to defaults.

- **`disable_thinking` model option (RED-325 Part 3).** Cleaner DSL
  for thinking-mode suppression than the legacy `/no_think` injection:
  
  ```ruby
  model "omlx:Qwen3.5-27B-4bit", disable_thinking: true
  ```
  
  Maps to `chat_template_kwargs.enable_thinking: false` in the request
  body AND injects `/no_think` into both system and user prompts (some
  Qwen builds only respect it in system position). Three signals
  stacked.
  
  **Auto-detection:** if model id matches `/qwen3/i` and the flag isn't
  explicitly set, defaults to `disable_thinking: true` with a one-time
  stderr note. Set `disable_thinking: false` explicitly to opt back into
  thinking.

- **Provider base-URL validator (RED-325 Part 5; absorbs RED-322).**
  `CAMBIUM_*_BASEURL` env vars are validated at first dispatch:
  rejects non-`https://` (except localhost), rejects RFC1918 + 169.254
  + ULA + link-local IPv6 + 127.0.0.0/8 (loopback) + IPv4-mapped IPv6
  to private addresses. Tailscale CGNAT (100.64.0.0/10) is intentionally
  allowed so tailnet/wg-fronted self-hosted models work over https
  without the escape hatch.
  Escape hatch: `CAMBIUM_ALLOW_PRIVATE_PROVIDER_BASEURL=1` opts in to
  BOTH private-range URLs AND non-https schemes on non-localhost hosts
  (legitimate internal-VLAN proxy setups, Tailscale-CGNAT-over-http).
  Per-(provider, URL, gate) one-time stderr warnings — a URL that trips
  both gates produces two distinct warnings. Closes RED-322.
- **`cambium doctor` now validates base-URL policy, not just reachability.**
  A new check fires the same scheme rule the runner enforces, so a
  misconfigured `CAMBIUM_OMLX_BASEURL=http://example.com` surfaces at
  doctor time rather than at first dispatch.

### Security

- The base-URL validator (Part 5) closes a credential-leak path: a
  poisoned-env CI job or careless deploy manifest setting
  `CAMBIUM_ANTHROPIC_BASEURL=http://169.254.169.254` would silently
  ship the API key to the AWS metadata endpoint. Now rejected before
  the first fetch.
- oMLX error-body inclusion is intentionally NOT extended to Anthropic.
  Anthropic 401/403 responses can echo credential fragments; preserving
  the body-stripped error message protects against trace.json + log-sink
  leaks.

### Changed

- **`@redwood-labs/cambium`** bumps runner dep pin from `0.3.1` →
  `0.3.2`. No CLI surface changes.
- `docs/GenDSL Docs/P - Compound Generation.md` documents the per-gen
  review knobs + the resilience contract (provider failure → skipped,
  not crashed).
- `docs/GenDSL Docs/N - Model Identifiers.md` documents the
  `disable_thinking` model option + the base-URL validator behavior.

### Closes

- **RED-322** (provider base-URL validation) — absorbed into RED-325 Part 5.
- **RED-308** (citation-corrector dead-code path) — already fixed in
  0.3.1's `handleCorrect` meta-merge change. Mentioned here so the
  changelog reflects the closure.

### Upgrade from 0.3.1

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

No breaking changes for gens that don't use `constrain :compound,
strategy: :review` or set custom `CAMBIUM_*_BASEURL` env vars. Gens
using `constrain :compound, strategy: :review` automatically benefit
from the 300 → 2000 default bump and the throw-fix. Gens declaring
unknown kwargs to `constrain :compound, …` (typos, etc.) will start
raising clear compile errors instead of silently falling through.

## [0.3.1] — 2026-04-24

Patch release. Makes `grounded_in` + base64 PDFs actually work, and fixes
a latent bug in the citation-verification path that pre-dates native
document input.

### Fixed

- **`grounded_in :<key>` now works when `ir.context[<key>]` is a
  `base64_pdf` envelope.** 0.3.0 hard-rejected the combination, which
  broke a real downstream use case. The fix extracts the PDF's plain
  text at runtime via `pdfjs-dist` and feeds that text into every
  grounding-aware code path: citation verification, semantic memory
  read, compound review, retro-agent context. Gen authors get native
  Anthropic PDF reasoning AND Cambium's citation guarantee in a single
  pass — no pre-extraction step required.
- **Citation verification was silently always-passing.** An earlier
  refactor dropped each corrector's `meta` when `handleCorrect` wrapped
  its result, so `GroundingCheck.ok` defaulted to `true` regardless of
  whether cited quotes actually appeared in the source document. The
  acknowledged dead-code path (flagged in a `runner.ts` comment) has
  been removed. `handleCorrect` now shallow-merges per-corrector meta
  into its `StepResult.meta`, so the citations corrector's
  `citationResult` reaches the grounding-check consumer and drives the
  real `ok` value. Live verification: a PDF with two sentences that
  the model cites produces `totalChecked=2, passed=2, failed=0,
  allValid=true`.
- **Removed `assertGroundingCompatibleWithDocuments`.** The guard that
  rejected grounded_in + PDF at dispatch time is gone. Callers who
  relied on the error for flow control should switch to trusting the
  citation verifier's actual result.

### Added

- **`pdfjs-dist`** as a regular runtime dependency of
  `@redwood-labs/cambium-runner` (for PDF text extraction). Lazily
  imported — gens that don't use `base64_pdf` never pay the load cost.
- **`extractPdfText(base64, docKey)`** helper in
  `packages/cambium-runner/src/pdf-extract.ts`. Uses the `legacy` build
  of pdfjs-dist for Node compatibility, disables eval/system-fonts
  for defense-in-depth, throws a clear error when a PDF is
  scanned/image-only (OCR is out of scope in v1).
- **`groundingTextByKey` override on `getGroundingDocument`** — the
  runner threads the PDF-extracted text into every grounding consumer.
- **`DocumentExtractionFailed` trace step type** — emitted when
  document extraction throws (malformed base64, oversize, bad PDF).
  Runs fail with `errorMessage: "Document extraction failed: …"` rather
  than proceeding with empty context.

### Changed

- **`extractDocuments` is now async.** The signature returns
  `Promise<{ textContext, documents, groundingTextByKey }>`. Internal
  callers updated; the optional 6th param on `handleGenerate` /
  `handleAgenticGenerate` (`docInput`) lets the runner extract once
  per run and hand the result to both handlers.
- **`@redwood-labs/cambium`** bumps runner dep pin from `0.3.0` →
  `0.3.1`. No CLI surface changes.

### Upgrade from 0.3.0

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

If your gen already uses `grounded_in :<key>` with a `base64_pdf`
envelope, it will start working without changes — you no longer need
to pre-extract text to a separate context key. If your app was
catching the "grounded_in + PDF requires text" error, remove that
error handler.

## [0.3.0] — 2026-04-24

Additive release: native document input for Anthropic.

### Added

- **`@redwood-labs/cambium-runner`** — native base64 PDF + image input
  via `ir.context` typed envelopes (RED-323). Plain-string context
  values continue to flow as text (back-compat). Typed objects
  `{ kind: 'base64_pdf' | 'base64_image', data, media_type }` are
  extracted and emitted as Anthropic Messages-API content blocks, with
  `cache_control: ephemeral` on the last document so bytes are cached
  across agentic turns and repeat runs.
  - **Envelope kinds** — `base64_pdf` (`media_type: application/pdf`),
    `base64_image` (`media_type: image/png`, `image/jpeg`, `image/gif`,
    `image/webp`).
  - **Size caps** — 32 MiB per document (Anthropic's stated PDF limit);
    50 MiB per run total. Override the per-run cap via
    `CAMBIUM_MAX_DOC_BYTES_PER_RUN=<bytes>`.
  - **Base64 strictness** — malformed input is rejected before any API
    call (`base64 data is malformed`, `base64 decoded to suspiciously
    small buffer`, etc.). URL-safe alphabets (`-`/`_`) are accepted as
    input and normalized to standard base64 before dispatch — Anthropic
    rejects the URL-safe form in `source.data`.
  - **Grounding guard** — pairing `grounded_in :<key>` with a base64
    document at the same key raises a compile-style error. Citations
    require text for verbatim quote verification.
  - **Non-Anthropic providers** — `ollama:` and `omlx:` fail fast at
    dispatch with a clear error when documents are present. Don't
    silently JSON-stringify a 30 KB base64 blob into the prompt.
  - **Live smoke verified** — Claude read a synthetic PDF and returned
    the exact embedded secret string; document caching round-trip
    measured at 2308 tokens created → 2308 tokens read on the second
    call.

### Security

- Anthropic provider's documents fail-fast gate runs BEFORE the
  `CAMBIUM_ALLOW_MOCK` early-return, so `--mock` cannot green-light a
  production-broken config (non-Anthropic provider + documents).
  Flagged and fixed in the RED-323 security review.
- The extractor stores the standard-alphabet-normalized base64 in its
  output (not the original URL-safe input), because Anthropic rejects
  `-`/`_` in `source.data`. Flagged and fixed in the RED-323 security
  review.

### Changed

- **`@redwood-labs/cambium`** bumps runner dep pin from `0.2.0` → `0.3.0`.
  No CLI surface changes.
- `docs/GenDSL Docs/C - IR (Intermediate Representation).md` updates the
  `context[<source>]` row to document both value shapes (plain string
  and typed envelope).
- `docs/GenDSL Docs/N - Model Identifiers.md` gains a "Native document
  input (RED-323)" section with envelope shape, wire shape, size caps,
  grounding interaction, and non-Anthropic fail-fast behavior.

### Upgrade from 0.2.0

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

No breaking changes. Existing gens using plain-string `ir.context` values
continue to work unchanged. To pass a PDF or image:

```ruby
generate "analyze the invoice" do
  with context: {
    invoice: {
      kind: "base64_pdf",
      data: Base64.strict_encode64(File.binread("invoice.pdf")),
      media_type: "application/pdf",
    },
  }
  returns InvoiceExtraction
end
```

Requires `model "anthropic:..."`.

## [0.2.0] — 2026-04-24

First feature release since the initial npm publish. Both packages bump to
`0.2.0` together — prior releases had the CLI at `0.1.2` and the runner at
`0.1.0` because the three packaging-fix patches (`0.1.1`, `0.1.2`) only
touched the CLI. Unifying the version numbers now removes the skew before
it gets more confusing.

### Added

- **`@redwood-labs/cambium-runner`** — Anthropic Messages API provider
  (RED-321). New `"anthropic:<name>"` model-id path alongside the existing
  `"omlx:<name>"` and `"ollama:<name>"` providers. Works for both
  single-turn generate and agentic tool-use loops.
  - **Prompt caching is on by default.** `cache_control: ephemeral` is
    applied to the system block and the last tool entry, so a stable
    system prompt + tool set pays cache creation once and hits on
    subsequent turns or runs. Cache stats surface as
    `usage.cache_creation_input_tokens` / `usage.cache_read_input_tokens`
    in the trace.
  - **Env** — `ANTHROPIC_API_KEY` (standard) or `CAMBIUM_ANTHROPIC_API_KEY`
    (override); optional `CAMBIUM_ANTHROPIC_BASEURL` (default
    `https://api.anthropic.com`). Header `anthropic-version: 2023-06-01`.
  - **Model ids** — e.g. `"anthropic:claude-sonnet-4-6"`,
    `"anthropic:claude-opus-4-7"`, `"anthropic:claude-haiku-4-5-20251001"`.
  - **Deliberately non-scope** — no forced-schema / tool-use JSON hack
    (Claude's first-pass JSON + the existing repair loop is enough); no
    embedding provider (Anthropic has no native embeddings API — pair
    with oMLX or Ollama for `embed:`); no SDK dependency (raw fetch,
    matches the other providers).

### Security

- **Anthropic error messages drop the response body.** Anthropic's 401/403
  bodies can echo credential fragments (e.g., last-4 of the API key).
  Non-2xx responses surface only `HTTP <status>`, matching the oMLX pattern.
  Flagged and fixed in the RED-321 security review.
- Follow-up filed as RED-322 — operator-controlled provider base URLs
  (`CAMBIUM_*_BASEURL`) bypass the `guardedFetch` private-range block.
  Low-priority hardening; the existing default URLs are safe.

### Changed

- **`@redwood-labs/cambium`** bumps runner dep pin from `0.1.0` → `0.2.0`.
  No CLI surface changes; the bump is required so the CLI picks up the
  new runner feature.
- `CLAUDE.md`, `README.md`, and `docs/GenDSL Docs/N - Model Identifiers.md`
  updated to document Anthropic alongside oMLX and Ollama.

### Upgrade from 0.1.x

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

Existing gens using `"omlx:..."` or `"ollama:..."` model ids continue to
work unchanged. To try Anthropic, set `ANTHROPIC_API_KEY` and change the
model id on any gen:

```ruby
model "anthropic:claude-sonnet-4-6"
```

## [0.1.2] — 2026-04-24

### Fixed

- **`@redwood-labs/cambium`** — published tarball no longer ships
  `npm-shrinkwrap.json`. The 0.1.1 tarball included a shrinkwrap that
  had been generated in the monorepo-dev context, where
  `@redwood-labs/cambium-runner` is a workspace-linked package. When
  consumers installed 0.1.1, npm honored the shrinkwrap over the
  (corrected) `workspaces`-free manifest and locked consumers into the
  same nested `node_modules/@redwood-labs/cambium/node_modules/@redwood-labs/cambium-runner/`
  shell that 0.1.1 was supposed to fix. 0.1.2 removes
  `npm-shrinkwrap.json` from the tarball's `files:` allowlist entirely.
  The file is renamed back to `package-lock.json` at the repo root —
  it remains the dev-time lockfile but never ships.
- **Pre-publish check**  — `scripts/pre-publish-check.mjs` is the new
  automated gate. It packs real tarballs, installs them into a
  realistic consumer project with unrelated deps, and asserts on the
  installed structure (no nested shells, no shrinkwrap leaks, no
  workspace-source leaks, CLI bin runs, library imports resolve).
  Run via `npm run pre-publish-check`. Required before every publish
  going forward — this is the gate that would have caught both the
  0.1.0 `workspaces` bug and the 0.1.1 shrinkwrap bug.
- `@redwood-labs/cambium-runner` stays at 0.1.0 — unaffected by this
  fix.

### Upgrade from 0.1.0 / 0.1.1

```bash
npm install -g @redwood-labs/cambium@latest
# or for local project deps:
npm install @redwood-labs/cambium@latest
```

If you were hand-removing the nested shell as a workaround
(`rm -rf node_modules/@redwood-labs/cambium/node_modules`), the
upgrade makes that unnecessary — the installed layout is correct
from the start.

## [0.1.1] — 2026-04-23

### Fixed

- **`@redwood-labs/cambium`** — published tarball no longer carries the
  `workspaces: ["packages/*"]` field. The field is a monorepo-development
  signal meant for the source root; leaving it in the published manifest
  caused npm to create a hollow nested `node_modules/@redwood-labs/cambium/node_modules/@redwood-labs/cambium-runner/`
  shell when the CLI was installed as a dep inside another project,
  breaking resolution. Adopters who hit this on 0.1.0 can either upgrade
  to 0.1.1 or `rm -rf node_modules/@redwood-labs/cambium/node_modules`
  and let Node's resolver walk up to the hoisted sibling.
  - Added `prepack` / `postpack` scripts (`scripts/prepack.mjs`,
    `scripts/postpack.mjs`) that strip `workspaces`, `devDependencies`,
    and dev-only script entries (`test`, `build`) from the published
    manifest while preserving the working copy for dev.
- `@redwood-labs/cambium-runner` stays at 0.1.0 — the bug was CLI-only
  and the runner doesn't have a `workspaces` field.

## [0.1.0] — 2026-04-21

First public release. Cambium ships as two npm packages:

- **`@redwood-labs/cambium`** — the CLI. Scaffolders (`cambium new ...`),
  compile + run (`cambium run`, `cambium compile`), env check (`cambium
  doctor`), lint, schedule preview/list/compile.
- **`@redwood-labs/cambium-runner`** — the TypeScript runtime. Engine-mode
  hosts `import { runGen } from '@redwood-labs/cambium-runner'` and supply
  their own schemas.

### Core pipeline

- **Typed contracts** — TypeBox schemas → JSON Schema → AJV validation.
  Validation failures feed a configurable repair loop.
- **Tool use** — Declared, permissioned, logged. Framework built-ins
  (`calculator`, `read_file`, `web_search`, `web_extract`, `execute_code`)
  and an app-plugin pattern for custom tools (`app/tools/<name>.tool.ts`).
- **Agentic mode** — Multi-turn tool loop when the model needs to call
  tools mid-generation. oMLX (OpenAI-compatible) and Ollama providers.
- **Correctors** — Deterministic post-validation transforms (`math`,
  `dates`, `currency`, `citations`). Per-corrector `max_attempts` and
  automatic re-run after schema-repair to confirm the concern was healed.
  App-plugin pattern for custom correctors (`app/correctors/<name>.corrector.ts`).
- **Signals + triggers** — Extract data from outputs and fire deterministic
  actions (`extract` / `on`); covers both `tool_call` and `action_call`.
- **Citation enforcement** — `grounded_in` verifies quotes exist verbatim
  in source documents. The source symbol names the context key, so gens
  can ground in any declared document.
- **Compound reasoning** — `review` and `consensus` primitives for
  compose-and-check + N-way agreement.
- **Enrichment** — Sub-agent digests raw context before main generation
  (`enrich`).

### Memory

`memory :conversation, strategy: :sliding_window, size: 20` / `memory :facts,
strategy: :semantic, top_k: 5, embed: "omlx:bge-small-en"` / `memory
:activity, strategy: :log`. Scopes: `:session`, `:global`, named pools
(`app/memory_pools/<name>.pool.rb`), and `:schedule` for cron-fired runs.
Retro memory agents (`mode :retro`, `write_memory_via :SomeAgent`) can
decide what to remember. Workspace-wide policy (`app/config/memory_policy.rb`)
enforces TTLs, retention caps, and pool allowlists at compile time.
`better-sqlite3` and `sqlite-vec` are optional deps — installs without
`memory :...` don't need the native build.

### Scheduled runs

`cron :daily, at: "9:00"` or `cron "30 14 * * 1-5"`. Cambium owns the
declaration, IR, and runtime semantics (memory scope `:schedule`,
`trace.fired_by`, `fired_by:schedule` log tag) — but not the lifecycle.
`cambium schedule compile --target <k8s-cronjob|crontab|systemd|github-actions|render-cron>`
emits deploy-ready manifests. Dev-time inspection via `cambium schedule
preview` + `cambium schedule list`.

### Observability

- **`log` primitive** — `log :datadog, include: [:signals, :usage],
  granularity: :run` fans out run events to external platforms. Built-in
  sinks: `:stdout`, `:http_json`, `:datadog` (with framework-owned event
  severity mapping to DD's `status` field). App-plugin pattern for custom
  backends (`app/logs/<name>.log.ts`). Named log profiles bundle shared
  config (`app/log_profiles/<name>.log_profile.rb`).
- **Full trace** — Every run produces a `trace.json` with every step,
  token counts, tool calls, and timing. Event vocabulary is
  framework-owned; sink errors never fail the run (`LogFailed` trace step
  instead).

### Security

- **Tool sandboxing** — SSRF-guarded `ctx.fetch` with IP pinning,
  per-tool and per-run call caps, deny-by-default network/filesystem
  permissions. Bundled named policy packs
  (`security :research_defaults`).
- **Code execution substrate** — `security exec: { runtime: :native | :wasm
  | :firecracker }`. `:wasm` uses QuickJS-on-WebAssembly (memory +
  wall-clock limits). `:firecracker` provides micro-VM isolation with
  snapshot caching, virtio-blk filesystem allowlist, and per-call netns
  network policy. `:native` is explicit-opt-in and emits a trace warning;
  `CAMBIUM_STRICT_EXEC=1` promotes it to a compile error.

### CLI + developer ergonomics

- **Two project shapes** — `[workspace]` monorepo layout (the Cambium
  repo's own shape) and `[package]` flat layout for external apps.
  `cambium new` auto-detects.
- **Engine mode** — Drop-in library consumption. `cambium new engine <Name>`
  scaffolds a folder with sibling schemas, tools, correctors, and gens
  that external hosts consume via `import { runGen }`.
- **Named-symbol discovery** — Policy packs (`security :research_defaults`),
  memory pools (`memory :facts, scope: :shared_pool`), log profiles
  (`log :app_default`), model aliases (`model :fast`), and the
  `write_memory_via :RetroAgent` hook all resolve by symbol at compile
  time.
- **Scaffolders** — `cambium new engine|agent|tool|action|schema|system|corrector|policy|memory_pool|config|log_profile`.
  Agentic scaffolder for custom tools: `cambium new tool --describe "..."`
  drives an LLM to produce the paired `.tool.json` + `.tool.ts`.
- **Lint** — `cambium lint` validates package structure, policy pack
  references, memory pool references, log profile references, and tool /
  action / corrector paired-file consistency.
- **VS Code extension** — Syntax highlighting, hover docs, go-to-definition,
  and completions for `.cmb.rb`.
- **Env discovery** — `.env` walk-up from cwd, framework-`.env` fallback
  for external-app installs, explicit override via `CAMBIUM_DOTENV`.

### Known limitations

- `:firecracker` substrate with network policy does not yet share snapshots
  across network-enabled and network-disabled runs — network-enabled runs
  always cold-boot. Concurrent network-enabled runs are not safe without
  pre-allocated netns names; see `CAMBIUM_FC_PREPARED_NETNS` for the
  operator-managed escape hatch.
- `:wasm` filesystem preopens are deferred to v1.5 — `filesystem:
  { allowlist_paths: [...] }` only takes effect under `:firecracker` in
  this release.
- Latent bug in the citation corrector's fallback path: the fallback
  references `citResult.issues` (top-level) where the field lives at
  `citResult.meta?.issues`. The primary path (`citationResult.allValid`)
  works correctly, so in practice this only affects runs where the
  citations corrector returns no `citationResult` in meta. Flagged as a
  post-v0.1.0 fix.

### Prerequisites

Node.js 18+, Ruby 3.0+ with the `json` gem, and an LLM provider (oMLX or
Ollama). Run `cambium doctor` to verify.
