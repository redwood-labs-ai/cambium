# Primitive: corrects (correctors)

**Doc ID:** gen-dsl/primitive/corrects

## Purpose
Attach post-generation validators/repairers (correctors) such as math/date/currency normalization.

## Semantics (normative)
- Correctors MAY be implemented as:
  - deterministic validators
  - deterministic transformers
  - or constrained repair prompts that update only invalid fields
- Corrector outcomes MUST be represented in the trace.
- A corrector returning `corrected: true` with a modified `output` updates the pipeline value; the runtime re-validates against the schema afterwards (`ValidateAfterCorrect`).
- A corrector returning `corrected: false` with any `issues[]` entry of `severity: 'error'` feeds those issues into a repair attempt. After the repair passes schema re-validation (`ValidateAfterCorrectorRepair`), the runtime re-runs the same corrector on the repaired output (`CorrectAfterRepair`, RED-298) — this is the correctness fix that surfaces "did the repair actually heal the concern?" as an observable state rather than an implicit assumption. For gens declaring more than one corrector (#214): before that same-corrector rerun, every EARLIER-declared corrector re-verifies first, in declaration order (`CorrectReverifyEarlier`, verification-only), so a repair issued for a later corrector can't silently rewrite a field an earlier corrector already approved; `CorrectAfterRepair` for the triggering corrector runs LAST in the pass, after any earlier-corrector mutations. See [[C - Repair Loop]] § Corrector-feedback repair for the full contract, including the budget-fold.
- **The declaration-order pass is a bounded fixed point (#266).** If any corrector in the pass mutated the output — its own `corrected: true`, a repair it triggered, or an earlier corrector's mutation during the re-verify pass — the whole pass runs again, up to three passes. So every corrector's final verdict is taken on the bytes that ship, not on bytes a later corrector has since rewritten: a field `b` stamps cannot reach `output` having been judged only by the corrector that ran before `b`. Within a single pass the order stays sequential (an earlier corrector is not re-asked mid-pass); the fixed point is reached between passes, and the cap is what terminates it — three passes, then one `CorrectSweepExhausted` row (`ok: false`, `meta.sweeps: 3`) and the run continues. "Refuse on unhealed errors" stays the caller's job; the row plus the regressed corrector's own `CorrectAcceptedWithErrors` are what the caller refuses on. Single-corrector gens run one pass exactly as before (`maxSweeps = 1`), so nothing about the common `corrects :math_check` shape changes — including its traces and compiled IR.
- Each declared corrector carries its own `max_attempts` (default 1, ceiling 3, compile-time enforced). When `max_attempts` is exhausted with error-severity issues still pending, the runtime emits a terminal `CorrectAcceptedWithErrors` step (`ok: false`) so downstream consumers can refuse output on unhealed errors. With 2+ correctors that step can appear once per declaration-order pass (#266) — the same corrector is re-asked on every pass, and `sweep` on the row names the pass that gave up. The run itself does NOT fail — the output is schema-valid; policy "refuse on unhealed" is the caller's job.
- A throwing corrector is caught by the pipeline and converted into a synthetic error issue — it does not terminate the run (RED-275).

## Example
```ruby
corrects :math, :dates, :currency

# RED-298: opt a corrector into multi-attempt repair. `max_attempts` applies
# to every symbol in THIS call; separate calls carry separate budgets.
corrects :regex_compiles_and_tests_pass, max_attempts: 3
corrects :a, :b, max_attempts: 2         # both :a and :b get 2 attempts
corrects :a, max_attempts: 1
corrects :b, max_attempts: 3             # :a keeps 1, :b gets 3
```

## Built-in correctors
- `math` — recomputes `avg_*` / `sum_*` / `min_*` / `max_*` fields from sibling `*_samples` arrays.
- `dates` — normalizes date strings to ISO 8601.
- `currency` — normalizes currency amounts.
- `citations` — verifies `grounded_in` quote fidelity (auto-registered when `grounded_in` is declared; also usable directly).
- `field_values` — verification-only (RED-392). Cross-checks each structured output field value against the grounding document text (normalized substring match). Auto-invoked when `grounded_in verify: :field_values` is declared; also usable directly via `corrects :field_values`, but only does useful work when a grounding document is in context (otherwise every field fails). See [[P - grounded_in]] for the matcher's limitations.
- `tool_values` — verification-only (#274). Cross-checks each **numeric** output leaf against the numbers the run's own successful tool dispatches returned (numeric equality with a relative epsilon, not substring match). Non-numeric leaves are skipped, never failed. Auto-invoked by `grounded_in_tools` on `mode :agentic` gens; declare it directly only to re-verify after a repair. Empty corpus ⇒ skips rather than failing, and the trace row names which of three situations applied.

## Custom app correctors (RED-275)

In [[N - App Mode vs Engine Mode (RED-220)|app-mode]] (workspace has a `Genfile.toml`), drop a file under `app/correctors/<name>.corrector.ts` exporting a function named `<name>`:

```ts
// app/correctors/regex_compiles_and_tests_pass.corrector.ts
import type { CorrectorFn } from '@redwood-labs/cambium-runner';

export const regex_compiles_and_tests_pass: CorrectorFn = (data, _ctx) => {
  // data is the LLM's parsed output; verify, return issues if it fails.
  // ...
  return { corrected: false, output: data, issues };
};
```

Reference it from the gen:
```ruby
corrects :regex_compiles_and_tests_pass
```

Scaffold the boilerplate via `cambium new corrector <Name>` (RED-284) — the generated file lands in `app/correctors/` with the right filename convention and export shape.

The name must match `/^[a-z][a-z0-9_]*$/` (traversal guard). The export name must match the file basename. `loadAppCorrectors` additionally `realpath`s each file and rejects any target that escapes the correctors dir (`relative(realDir, realFile).startsWith('..')`) — so a symlink dropped into `app/correctors/` can't pull in code from outside the workspace. App correctors override same-named built-ins with a one-time stderr warning per process (mirrors the RED-209 tool-plugin precedence rule).

### Vendoring third-party support code (#201)

A corrector's implementation is free to import support code that isn't itself a corrector — e.g. a vendored third-party parser used to verify output against the real target system rather than a reimplementation of its rules. The convention: non-`.corrector.ts` support files live under `app/correctors/vendor/<upstream>/`, one subdirectory per upstream project. `loadAppCorrectors` (and `cambium lint`'s corrector check) both discover correctors via a **non-recursive, suffix-filtered** `readdirSync` (`entry.endsWith('.corrector.ts')`) — a nested `vendor/` directory, and any non-`.corrector.ts` file inside it, is silently outside that scan by construction, not specially exempted. It never reaches the name-regex or realpath-escape checks because those only run on files the scan actually enumerates.

Vendored files should carry a header naming the upstream repo, branch/commit, and original path, and state whether the body is byte-identical to the pinned commit. See `packages/cambium/app/correctors/vendor/omarchy/menu_model.cjs` for the pattern (loaded via `createRequire` from the corrector that uses it — see that corrector's own header for the CommonJS-loading rationale).

## Engine-mode hosts: `RunGenOptions.correctors` (RED-299)

Library consumers that import `runGen` from `@redwood-labs/cambium-runner` and drive multiple gens in one process pass correctors per-call via `RunGenOptions`:

```ts
import { runGen, builtinCorrectors } from '@redwood-labs/cambium-runner';
import { my_app_corrector } from './correctors/my_app.corrector';

await runGen({
  ir, schemas,
  correctors: { ...builtinCorrectors, my_app: my_app_corrector },
});
```

Precedence (low → high, later wins on name collision):

1. Framework `builtinCorrectors` (`math`, `dates`, `currency`, `citations`, `field_values`, `tool_values`)
2. Legacy `registerAppCorrectors` map (deprecated; kept for back-compat)
3. `opts.correctors` — the caller's map
4. Engine-sibling correctors auto-discovered under `<engineDir>/*.corrector.ts`

Each `runGen` call builds its own map; there is no module-global leakage across calls. `registerAppCorrectors` still exists for backward compatibility but emits a one-time stderr deprecation warning; new code should use `RunGenOptions.correctors`.

App-mode CLI (`cambium run`) does this automatically — `main()` loads correctors via `loadAppCorrectors(genfileDir)` and passes them through. Most callers never set this option directly.

See [[N - Engine-Mode Corrector Registry Isolation (RED-281)]] for the design rationale and [[N - App Mode vs Engine Mode (RED-220)]] for the engine-mode context.

## See also
- [[C - Repair Loop]]
- [[N - Failure Modes & Debugging]]
- [[N - App Mode vs Engine Mode (RED-220)]]
