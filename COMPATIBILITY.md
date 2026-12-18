# Cambium Compatibility Promise

**Status:** Opened during the 0.9 series so the 1.0 surface is settled and
reviewable *before* the promise becomes binding. The promise below **takes effect
at Cambium 1.0.** Until then Cambium is pre-release: any 0.x release may still
break the surfaces named here, and each break lands loud, with a `CHANGELOG.md`
migration entry. Three have landed so far — `output_ceiling`, a twelfth
`error.kind`, in 0.10 (§ 3); the meaning of `GroundingCheckAfterRepair.ok`, widened to cover "the
repair deleted the citations", in the 0.11 window (§ 4); and `cambium run <pipeline>` with an omitted
`--arg`, which used to run on a substituted `'{}'` and now refuses (§ 6 — a flag's meaning), also in the
0.11 window — an invocation that used to produce an IR now produces none, so `runs/<id>/ir.json` no
longer records the substitute either. The pre-1.0 window
is the *only* window for a break like that; after 1.0 it is a `/v2` boundary.

Cambium adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).
This document defines *what a version number promises* — which surfaces the major
version protects, and what "additive" means for each one.

Cambium is Rails for generation engineering, and this document is written in the
Rails doctrine of **declare less**: every surface promised below is a permanent
maintenance obligation. A surface can be *promoted into* this promise in a later
minor release; a promised surface can never be *demoted out of* it without a major
bump. When in doubt, Cambium promises less and adds later.

---

## What the version number means

| Bump | Meaning |
|------|---------|
| **MAJOR** (`1.x` → `2.0`) | A break to any **promised surface** below — a removed DSL keyword, a changed IR field meaning, a new `error.kind`, a removed CLI verb, a changed library-export signature. |
| **MINOR** (`1.0` → `1.1`) | **Additive only** — new DSL keywords, new IR fields, new trace step types, new CLI verbs/flags, new library exports, new optional keys on an options bag. Existing code keeps working unchanged. |
| **PATCH** (`1.0.0` → `1.0.1`) | Internal-only — bug fixes, performance, docs, and changes to anything on the **Not promised** list. No promised surface moves. |

"Additive only" is the load-bearing phrase. Its precise meaning differs per
surface, so each surface below spells it out.

---

## The promised surfaces

| # | Surface | Promised? | The additive rule |
|---|---------|-----------|-------------------|
| 1 | **Ruby DSL vocabulary** — the `.cmb.rb` / `.pipeline.rb` keywords | ✅ Yes | New keywords / kwargs may be added. No existing keyword is renamed or removed; no kwarg changes meaning. |
| 2 | **IR JSON shape** — the compiled `ir.json` data contract | ✅ Yes | New fields may be added. No existing field is removed or changes meaning. Golden-pinned. |
| — | *IR TypeScript type* — `export type IR` | ❌ **No** | Opaque, phantom-branded handle. Reading a field off it is a compile error *by design*. See below. |
| 3 | **Serve `/v1` wire format** — the HTTP request/response envelopes | ✅ Yes | New endpoints and new *optional* response fields may be added. `error.kind` is a **closed enum**; adding a value is a `/v2` break. |
| 4 | **Trace step vocabulary** — the step `type` values in `trace.json` | ✅ Yes | New step types may be added. No existing type is removed or changes shape. |
| 5 | **Runner library API** — the named exports of `@redwood-labs/cambium-runner` | ✅ Yes | New exports may be added; new *optional* keys may be added to an options bag (e.g. `RunGenOptions`). No export is removed and no existing signature changes. |
| 6 | **CLI surface** — `cambium <verb>` and its flags | ✅ Yes | New verbs and flags may be added. No verb or flag is removed; no flag changes meaning. |

Everything below is the same six surfaces, in detail — what "additive" concretely
permits and forbids, and where the surface is defined in code.

---

### 1. Ruby DSL vocabulary

The `GenModel` and `Pipeline` keywords are the DSL a Cambium author writes. As of
the 0.9 naming sweep (Gate 5) the vocabulary is frozen: one verb/noun grammar,
every regret spent.

- **Additive:** new top-level keywords, new kwargs on an existing keyword, new
  enum values a kwarg accepts.
- **Breaking (MAJOR):** renaming or removing a keyword; renaming a kwarg; changing
  what a kwarg does; narrowing an accepted value set.
- **Defined in:** `ruby/cambium/runtime.rb` (the DSL), `ruby/cambium/compile.rb`
  (the compiler). Documented per primitive under `docs/GenDSL Docs/P - *`.

The 0.9 renames (`write_memory_via` → `writes_memory_via`, `prewarm_cache` →
`prewarm`, `pass_context` → `context`, `branch_on`'s `on` → `match`) were the last
such renames. They land in 0.9 precisely so they do **not** have to happen after
1.0.

**Additions in `[Unreleased]`.** `exclude_from_prefix` (#182) — a new top-level
`GenModel` keyword naming context keys that must not contribute to the cacheable
prompt prefix. Purely additive on this surface: no keyword renamed, no kwarg's
meaning changed, and no accepted value set narrowed. Its IR counterpart
(`excludeFromPrefix`) takes the absent-when-unset shape §2 prefers, so a gen that
does not use it compiles byte-identically and no prompt-cache prefix moves. Not a
break; recorded here because §1 is the surface an author checks before upgrading
a `.cmb.rb`, and in `CHANGELOG.md` because that is how anyone finds out at all
(DEC-010).

`grounded_in_tools` (#274) — a new top-level `GenModel` keyword for `mode :agentic`
 gens: it verifies numeric output values against the tool results the run's own
 agentic loop dispatched, instead of against a grounding document. Additive on
 this surface: no keyword renamed, no kwarg's meaning changed, no accepted value
 set narrowed. It is a **sibling** of `grounded_in` rather than a new `verify:`
 value on it, because `grounded_in`'s positional source must resolve to non-empty
 `ir.context[source]` (the runner fails the run with `GroundingMissing` otherwise)
 and tool results are not a context key — so `grounded_in` is untouched, byte for
 byte. Its IR counterpart (`policies.tool_grounding`) takes the
 absent-when-unset shape §2 prefers, so a gen that never declares it compiles
 byte-identically.

Two new trace step types ship with it (§4): `GroundingToolValueCheck` and
`GroundingToolValueCheckAfterRepair`. The existing `ValidateAfterGroundingValues`
row is **reused** with one added `meta` key (`subject: "tool_values"`) rather than
overloaded — §4 makes changing an existing type's payload shape or what its `ok`
means a MAJOR break, and the grounding rows' documented meaning is "appears in the
grounding *document*". Swapping that haystack out from under them would have been
exactly that break.

`describe` (#196) — a new top-level `GenModel` keyword: a one-line, class-level,
machine-readable description of what the gen does, for a self-description
surface (`/v1/gens`, MCP `tools/list`, a shim `--catalog`) to read instead of the
gen's source. Metadata only — never reaches prompt assembly. Its IR counterpart
(`description`, a top-level sibling of `system`/`model`/`mode`) takes the same
absent-when-unset shape as `exclude_from_prefix`, so a gen that never declares
`describe` compiles byte-identically. Distinct from the pre-existing, unrelated
`description:` kwarg on a `returns do … end` field, which lands nested under
`returnSchema.properties.<field>.description` — same name, different nesting.

### 2. IR JSON shape (and the opaque TypeScript type)

The IR has **two distinct contractual surfaces**, and only one is promised.

**Promised: the JSON shape.** The fields documented in
[`C - IR (Intermediate Representation)`](docs/GenDSL%20Docs/C%20-%20IR%20%28Intermediate%20Representation%29.md)
are a golden-pinned data contract — byte-identical IR JSON is what
`npm run test:golden` protects across the corpus. IR is Arel: a stable,
inspectable plan. Adding an IR field is additive (the same philosophy as Rails'
`schema.rb`); a consumer that reads `ir.model.id` today reads it forever.

- **Additive:** new top-level or nested fields; a new operator kind; a new optional
  key on an operator. A key that is *absent when unset* (so pre-existing IR stays
  byte-identical) is the preferred additive shape — see `model.fallbacks`,
  `returnSchema`, `excludeFromPrefix`, `description`, and the `prewarm` operator
  key for worked examples.
- **Breaking (MAJOR):** removing a field, renaming a field, or changing the meaning
  or type of an existing field.

**Not promised: the exported TypeScript type.** `export type IR` in
`@redwood-labs/cambium-runner` is an **opaque, phantom-branded handle**
(`runner.ts`, Gate 1). Consumers obtain `IR` values via `cambium compile`, by
passing a `JSON.parse(irText)` result to runner functions, or from runner result
objects (`RunGenResult.ir`) — they never read fields off the exported type (field
access on `IR` is a TypeScript compile error). This is deliberate: it keeps the
internal shape free to evolve without breaking consumer code. **If you need to
inspect the plan, read the JSON shape (surface 2), not the TS type.**

### 3. Serve `/v1` wire format

`cambium serve` exposes every gen and pipeline over HTTP. The `/v1` request and
response envelopes are the wire contract between the runner and its clients (e.g.
`cambium-client` for Python).

- **Additive:** new endpoints under a new path; new *optional* fields on a response
  envelope that existing clients can ignore.
- **Breaking (MAJOR / `/v2`):** changing an envelope's required shape, or **adding a
  value to the `error.kind` enum.**
- **Defined in:** `packages/cambium-runner/src/serve/serve.ts` (`type ErrorKind`);
  wire format doc [`C - Serve Mode`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md).

**The `error.kind` closed enum.** Every error response carries a `kind` from a
closed set of **12 values**:

```
unknown_gen · unknown_method · input_invalid · validation_failed ·
budget_exhausted · tool_dispatch_failed · runner_error · timeout ·
overloaded · booting · not_found · output_ceiling
```

`output_ceiling` was added in the **0.10** window (RED-174), and the timing was
the decision. The enum becomes binding at 1.0, so 0.10 was the last release in
which a twelfth kind could be added at all — after that it is a `/v2` break, as
stated below. It earns a kind of its own rather than a message on `runner_error`
because it is *mechanically recoverable*: raise `max_tokens` on the gen (or
narrow the `returns` schema) and retry. A caller can branch on that; it cannot
branch on a message string. It is not `validation_failed`, either — nothing was
validated, because the model was cut off before it finished producing anything
to validate.

`error.kind` is closed because typed clients map it **1:1 to an exception class**
(the Python client raises one subclass per kind — `cambium_client/errors.py`). A
client generated against `/v1` therefore has a *complete* mapping. Adding a kind
would mean a `/v1`-generated client silently falls through to the umbrella
`CambiumError` for a case the server now distinguishes — a semantic change to the
wire contract. Old clients don't *crash* on an unknown kind (the base class
surfaces it via `CambiumError` with the real `kind` string, by design), but the
closed-enum promise is what lets a client trust its mapping is exhaustive. **New
`error.kind` values are a `/v2` boundary, not an additive `/v1` change.**

Because a new kind cannot be added mid-`1.x`, any error condition that a promised
feature needs *must* claim its kind before 1.0. The planned cooperative-
cancellation work is modeled deliberately as a **non-error outcome** (a terminal
status on the success envelope), **not** a further `error.kind` — a cancellation
the caller requested is a cooperative result, not a failure. The enum stays at 12.

**New routes are additive, per the Additive/Breaking rules at the top of this section.** `GET /v1/gens`
(#197 — a self-describing catalog of every booted gen/pipeline: schemas,
budget ceilings, model + fallbacks, egress posture, exec-sandbox disclosure,
an example invocation)
is a new endpoint under the existing `/v1` path, healthz-style (never gated
by `--max-inflight`; see [`C - Serve Mode`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md)
§ Catalog). It adds **zero** `error.kind` values — the enum stays at 12 — and
changes no existing route's response.

### 4. Trace step vocabulary

Every run emits a `trace.json` whose steps carry a framework-owned `type`. The
vocabulary is closed and additive: a step type, once shipped, keeps its shape.

- **Additive:** new step types (a new primitive or operator ships with its own); new `meta` keys on an
  existing step type (`Repair.meta.source_chars` / `source_docs` / `source_doc_bytes`, and
  `GroundingCheckAfterRepair.meta.citations_before` / `citations_after` / `deleted_by_repair`, are worked
  examples — RED-175).
- **Breaking (MAJOR):** removing a step type, changing an existing type's payload shape, or changing what
  an existing type's `ok` means. The 0.11 window moved the last one on purpose: `GroundingCheckAfterRepair`
  and `GroundingFieldValueCheckAfterRepair` used to report `ok: true` for an output whose citations had been
  deleted by the repair; they now report `ok: false` (`deleted_by_repair: true`) and the run fails. After 1.0
  that same move is a `/v2` boundary — which is why it was taken now, while the promise is not yet binding.
- **Defined in:** every type is enumerated in
  [`C - Trace (observability)`](docs/GenDSL%20Docs/C%20-%20Trace%20%28observability%29.md).
  A new step type requires both the runner change and a `C - Trace` row — the same
  additivity discipline as the IR.

### 5. Runner library API

`@redwood-labs/cambium-runner` is consumable as a library (engine mode, embedding
hosts). Its promised surface is the set of **named exports** from the package entry
point (`packages/cambium-runner/src/index.ts`) — `runGen`, `runGenFromIr`,
`runPipelineFromIr`, `runServe`, `runInspect`, `resolveReplay`, the golden-test
engine, the provider-author contract (`openaiCompatible`, `anthropicCompatible`,
`defineProvider`, `ProviderHttpError`, `ProviderConnectionError`, …), and their
exported types.

- **Additive:** a new named export; a new *optional* key on an options bag
  (`RunGenOptions`, `RunGenFromIrOptions`, `RunServeOptions`, …). New optional keys
  on the `runGen` options bag are the canonical additive extension point.
- **Breaking (MAJOR):** removing an export, renaming one, making an optional options
  key required, or changing an existing function's signature or return shape.
- **Not promised:** anything *not* re-exported from `index.ts`. Deep imports into
  the package's internal modules are unsupported and may change in any release.
- **Widened meanings** — a capability flag on this surface whose contract grows to
  cover a second dispatch path adds and removes nothing, so it is neither additive
  nor breaking by the rules above. Those are recorded in the **Behavior register**
  below; read it before upgrading a custom provider.

### 6. CLI surface

The `cambium` verbs and their flags are a promised surface — scripts and CI that
call the CLI keep working across a major line.

- **Promised verbs:** `init`, `new`, `run`, `replay`, `compile`, `schedule`,
  `serve`, `mcp`, `promote`, `inspect`, `doctor`, `test`, `lint`.
- `mcp` (#198) is additive CLI surface — an MCP-stdio adapter over the same
  `/v1` wire `serve` exposes. Its `<GenName>__<method>` tool-naming scheme
  and `{ input }` argument wrapper are governed by this same CLI promise:
  once shipped, a tool name or argument shape does not change meaning within
  a major line.
- `promote` (#199) is additive CLI surface; its flags (`--source`, `--force`)
  and its refusal semantics (untrusted-run-dir validation, gens-only) are
  governed by the same CLI promise — flags keep their meaning, no removal
  within a major line.
- **Additive:** new verbs, new subcommands, new flags, new `--arg` input forms.
- **Breaking (MAJOR):** removing a verb or flag, or changing a flag's meaning.
  There are **no CLI surface removals** within a major line.
- **Not promised at the CLI level:** the *human-readable output* of a verb — help
  text, and the report formatting of diagnostic verbs like `doctor` and `lint`. The
  promise is that the verb exists and its flags keep their meaning, not that its
  console rendering is byte-stable. Machine-readable outputs (`compile` IR JSON,
  `run` artifacts) are covered by the IR / trace surfaces above, not here.

---

## Not promised

These are explicitly outside the promise — they may change in any release,
including a PATCH:

- **IR TypeScript type internals** — read the JSON shape instead (surface 2).
- **Runner internals** — any module not re-exported from `index.ts`; deep imports.
- **`--mock` snapshot bytes across model swaps** — mock output is a determinism aid
  for golden tests, not a stable artifact; changing the mock model changes the
  bytes.
- **Golden snapshot file bytes** — the *corpus* pins the IR contract; the snapshot
  files themselves are test fixtures, regenerated as the corpus evolves.
- **`runs/` artifact layout beyond what `cambium replay` / `cambium inspect`
  consume** — the trace *vocabulary* (surface 4) is promised; incidental on-disk
  structure is not.

---

## Runtime requirements (Node floor)

Both published packages declare `engines.node`. The floor is **not** one of the six
promised surfaces — it tracks what Cambium's own dependencies require, and those are
upstream decisions Cambium does not control. It may rise in a MINOR release.

| Cambium | Node floor | Declared? | Binding constraint |
|---------|-----------|-----------|--------------------|
| 0.9.0 and earlier | `>=22.19.0` | ❌ implicit | `undici` 8.x (`engines.node: >=22.19.0` since 8.5.0). |
| next 0.9.x | `>=22.19.0` | ✅ `engines.node` | `undici` 8.x, unchanged. |

**The floor did not move — it was undeclared.** Because neither package shipped an
`engines` field, npm had nothing to check the root against, and a consumer below the
real floor learned about it as a runtime failure inside a gen rather than at install.
Declaring it converts that into an install-time `EBADENGINE` (or a warning, depending
on the consumer's `engine-strict`).

Note the binding constraint is `undici`, not `pdfjs-dist`. The 6.x bump raised pdfjs's
own floor to `>=22.13.0`, which is *below* undici's `>=22.19.0` and therefore never the
deciding factor. Anything that declares a floor must take the **maximum** across every
non-optional package in the resolved tree — `@npmcli/arborist` checks each tree member,
not just the root — so a floor derived from the package you happened to be bumping will
be too low.

A floor change is always called out in `CHANGELOG.md`.

---

## Deprecation register

Cambium follows the Rails deprecation cycle: **warn in release N, remove in release
N+1.** A deprecated surface keeps working (with a one-time stderr warning) for one
release so authors have a migration window. The following are deprecated in 0.9 and
**removed in 1.0**:

| Deprecated surface | Warning | Migrate to |
|--------------------|---------|------------|
| `registerAppCorrectors` module-global | `[cambium] registerAppCorrectors is deprecated (RED-299); …` | Pass correctors via `RunGenOptions.correctors` (per-`runGen`, no module-global state). |
| `constrain :budget` / `policies.constraints.budget` | `[cambium] policies.constraints.budget is deprecated and will be removed in Cambium 1.0.` | The `budget` primitive (`budget per_run: { … }`). |

After 1.0, any *new* deprecation follows the same cycle: it may be *marked*
deprecated in a MINOR release but is only *removed* in the next MAJOR.

---

## Behavior register

Changes with **no removed surface and no signature change** — so neither
additive nor breaking by the rules above — that nonetheless **widen what an
existing surface means**. A conforming implementation written against the old
meaning keeps type-checking and keeps running; it just does less than it used
to. That silent-underperformance failure mode is why these are written down.

A widening is usually *carried* by an additive change (a new optional field the
older implementation ignores), so an entry here normally names its additive
partner rather than standing alone.

**A register entry is additional to a `CHANGELOG.md` entry, never instead of
one** (DEC-010). The CHANGELOG is how anyone finds out a change happened at
all; this register is the durable lookup for someone auditing a specific
surface before upgrading. Recording a widening only here would route it around
the "breaks land loud" discipline in § Status above — which is exactly the
failure that text exists to prevent.

| Release | Surface | Widened meaning | What an out-of-tree implementation must do |
|---------|---------|-----------------|--------------------------------------------|
| `[Unreleased]` (#228) | `CambiumProvider.supportsPromptCacheControl` (provider-author contract, surface 5) | Previously it gated forwarding of `GenerateTextOpts.cachedPrefix` only — the documented wording was method-specific. It now **also** gates `GenerateWithToolsOpts.cachedPrefix`, so a provider that sets the flag receives `cachedPrefix` on the agentic (`generateWithTools`) path as well. Carried by the additive field `GenerateWithToolsOpts.cachedPrefix` (`providers/types.ts`, re-exported from `index.ts`) — permitted under surface 5, and the mechanism by which the flag's meaning widened. | Consume `cachedPrefix` in **both** `generateText` and `generateWithTools`. A provider that sets the flag and handles it only in `generateText` will **silently drop the prefix** — the entire document and context payload — on every agentic run: no error, no trace signal, just a model answering without the material it was supposed to read. No in-tree provider is affected (`anthropicCompatible` handles both; `openaiCompatible` leaves the flag false, so the runner folds the prefix into the first user message upstream and the provider sees one string, unchanged). |
| `[Unreleased]` (#296) | `entry.source` in gen + pipeline IR (surface 2, IR JSON shape) | The field kept its job — "where the gen lives" — but its meaning widened from *the raw argv path compile was given* to *workspace-relative when the gen sits under the compile cwd, raw only when outside it*. A gen compiled with an absolute in-workspace path (`cambium compile --out-dir`, compile-all) now ships `"source": "app/gens/x.cmb.rb"` where it used to ship `"/home/build/x/app/gens/x.cmb.rb"`. | Stop assuming the field is absolute or exists as-given on your disk. Join it against your workspace root (`resolve(workspaceRoot, ir.entry.source)`) before `existsSync`/`stat`, exactly as the runner's `findGenfileDir` / `resolveEngineDir` / `resolveSource` do. An implementation that `open()`ed `entry.source` directly keeps working *only* when it ran on the same box the IR was built on; off-box it was already reading the wrong file or none — this is why the widening is not a break under the "conforms and does less" reading. No in-tree consumer regressed: precompiled discovery anchors on the artifact's own location (#195), never `entry.source`. |

| `[Unreleased]` | `GenerateWithToolsOpts.tools` on a turn that may not call a tool (provider-author contract, surface 5) | A forced-final turn, and every turn of a gen with `budget per_run: { max_calls: 0 }`, used to arrive with `tools: []`. On a provider that sets the new optional `CambiumProvider.supportsToolChoiceNone`, it now arrives with the gen's full tool list **and** the new optional field `GenerateWithToolsOpts.toolChoice: 'none'`, so the request keeps the cache prefix of the turns that may call a tool. Carried by the two additive fields. | Nothing, unless you set `supportsToolChoiceNone`. Then you must honor `toolChoice: 'none'` (send the tools and forbid a call); a provider that sets the flag and ignores the field lets the model call a tool on a turn the runner meant to be final. A provider without the flag gets `tools: []` exactly as before. In tree, `anthropicCompatible` sets the flag; `openaiCompatible` does not. |

| `[Unreleased]` (#345) | `CambiumProvider.generateTextStream` (provider-author contract, surface 5) + the `ProviderStreamFormatError` root export | The required text surface `generateText` keeps its meaning, but the contract gained an OPTIONAL streaming sibling: `generateTextStream(opts, onDelta): Promise<GenerateResult>` — same opts type (`GenerateTextDispatchOpts`, shared between the two Fns so batch and streaming cannot drift), plus the delta callback. When implemented, the runner's streaming path (`runGen({ streamDeltas })`, #345 part 2) delivers the FINAL Generate step's content fragments as they arrive, gated by the static `isStreamEligibleFinalStep` rule (repair budget, compound/consistency constraints, corrector decls, or citation enforcement disqualify the run — deltas are irrevocable, so only a statically-accepted attempt streams). The invariant on resolve: `onDelta` has delivered `result.text` **exactly once, in order** — across SSE/NDJSON deltas or as a single emission on the fallback paths. The dispatcher's **zero-delta rule**: fallback retries only candidates that failed before emitting anything (emitted deltas cannot be retracted; a retry would interleave two answers into one stream). Wire corruption in the anthropic/ollama consumers surfaces as `ProviderStreamFormatError` (new root export — an untyped Error, hence deterministic for the fallback classifier); the openai-compatible factory classifies the same corruption `ProviderConnectionError` on BOTH its batch and streaming paths — per-factory consistency is the invariant, pinned by symmetry tests. Carried by the additive optional method and the optional `streamDeltas` run option. | Nothing, unless you want streaming. An out-of-tree provider that does not implement `generateTextStream` keeps type-checking and keeps running — the dispatcher falls back to batch `generateText` and emits the full text as one delta — but a host passing `streamDeltas` silently receives no increments from it. To stream: implement the method, call `onDelta` with visible content fragments only (never reasoning/thinking content), guarantee exactly-once delivery of `result.text`, and throw `ProviderStreamFormatError` (or any untyped Error) for wire corruption you detect — typed connection errors are for socket-level deaths only, so the classifier can tell transient from deterministic. |

Entries stay in this register for one major line after the release that
introduced them.

---

## Compatibility proof: the headline deferrals grow in additively

The 1.0 promise is only credible if the features Cambium has *deferred* past 1.0
can still be added **without** breaking a promised surface. Each deferral below has
an additive landing path already open — none is 1.0-blocking:

- **Retrieval / corpora.** `grounded_in :corpus_name` already accepts a symbol
  source; wiring a corpus behind that symbol adds new IR step types and new
  `policies.grounding` fields — all additive (surface 2). No existing field moves.
- **Streaming.** A streaming response is a new `/v1` endpoint (or a new optional
  request field selecting stream mode) plus new trace step types — additive on
  surfaces 3 and 4. The existing unary envelope is untouched.
- **Async retro-agents.** Retro memory-write agents already run post-success; making
  them asynchronous adds new optional IR fields and new trace step types — additive
  on surfaces 2 and 4. The synchronous path stays the default.

None of the three requires a break. That is the test 1.0 has to pass, and it
passes.

---

## See also

- [`CHANGELOG.md`](CHANGELOG.md) — every breaking change, with migrations.
- [`SECURITY.md`](SECURITY.md) — the supply-chain and sandboxing posture.
- [`C - IR (Intermediate Representation)`](docs/GenDSL%20Docs/C%20-%20IR%20%28Intermediate%20Representation%29.md) — the promised JSON shape, field by field.
- [`C - Serve Mode`](docs/GenDSL%20Docs/C%20-%20Serve%20Mode.md) — the `/v1` wire format.
- [`C - Trace (observability)`](docs/GenDSL%20Docs/C%20-%20Trace%20%28observability%29.md) — the trace step vocabulary.
