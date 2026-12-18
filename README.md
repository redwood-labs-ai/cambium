# Cambium

**Rails for generation engineering.** Write LLM programs in readable Ruby DSL, compile to auditable JSON, run with typed contracts, tools, repair loops, and full tracing.

```ruby
class Analyst < GenModel
  model "omlx:gemma-4-31b-it-8bit"
  system :analyst
  returns AnalysisReport

  uses :web_search, :calculator
  corrects :math

  budget per_run: { max_calls: 4 }
  grounded_in :document, require_citations: true

  def analyze(document)
    generate "analyze incident transcript" do
      with context: document
      returns AnalysisReport
    end
  end
end
```

That's a complete, runnable LLM program. The Ruby compiler turns it into JSON IR. The TS runner handles generation, validation, repair, tool calls, citations, and budget tracking.

## Install

```bash
# CLI (Ruby DSL + scaffolders + `cambium run`)
npm install -g @redwood-labs/cambium

# OR: library only (engine-mode hosts that compose IR and invoke runGen directly)
npm install @redwood-labs/cambium-runner
```

### Prerequisites

- **Node.js >=22.19.0** — see [`COMPATIBILITY.md`](COMPATIBILITY.md) § Runtime requirements
- **Ruby 3.0+** with the `json` gem (`gem install json` if missing) — Cambium ships the Ruby compiler; the Ruby runtime itself is a user-side prerequisite
- An LLM provider — one of:
  - **oMLX** (OpenAI-compatible): set `CAMBIUM_OMLX_BASEURL` (default `http://localhost:8080`), optional `CAMBIUM_OMLX_API_KEY`
  - **Ollama**: set `CAMBIUM_OLLAMA_BASEURL` (default `http://localhost:11434`)
  - **Anthropic**: set `ANTHROPIC_API_KEY` (or `CAMBIUM_ANTHROPIC_API_KEY`); optional `CAMBIUM_ANTHROPIC_BASEURL`. Use model ids like `"anthropic:claude-sonnet-4-6"`. Prompt caching is applied automatically to system prompts + tool definitions.
  - **Custom** (RED-393): point at any other endpoint — Bedrock, Azure OpenAI, OpenRouter, a self-hosted gateway — by dropping a file at `app/providers/<name>.ts` that `export default`s a provider (the filename becomes the model-id prefix). Use the `openaiCompatible` / `anthropicCompatible` factories for the common base-URL+auth swap, or `defineProvider` for full control. Zero new dependencies. See [`N - Model Identifiers`](docs/GenDSL%20Docs/N%20-%20Model%20Identifiers.md) § Custom providers.

Run `cambium doctor` to verify your environment.

## 5-minute quickstart

```bash
# 1. Create a new workspace
cambium init my-project && cd my-project
npm install                # the scaffold ships a package.json; this installs it

# 2. Scaffold an agent (includes a returns do … end block + system prompt)
cambium new agent MyAnalyst
#    Edit the `returns do` block in app/gens/my_analyst.cmb.rb to declare
#    your output fields — no hand-written TypeScript needed.
#    (`cambium new schema` is the escape hatch if the block vocabulary
#    doesn't cover your schema.)

# 3. Edit the system prompt
#    - app/systems/my_analyst.system.md: write the agent's role

# 4. Run it
echo "hello world" > fixture.txt
CAMBIUM_OMLX_API_KEY=<key> cambium run \
  app/gens/my_analyst.cmb.rb \
  --method analyze \
  --arg fixture.txt

# 5. Inspect the trace
cambium inspect            # local browser viewer over runs/ (or: cat runs/<run_id>/trace.json | jq .)
```

## Key features

- **Typed contracts** — TypeBox schemas define output shape; AJV validates before the output propagates.
- **Repair loops** — Failed validation triggers targeted repair with configurable stop conditions. Declare a cheaper `repair` model in `app/config/models.rb` and structural repair passes run there instead of on your frontier model (RED-176).
- **Tool use** — Declared, permissioned, logged, SSRF-guarded fetch with IP pinning and per-call budgets. Plugin pattern for app tools; bundled policy packs for shared security postures.
- **Citation enforcement** — `grounded_in` verifies quotes exist verbatim in source documents.
- **Tool-result grounding** — `grounded_in_tools fields: [...]` (#274) verifies an agentic gen's numeric output against the tool results its own run dispatched, so a fabricated figure fails the run instead of shipping `ok: true`.
- **Agentic multi-turn** — Models that need mid-generation tool calls get a full conversation loop.
- **Decision mode** — `mode :decision` routes forced-choice/yes-no gens through a lightweight decision model (built-in `typesafe` provider, Jev) instead of a frontier LLM. The `returns do … end` block IS the question set; output carries the answer(s) plus a `_decision` confidence/probabilities envelope, readable from a pipeline as a value lookup (#275).
- **Memory** — `memory :conversation, strategy: :sliding_window` (or `:log`, `:semantic`) persists across runs; SQLite-backed, vec-search capable, optional deps.
- **Full tracing** — Every run produces a `trace.json` with every step, token counts, tool calls, and timing.
- **Replay** — `cambium replay <run-id>` re-runs the validate / repair / correct / grounding tail against a prior run's candidate output, skipping the expensive Generate. Iterate on correctors and grounding without re-paying for model calls; `--edit` to hand-fix the candidate first. For **pipelines**, it resumes from the first incomplete operator (`--from-op <id>` to override), reusing outputs already recorded rather than re-running succeeded steps. The trace is the savepoint.
- **Promote** — `cambium promote <run-id>` turns a prior run into permanent regression armor in one move: writes its input into `<app>/examples/fixtures/`, mints a deterministic `--mock` snapshot, and wires (or extends) the matching golden test — passing immediately, no hand edits. Never copies a real run's output (a fresh mock mint is the only snapshot a `--mock`-asserting golden can pass against); `--force` to refresh an existing fixture/snapshot without ever rewriting a hand-edited test file (#199).
- **Trace viewer** — `cambium inspect` starts a local browser UI over `runs/` — an SVG execution graph with nested pipeline lanes (step / fan_out / branch_on), status colors, per-node meta/output, and live SSE refresh when a new run lands. Read-only, localhost-only, zero dependencies. The trace is the data structure; the viewer is just a lens on it.
- **Correctors** — Deterministic post-processing (math, dates, currency, citations, field_values, tool_values) with automatic repair loops. `grounded_in verify: :field_values` cross-checks extracted output values against the source document.
- **Signals + triggers** — Extract data from outputs and fire deterministic actions.
- **Budget tracking** — Token limits, tool call caps, time limits. Exceeded budgets fail safely.
- **Scheduled runs** — `cron :daily, at: "9:00"` declares the schedule; `cambium schedule compile` emits deploy manifests for your platform (k8s CronJob, crontab, systemd, GitHub Actions, Render Cron).
- **Orchestration layer** — `Pipeline` primitive composes multiple sub-gens via `step` (sequential), `fan_out` (parallel branches with concurrency / threshold / failure modes), and `branch_on :signal` (deterministic conditional routing). Rollup IR / trace / budget owned by the framework; zero inference at the orchestration layer — the DSL compiles to a deterministic IR DAG, LLM calls happen only inside sub-gens. Pipeline-shared intra-run memory bucket via `scope: :pipeline_run`. RED-374 design / RED-381 impl.
- **Observability** — `log :datadog` ships run + step events with a framework-owned severity mapping so monitors key off real run state.
- **Serve mode** — `cambium serve --workspace <path> --bind tcp://127.0.0.1:9000` hosts every gen in a workspace as a long-lived HTTP server (RED-360). Locked v1 wire format (`POST /v1/run` + `GET /v1/healthz` + `GET /v1/gens`, a self-describing catalog for discovery/composition, #197); `--max-inflight`, `--run-timeout`, and `--shutdown-timeout` for ops. The transport for non-Node hosts (FastAPI, Django, Go, Elixir) — anything that speaks HTTP + JSON. First-party Python client: `pip install cambium-client` (RED-361; sync + async, one exception per `error.kind`). `--precompiled`/`--ir-dir` boot from compiled `.ir.json` artifacts instead of spawning Ruby, for target machines with no Ruby installed (#195).
- **Distribution** — authoring a gen needs Ruby; running one doesn't. `cambium compile --write`/`--out-dir` produces `.ir.json` artifacts a Ruby-free machine can execute directly — `cambium serve --precompiled`/`--ir-dir`, or `cambium run --ir <file.ir.json>` for a one-shot (#195).
- **MCP mode** — `cambium mcp --workspace <path>` speaks MCP over stdio: every gen×method becomes a typed tool (`<GenName>__<method>`, input/output schemas derived from `/v1/gens`), so any MCP host (Claude Desktop, Claude Code, an IDE agent panel) can call your gens with zero glue code. Adapter over `cambium serve`'s HTTP core on a private per-process socket — same dispatch, same `error.kind` enum, relayed verbatim as a tool result on failure. `--precompiled`/`--ir-dir`/`--mock` supported (#198).

## How it works

```
.cmb.rb (Ruby DSL)
    │
    ▼  compile.rb (Ruby)
JSON IR (intermediate representation)
    │
    ▼  @redwood-labs/cambium-runner (TypeScript)
┌─────────────────────────────────┐
│  Generate → Validate → Repair   │
│       ↓                         │
│  Correct → Ground → Signals     │
│       ↓                         │
│  Agentic tool loop (optional)   │
└─────────────────────────────────┘
    │
    ▼
output.json + trace.json
```

## Documentation

Full documentation is in [`docs/GenDSL Docs/`](docs/GenDSL%20Docs/) — a knowledge graph of primitives, compilation semantics, and design notes. Start with:

- [`00 - Getting Started.md`](docs/GenDSL%20Docs/00%20-%20Getting%20Started.md)
- [`01 - Core Concepts.md`](docs/GenDSL%20Docs/01%20-%20Core%20Concepts.md)
- [`Generation Engineering DSL — Docs Map`](docs/GenDSL%20Docs/Generation%20Engineering%20DSL%20%E2%80%94%20Docs%20Map%20%28Knowledge%20Graph%29.md)

The 1.0 compatibility promise — which surfaces semver covers, what "additive" means per surface, and the deprecation register — is at the repo root:

- [`COMPATIBILITY.md`](COMPATIBILITY.md)

## Engine mode

Host projects that want to compose Cambium IR and invoke the runtime directly (rather than via the CLI) use `@redwood-labs/cambium-runner` as a library:

```ts
import { runGen } from '@redwood-labs/cambium-runner';
import * as schemas from './schemas.js';

const result = await runGen({ ir, schemas, mock: false });
if (result.ok) {
  console.log(result.output);
}
```

See `docs/GenDSL Docs/N - App Mode vs Engine Mode (RED-220).md` for the full host-integration shape.

## CI Review

Cambium reviews Cambium PRs with its own two-stage pipeline
(`packages/cambium/app/pipelines/cambium_ci_review.pipeline.rb`):
Stage 1 (`CambiumDiffAnalyzer`) classifies the diff; Stage 2
(`CambiumPrReviewer`) judges the analysis AND the diff itself and posts a
typed verdict as a PR comment. It runs on every PR via
`.forgejo/workflows/ci-review.yml`.

**Manual recipe** — reproduce the CI review locally, byte-for-byte. The
same scripts the workflow calls are used, so a local run matches CI:

```sh
BASE_SHA=<base-sha-or-branch>   # e.g. origin/main
scripts/build-review-input.sh "$BASE_SHA" /tmp/pr.diff
git diff --name-only -z "$BASE_SHA"...HEAD > /tmp/pr-changed-files.txt
node scripts/ci-review-input.mjs /tmp/pr.diff \
  < /tmp/pr-changed-files.txt > /tmp/pipeline-input.json
node cli/cambium.mjs run \
  packages/cambium/app/pipelines/cambium_ci_review.pipeline.rb \
  --method review --arg /tmp/pipeline-input.json --out /tmp/review.json
# Deterministic verdict ceiling (#320/#336): when the diff body was
# clipped at the byte cap, `approve` is unavailable — the workflow runs
# the same call after the pipeline.
node scripts/apply-verdict-ceiling.mjs /tmp/review.json /tmp/pr.diff
```

Without `CAMBIUM_OMLX_BASEURL` set, pass `--mock` to the `cambium run`
line (canned response). With a reachable oMLX endpoint serving the
`:default` model from `packages/cambium/app/config/models.rb`, the
pipeline runs a real review. The review input's exclusions, widest-that-
fits `-U` context, and metadata header are all in
`scripts/build-review-input.sh` — do not hand-roll the diff.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the project structure, development loop, and architecture notes.

## License

MIT — see [`LICENSE`](LICENSE).
