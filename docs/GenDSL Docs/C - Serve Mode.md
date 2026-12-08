# Runtime: Serve Mode

**Doc ID:** gen-dsl/runtime/serve-mode

## Purpose

Run Cambium as a long-lived HTTP server hosting every gen in a workspace. The transport layer for non-Node hosts (FastAPI, Django, Flask, Go, Elixir, Rails) — anything that speaks HTTP + JSON can call into Cambium without reimplementing the runtime or paying per-request Node startup.

Serve mode is **transport, not new runtime**. Every invariant the runner enforces in single-shot mode (RED-137 dispatch + SSRF guard, RED-275/298/299 corrector loops, RED-258/259 substrate plumbing, RED-215 memory pool authority) holds unchanged — the HTTP server is a thin shell over `runGenFromIr` from `@redwood-labs/cambium-runner`.

## Forcing case

A FastAPI service consuming six Cambium gens on the request path. Each `POST /api/<gen>` shells out to `cambium run`, paying ~1.5 s of Node startup + ~300 ms of provider-client warmup *per request* before the model is invoked. p50 ≈ 2.5 s when the actual model work is 600 ms — the difference between snappy and visibly slow.

Generalizes immediately: any web service or job runner that wants warm Cambium without a Node bridge; notebooks doing repeated calls; anything that benefits from model-client connection reuse and Anthropic prompt-cache hits across requests.

## CLI

```bash
cambium serve --workspace <path> --bind <uri> [flags]

# Flags
--workspace <path>     Path to the workspace containing Genfile.toml. Defaults to ".".
--bind <uri>           Bind address (required). One of:
                         tcp://127.0.0.1:9000
                         unix:///tmp/cambium.sock
                         pipe://cambium                (Windows named pipe)
--precompiled          Boot from each gen's sibling <gen>.ir.json artifact (what
                       `cambium compile --write` / engine mode write) instead of
                       spawning `ruby compile.rb` — no Ruby needed on PATH. See
                       "Precompiled boot" below (#195).
--ir-dir <dir>         Like --precompiled, but every artifact lives flat under
                       <dir>/<basename>.ir.json (what `cambium compile --out-dir
                       <dir>` writes). Implies --precompiled; wins when both are
                       passed.
--allow-remote         Allow non-loopback tcp:// binds. The runner is unauthenticated
                       in v1; only pass when the orchestrator isolates the address.
--max-inflight <n>     Cap concurrent /v1/run dispatches; over-cap → 503 + overloaded.
                       Defaults to unlimited.
--run-timeout <s>      Per-call deadline. /v1/run that misses it → 504 + timeout.
                       Frees the inflight slot but does NOT cancel the underlying run.
                       Defaults to unlimited.
--shutdown-timeout <s> SIGTERM/SIGINT drain deadline. After this, lingering
                       connections are force-closed. Defaults to 30s.
```

## Wire format (locked at v1)

`POST /v1/run`:

```json
{
  "gen": "ResumeParser",
  "method": "analyze",
  "input": "<string | object | array>",
  "memory_keys": { "user_id": "abc" },
  "fired_by": "schedule:<id>",
  "include_trace": false
}
```

Success response (200):

```json
{
  "ok": true,
  "run_id": "run_20260510_...",
  "output": { "...": "..." },
  "trace": null
}
```

Failure response:

```json
{
  "ok": false,
  "run_id": "run_20260510_...",
  "error": {
    "kind": "validation_failed",
    "message": "schema validation exhausted after 3 repair attempts",
    "details": { "...": "..." }
  }
}
```

`run_id` is always present on the response — a real id when the runner produced one (success, validation_failed, budget_exhausted), `null` for pre-dispatch errors (`input_invalid`, `unknown_gen`, `unknown_method`, `tool_dispatch_failed`, `timeout`, `overloaded`, `booting`, `not_found`). Clients can always read `body.run_id`; correlate with the on-disk trace at `<workspace>/runs/<run_id>/trace.json` when non-null. `include_trace: true` additionally returns the trace JSON inline.

**Provider error bodies in `error.message`.** When a upstream provider returns an HTTP error, the redacted body is surfaced in `error.message` for diagnostic legibility (kind `runner_error` or `validation_failed`). Redaction strips credential-shaped tokens (bearer values, `sk-*`/`ak-*`-style prefixes, labelled key fields) but cannot strip reflected *prompt content* — a provider 400 that echoes part of the request will carry that fragment into the response. This is safe for single-tenant deployments (the normal case). Operators running `cambium serve` for multiple untrusted tenants should not expose raw `error.message` cross-tenant, or should apply additional scrubbing at the response boundary.

**Corrector warnings** (`CorrectAcceptedWithErrors`, etc.) live in the trace, not in the response body. Use `include_trace: true` or fetch `runs/<run_id>/trace.json` from disk if your client needs to surface them. A typed top-level `warnings` field on the response is a candidate for a future minor version.

`GET /v1/healthz`:

```http
GET /v1/healthz
→ 200 { "status": "ok", "gens": ["ResumeParser", ...], "version": "v1" }
→ 503 { "ok": false, "error": { "kind": "booting", ... } }    while pre-compile is running
```

`/v1/healthz` is **never** rate-limited or gated by `--max-inflight` — orchestrators have to be able to probe a saturated server.

### Versioning

The `/v1/` prefix is locked from the first release. Breaking wire-format changes go to `/v2/`. Additive response fields are NOT breaking — clients MUST ignore unknown fields. Renaming a field, removing one, or narrowing an enum IS breaking. This surface is one of the six the 1.0 promise covers — see [`COMPATIBILITY.md`](../../COMPATIBILITY.md) § Serve `/v1` wire format, which also explains why adding an `error.kind` value is a `/v2` boundary.

### error.kind enum (closed in v1)

| Kind | HTTP | When |
| -- | -- | -- |
| `unknown_gen` | 400 | gen name not in catalog |
| `unknown_method` | 400 | gen exists, method does not |
| `input_invalid` | 400 | malformed JSON, missing `gen` / `method`, oversize body |
| `validation_failed` | 500 | schema validation exhausted after repair attempts |
| `budget_exhausted` | 500 | `BudgetExceededError` caught by runGen. The response may carry a non-null `output` when the violation fired AFTER the model produced a final output that still validates against the contract — an unaudited artifact of a failed run, marked `trace.final.output_preserved: true`. Consumers MUST treat it as `ok: false`, never as a green run. |
| `tool_dispatch_failed` | 400 | unknown tool, unknown action, security violation (pre-flight) |
| `runner_error` | 500 | other runtime failures (document extraction, unexpected) |
| `timeout` | 504 | `--run-timeout` deadline missed |
| `overloaded` | 503 | `--max-inflight` cap hit |
| `booting` | 503 | server still pre-compiling at boot |
| `not_found` | 404 | unknown route |
| `output_ceiling` | 500 | the model hit its output ceiling; the response was truncated mid-output (RED-174) |

`output_ceiling` is distinct from `validation_failed` on purpose: nothing was
validated, because the model was cut off before it finished producing anything
to validate. It is distinct from `runner_error` because it is mechanically
recoverable — raise `max_tokens` on the gen (or narrow the `returns` schema)
and retry — and a caller can branch on a kind but not on a message string.

Adding a new kind is a v2 break. `output_ceiling` was added in the 0.10 window
precisely because that was the last release before the promise binds. The Python client (`cambium-client`) maps each 1:1 to an exception subclass.

## Catalog

`GET /v1/gens` (#197) is a self-describing catalog for consumers that want to *discover and compose* capabilities — agents, shims, generated skills — without reading source. It is additive on the `/v1` surface (see [`COMPATIBILITY.md`](../../COMPATIBILITY.md) § Serve `/v1` wire format) and introduces NO new `error.kind` values.

```http
GET /v1/gens
→ 200 { "version": "v1", "gens": [ { ...GenCatalogWireEntry }, ... ] }
```

Per entry:

```json
{
  "name": "ResumeParser",
  "kind": "gen",
  "description": "Extracts structured resume data from a document.",
  "methods": ["analyze"],
  "returns": {
    "analyze": { "$id": "ResumeParserOutput", "type": "object", "properties": { "...": "..." } }
  },
  "model": { "id": "anthropic:claude-...", "fallbacks": null },
  "budget": { "per_run": { "max_tokens": 4000 }, "per_tool": null },
  "egress": { "network": "allowlist", "allowlist": ["api.tavily.com"] },
  "exec": null,
  "example": { "gen": "ResumeParser", "method": "analyze", "input": "<document>" }
}
```

Field notes:

- **`kind`** — `"gen"` or `"pipeline"`, mirroring the Genfile section (`[exports.gens]` / `[exports.pipelines]`) the entry was declared in.
- **`description`** — the `describe "…"` IR field (#196, shipped in #248); `null` when the gen never declared it, or for any pipeline (pipelines have no `describe` primitive).
- **`methods`** — every method the catalog compiled for this entry (bare-mode `compile.rb` output, or the artifact's method map in precompiled boot). Pipelines are 1:1 (RED-374) — always exactly one.
- **`returns`** — a Draft-07 JSON Schema per method: the inline `returnSchema` (RED-419) when the gen declares one, or the schema resolved from `[types].contracts` for a `returns :Symbol` gen. Resolution reuses the exact functions serve boot's precompiled-mode contract preload already uses (`resolveGenfileContracts` + `loadContractsFromGenfile`) — no second contracts-discovery path. Resolution is best-effort: a missing `[types].contracts` declaration or a renamed export resolves to `null` for that method rather than failing the request (or boot) — the catalog is a read-only convenience surface. Pipeline IRs carry no `returnSchemaId`/`returnSchema` at all, so every pipeline method's entry is `null`.
- **`model`** — `null` for pipelines (a Pipeline IR has no single top-level model; each step's sub-gen declares its own). For a gen, `{ id, fallbacks }` — `fallbacks` is `null` when the gen declares a single model (RED-421).
- **`budget`** — `ir.policies.budget`, verbatim, `null` when undeclared. Gen-level and pipeline-level budgets are genuinely different shapes (`{per_run?, per_tool?}` per-slot ceilings for a gen vs. a flat `{tokens?, tool_calls?}` pipeline-level cap, RED-381) and are passed through as-is rather than unified — unifying them would invent a ceiling-semantics mapping the IR itself doesn't make. `_packs` (trace-only policy-pack provenance, not a ceiling) is stripped, whether the slot came from an inline declaration or a named pack (`security :pack_name` / `budget :pack_name`) — the wire entry never carries a `_packs` key.
- **`egress`** — a `none` / `allowlist` summary of `ir.policies.security.network` (RED-137), keyed on effective permissiveness rather than slot presence: no declared network slot, OR a declared slot whose allowlist is empty (an empty, non-wildcard allowlist is enforced deny-all by `network-guard.ts`), both report `{ "network": "none", "allowlist": null }` (AUD-197-3). A non-empty allowlist reports `{ "network": "allowlist", "allowlist": [...] }`. **Scope note (AUD-197-1):** this field reflects only the top-level `network:` slot — a gen or pipeline with `security exec: { network: ... }` or `unsafe_native: true` may have execution/network capability this field does not report; see `exec` below.
- **`exec`** — the `security exec:` slot (RED-213/RED-248), verbatim per-runtime; `null` when no `exec:` slot is declared. Pipelines can carry this too — `security` on a `Pipeline` inherits into sub-gens by default and routes through the same slot normalizer as a gen (RED-214) — so `exec` is not kind-gated the way `model` is. Shape: `{ runtime: string | null, unsafe_native: boolean, network: "none" | "allowlist" | "inherit" }`. `runtime` is the literal declared runtime (`"wasm"`, `"firecracker"`, `"native"`) or `null` when undeclared — never collapsed into a boolean. `unsafe_native` is the explicit sharp-knife opt-in flag. `network` mirrors the exec slot's OWN scoped `network:` sub-key — `"inherit"` when declared `:inherit`, `"allowlist"` when it grants at least one host, `"none"` when declared `:none`, undeclared, or declared with an empty allowlist (same effective-permissiveness rule as `egress`) — and is independent of, never folded into, the top-level `egress` field.
- **`example`** — one example `/v1/run` body using the entry's first method. Gen IRs carry exactly one context key (the `grounded_in` source, or `document`); the example's `input` is a placeholder string naming it. Pipeline IRs carry named `input` slots: a single slot mirrors the CLI's single-slot string convenience, multiple slots produce a placeholder object keyed by slot name (the multi-slot JSON-object convention `parsePipelineInputs` expects), and zero slots produce `""`.

**Never gated by `--max-inflight`, healthz-style.** `/v1/gens` is a cheap read over the catalog built once at boot from the same cached IRs `/v1/run` dispatches against — no new Ruby spawn, no per-request work. It sits in `handleRequest` above the `/v1/run` branch's inflight-cap check, exactly where `/v1/healthz` sits, so a server saturated at its `--max-inflight` cap still answers `/v1/gens` with 200. It is subject to the same boot gate as every other route (`503` + `error.kind: "booting"` while `compile.rb` bare-mode compilation is still running) — this is unchanged, existing behavior, not a new gate introduced for this route.

Out of scope for this route (non-goals): auth (serve's unauthenticated-in-v1 posture, unchanged), pagination, filtering. A CLI shim consuming this route (e.g. a `--catalog` flag) is downstream tooling, not part of this route's contract.

## Bind URI taxonomy

| Scheme | Form | Platforms |
| -- | -- | -- |
| `tcp://` | `tcp://host:port` (v6 in brackets: `tcp://[::1]:9000`) | All. |
| `unix://` | `unix:///abs/path` | Mac, Linux, Windows 10+ (AF_UNIX). |
| `pipe://` | `pipe://name` → `\\.\pipe\<name>` | Windows. |

Loopback enforcement: `tcp://` non-loopback hosts are refused without `--allow-remote`. The loopback set is `localhost`, `127.0.0.0/8`, `::1` (and the explicit-form IPv6 loopback). Everything else (`0.0.0.0`, `::`, RFC-1918 private ranges, public IPs, hostnames not in the set) is "remote" and requires the explicit opt-in.

The runner is **unauthenticated in v1**. The only thing standing between an open bind and the public internet is this guard plus the orchestrator's network isolation. Belt-and-suspenders.

Port `0` is allowed and means "OS picks a free port" — useful for tests; the actual port surfaces in the `RunServeAddress` returned by `handle.ready`.

## Lifecycle

```
boot:
  1. Load Genfile.toml → validate [exports.gens] AND [exports.pipelines]
     (RED-381 Phase F.3) shape (PascalCase keys, relative-and-inside-
     workspace paths, files exist on disk, .cmb.rb vs .pipeline.rb
     extension matches the declaring section). Names MUST be unique
     across the union; duplicates raise at boot with a clear pointer
     to both declaring sections.
  2. For each catalog entry (gen or pipeline), spawn `ruby compile.rb
     <path>` in bare mode. The Ruby compiler emits a {method → IR} map
     for every public user method; the server caches them all. Pipeline
     IRs carry `kind: "Pipeline"`; gen IRs have no kind field.
     — `--precompiled` / `--ir-dir` (#195): skip the Ruby spawn entirely
     and read each gen's `.ir.json` artifact off disk instead, through
     the same validator `cambium run --ir` uses (`ir-artifact.ts`). See
     "Precompiled boot" below — `[exports.pipelines]` is refused
     outright in this mode.
  3. Bind the HTTP listener (parseBind) and resolve `handle.ready`.

per-request:
  /v1/healthz: return catalog (or booting if pre-compile still running).
     The `gens` field contains the union of all gen + pipeline names.
  /v1/gens: return the catalog built once at boot (see "Catalog" above)
     — never gated by `--max-inflight`, same as healthz.
  /v1/run:
    a. validate body (`gen`, `method` strings; `input` JSON-coercible).
    b. look up cached IR by (gen, method); 400 with unknown_gen /
       unknown_method on miss. The wire format's `gen` field carries
       the catalog name regardless of kind — gens and pipelines share
       the same `/v1/run` surface, the server routes by IR kind.
    c. clone IR, inject `body.input` into ir.context.<source>. For
       pipeline IRs, the inject path writes the input to
       ir.context._pipeline_arg (the single context key compile.rb
       stamps); `parsePipelineInputs` in the pipeline runtime maps it
       to the declared input slots at dispatch.
    d. dispatch by IR kind: `kind === "Pipeline"` → `runPipelineFromIr`;
       otherwise → `runGenFromIr`. Both run with cwd = workspaceDir
       so `runs/` artifacts land under the workspace.
    e. map result.failureKind → wire error.kind; serialize JSON. Both
       paths return RunGenResult-shaped objects, so error envelope
       construction is shared.
  other: 404 + not_found.

shutdown (SIGTERM/SIGINT):
  1. Stop accepting new connections.
  2. Wait on inflight handlers + server.close() up to --shutdown-timeout.
  3. On deadline: server.closeAllConnections() to force-close lingering
     sockets so close() resolves promptly.
  4. Process exits cleanly.
```

Crash recovery = container restart. The runner does not attempt to resume in-flight runs — RED-241's "no new primitive" stance plus the existing scheduled-fire model already cover the cases that need it.

## Compile-at-boot via `compile.rb` bare mode

Ruby `compile.rb` accepts a no-`--method` form that emits a JSON map of every public user method's IR (RED-360). Serve mode boots by calling this once per gen; the compile cost (~50–100 ms per gen) is paid at startup, not per request.

Single-method gens still get a 1-entry map (always-map shape, never bare IR). With `--method X`, behavior is unchanged: emit a single IR. Existing engine-mode build steps that already pass `--method` keep working bit-for-bit.

### Locating `compile.rb`

The Ruby compiler ships in the `@redwood-labs/cambium` CLI package alongside `cli/`. When `cambium serve` is invoked through the CLI bin, the path is computed relative to `cli/serve.mjs` — `node_modules/@redwood-labs/cambium/ruby/cambium/compile.rb` — so it resolves regardless of where npm hoists the package. Library callers of `runServe` who skip the CLI can pass the path explicitly:

```ts
import { runServe } from '@redwood-labs/cambium-runner';

runServe({
  workspaceDir,
  bind,
  compileRb: '/path/to/ruby/cambium/compile.rb',  // option, highest precedence
});
```

Precedence chain (#242: shared with `runGenFromIr`'s `enrich` sub-agent spawn and `runPipelineFromIr`, see `compile-rb.ts#resolveCompileRb`): `opts.compileRb` → `process.env.CAMBIUM_COMPILE_RB` → a `createRequire` sibling lookup of the `@redwood-labs/cambium` package (the link that makes this work under a standard npm/pnpm/yarn install) → a monorepo-relative fallback used for in-tree tests. The env var is a deployment-time escape hatch for operators who unpack the CLI and the runner in non-standard layouts; production callers should prefer the explicit option (RED-376).

## Boot fail-fast

If ANY `[exports.gens]` entry fails to compile (Ruby syntax error, missing referenced schema, etc.), the server fails to start with a clear error. Half-loaded servers — where some gens work and others fail at first request — are NOT a state the runtime allows. Operators see compile errors at boot, not as 500s in production traffic.

In precompiled mode (`--precompiled` / `--ir-dir`, #195) the same stance covers a wider failure surface — each of the following fails `ready` before the listener binds, never as a 500 at first request:

- A declared gen's artifact is missing. Every missing artifact is listed in one error (mixed catalogs — some resolved, some not — are not a thing).
- The artifact is malformed JSON, over 50 MB, or an unsupported/missing compiler `version`; a `returnSchemaId` that is not an identifier (or is a reserved property name), or a memory decl whose `name`/`scope` is not a safe directory segment.
- The IR is not closed — it still needs Ruby at run time (a Pipeline, an `enrich` gen, or a retro memory-write agent). `[exports.pipelines]` is refused outright at catalog load for the same reason.
- A symbol-form gen (`returns :Symbol`) is loaded but its workspace declares no `[types].contracts`, **or** the declared contracts module does not export the gen's `returnSchemaId` — boot imports the contracts module for every gen that needs one and checks the export is present (own-property), so a stale or hand-edited artifact fails here, not on its first request (AUD-002).

## Precompiled boot (`--precompiled` / `--ir-dir`, #195)

The same Genfile serves both dev (compile at boot) and prod (`--precompiled`) — config names the gens, the environment decides how they're served, and the choice is visible on the process's own command line. This is the `assets:precompile` shape, not a second dialect of `[exports.gens]`.

**Artifact location.** For `Name = "app/gens/x.cmb.rb"`:

| Flag | Artifact resolved at |
| -- | -- |
| `--precompiled` | `app/gens/x.ir.json` (sibling of the declared `.cmb.rb`) — what `cambium compile --write` / engine mode write. |
| `--ir-dir <dir>` | `<dir>/x.ir.json` (flat, by basename) — what `cambium compile --out-dir <dir>` writes. Implies `--precompiled`; wins when both flags are passed. |

In either mode, the declared `.cmb.rb` need not exist on disk — a shipped workspace can carry `Genfile.toml` + `.ir.json` artifacts + runtime `app/` plugin dirs (`app/correctors/`, `app/tools/`, …) with no Ruby source and no Ruby on PATH at all. The catalog value must still end in `.cmb.rb`, though — the Genfile names gens, not artifact files.

**Closed-IR rule.** A precompiled artifact must be a **closed** gen IR: no pipeline, no `enrich`, no `writes_memory_via` retro agent. Each of those spawns Ruby to compile a sub-agent's IR at request time, which would make "no Ruby on PATH" a per-gen surprise instead of a whole-process property. Refused at boot (see "Boot fail-fast" above); lifting this is a tracked follow-up (see [`N - Precompiled IR Distribution (#195)`](N%20-%20Precompiled%20IR%20Distribution%20%28%23195%29.md)).

**Symbol-form gens.** `returns do … end` (RED-419) gens carry their schema inline and need nothing else. `returns :Symbol` gens need a contracts module — declare `[types].contracts` in the Genfile and ship the contracts file alongside the artifacts, or switch the gen to an inline schema.

**Anchoring.** Discovery for tools/actions/providers/log sinks/correctors/contracts is anchored on the **workspace** (`--workspace`) in precompiled mode, not on the artifact's `entry.source` — a build-machine path that has no reason to exist (or to mean anything) on the machine running the shipped artifact. Compile-at-boot mode is unaffected (no `appRoot` is passed; behavior is byte-identical to before #195).

**Freshness is the operator's build step, not serve's.** There is no mtime check between a `.cmb.rb` and its artifact — package installs and fresh git checkouts stamp files in an arbitrary order, so a mtime comparison would produce false "stale" failures. Serve logs `[cambium serve] precompiled: <n> gen(s) from <where>` at boot so the mode — and which artifacts it loaded — is visible to the operator. A content-digest staleness check would need an additive IR field and a corpus regeneration; deferred (see the design note).

**Byte-identical responses.** The same workspace, requested the same way, returns identical `/v1/healthz` and `/v1/run` bodies (modulo `run_id`) whichever way it booted — the artifact file **is** the same bytes `compileBare` would have produced (`cambium compile --write` / `--out-dir` and serve's default `compileBare` both spawn `ruby compile.rb` in bare mode; the artifact is that stdout, saved).

## Concurrency

Node is single-threaded but `runGen` is async throughout — N concurrent calls share the event loop. Provider rate limits remain the bottleneck; `--max-inflight` is the *server-side* cap (returns 503 + `overloaded` when full).

`--max-inflight` defensively treats `0` and negative values as "unlimited" rather than "block everything," so a misconfigured operator can't permanently brick the server.

## Per-call deadline

`--run-timeout <seconds>` races each `/v1/run` against a deadline. On timeout the server returns 504 + `error.kind=timeout` and **frees the inflight slot immediately** — the underlying `runGen` call continues in the background (the runner has no cooperative cancellation in v1) but its result is dropped.

Important interaction: timeout decrementing the inflight counter is what prevents a slow-but-not-cancellable gen from permanently exhausting `--max-inflight`. The leaked promise's eventual resolution is `.catch`d so a post-timeout rejection doesn't surface as an unhandled rejection.

Caveat for operators: a misbehaving long-running gen still burns model spend after the timeout fires. Cooperative cancellation is a future runtime concern.

## Trace artifacts

Per-call artifacts land at `<workspace>/runs/<run_id>/{ir.json,trace.json,output.json}` — exactly the same on-disk contract as `cambium run`. Set `include_trace: true` in the request body to additionally return the trace inline (read from disk after the run completes); the run_id always lets the caller fetch the trace separately.

Run-id format is `run_<UTC>_<rand>` (matches `runGenFromIr`'s existing scheme).

## Polyglot client surface

The wire format is the contract; clients are thin. The Cambium monorepo's first-party Python client is RED-361 (Phase 2 of the Serve Mode work) — `pip install cambium-client`, sync + async, `httpx`-based, exception subclass per `error.kind`. Other languages can hit the HTTP API directly.

## Architecture

```
packages/cambium-runner/src/
  ir-artifact.ts   # #195: shared IR-artifact reader (version gate, structural
                   #   checks, DEC-001 closed-IR rule) — serve boot AND
                   #   `cambium run --ir` both load compiler output through this
  ir-artifact.test.ts
  serve/
    bind.ts          # URI parser (tcp/unix/pipe) + loopback enforcement
    bind.test.ts
    gen-catalog.ts   # Genfile.toml [exports.gens] loader + path validation;
                     #   #195: precompiled artifact resolution (sibling / --ir-dir)
    gen-catalog.test.ts
    serve.ts         # node:http server, runGen dispatch, error mapping
    serve.test.ts    # e2e + unit tests covering happy + every error.kind +
                     #   the #195 precompiled-boot describe block

cli/
  serve.mjs        # argv parsing, runServe, SIGTERM/SIGINT drain, --precompiled/--ir-dir
  cambium.mjs      # cambium serve case in main switch; cambium run --ir (#195)
```

The runner package's public surface includes `runServe`, `parseBind`, `RunServeOptions`, `RunServeHandle`, and the `BindTarget` / `ErrorKind` type aliases — engine-mode hosts that want to embed the server have the same entry point as the CLI.

## Out of scope (v1)

These are documented non-goals, not "not yet built." Each is a deliberate choice with reasoning:

- **Authentication.** No bearer tokens, mTLS, OIDC, or anything stronger than network isolation. Operators run serve mode behind a trusted Docker network or on loopback. Cross-host hosting needs a real auth design and is a v1.5 conversation.
- **Hot-reload of gen files.** Operators bounce the process. A `--watch` flag is quality-of-life, not correctness.
- **Multi-workspace per server.** One server, one workspace. Run multiple if needed.
- **Streaming traces.** HTTP request/response only in v1. SSE/WebSocket is v1.5+ for observability dashboards.
- **Run cancellation.** No `DELETE /v1/runs/<id>` endpoint; the runner has no cooperative cancellation. `--run-timeout` is a timeout, not a cancel.
- **Cross-host TLS.** Operators terminate at a reverse proxy if needed.
- **Embedding the runner inside Python via FFI / PyO3.** Would split the implementation — every Cambium invariant becomes a two-language audit. Serve mode is the answer.
- **Distributed tracing across multiple `cambium serve` instances.** Per-server traces only.
- **Resource quotas (per-caller, per-IP, per-tenant).** Orchestrator's job, not the runner's.

## Deferred (post-v1, not non-goals)

Items the original RFC said we'd ship but that didn't pull their weight on closer inspection:

- **Memory handle pool.** The original RFC posited an LRU pool for SQLite handles to keep a long-lived process from accumulating file descriptors. On closer reading: the existing `runGen` lifecycle already opens handles in `readMemoryForRun` and closes them via `closeBackends` at end-of-run, so handles do **not** accumulate across `runGen` calls. A pool would be a performance optimization (~1–5 ms saved per call), not a correctness fix. Without measured pressure showing per-call open cost is a bottleneck, building the pool is premature optimization. Revisit when real serve-mode traffic shows where the cost actually hurts; cache shape stays compatible (Map keyed by bucket path) so the addition is non-disruptive.

## See also

- [[C - Runner (TS runtime)]] — the runtime serve mode wraps unchanged.
- [[C - IR (Intermediate Representation)]] — the cache contents.
- [[C - Trace (observability)]] — the trace shape `include_trace` returns inline.
- [[D - Packages & Workspaces (Scale-Invariant)]] — `[exports.gens]` is the gen catalog serve mode preloads.
- [[S - Tool Sandboxing (RED-137)]] — the dispatch invariants serve mode does NOT relitigate.
- [[N - App Mode vs Engine Mode (RED-220)]] — engine-mode embedding context this builds on.
- [[N - Engine-Mode Corrector Registry Isolation (RED-281)]] — per-`runGen` isolation that makes serve mode's "many calls, one process" safe.
- [[N - Precompiled IR Distribution (#195)]] — the full producer↔consumer symmetry, the shipped-workspace layout contract, and `cambium run --ir`'s equivalent boot.
- [[C - MCP Mode]] — `cambium mcp`: an MCP-stdio adapter that boots this HTTP core in-process on a private socket and relays `/v1/gens` + `/v1/run` into MCP's `tools/list` / `tools/call` shape (#198).
