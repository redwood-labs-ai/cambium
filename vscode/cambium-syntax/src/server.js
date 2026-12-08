const {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  CompletionItemKind,
  MarkupKind,
} = require('vscode-languageserver/node');
const { TextDocument } = require('vscode-languageserver-textdocument');
const fs = require('fs');
const path = require('path');
const { listSchemaNames } = require('./schema-names'); // #255

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

// ── Workspace scanning ────────────────────────────────────────────────

let workspaceRoot = '';
let appPkgRoot = '';     // resolved from workspaceRoot via detectAppPkgRoot (RED-286)
let systemPrompts = {};  // name → { path, content }
let toolDefs = {};       // name → { path, description }
let actionDefs = {};     // name → { path, description }              -- RED-212
let correctorFiles = {}; // name → { path, origin: 'framework' | 'app' }
let schemaExports = {};  // name → { path, line }
let signalDefs = {};     // name → line (per-file extract declarations)
let policyPacks = {};    // name → { path, content }                  -- RED-214
let memoryPools = {};    // name → { path, content }                  -- RED-215
let modelAliases = {};   // alias → { path, line, value }             -- RED-237
let logProfiles = {};    // name → { path, content }                  -- RED-302
let pipelineDefs = {};   // className → { path, content, basename }   -- RED-381
let providerDefs = {};   // prefix → { path }  (app/providers/*.ts)   -- RED-393

// RED-393: framework built-in model providers, keyed by model-id prefix.
// App providers under app/providers/*.ts extend this set; an app provider
// with the same prefix shadows a built-in (matches the runtime registry
// order). Feeds model-id completion / hover / go-to-def for the literal
// `model "<prefix>:<name>"` (and `embed: "<prefix>:<name>"`) form.
const BUILTIN_PROVIDERS = {
  anthropic: 'claude-* via the Anthropic API (ANTHROPIC_API_KEY)',
  omlx: 'OpenAI-compatible / oMLX endpoint (CAMBIUM_OMLX_BASEURL)',
  ollama: 'local Ollama (the default when no prefix is given)',
};

// RED-286: inline Genfile shape detection. CommonJS LSP can't
// easily import the .mjs helper in cli/workspace-shape.mjs; ~25 lines
// of duplication buys simpler packaging. Keep the two in sync if you
// change one — the contract is small (the return shape is all the
// callers depend on).
//
// Classification is regex-based rather than full TOML parsing because
// the LSP has no TOML dep today and only needs the section names.
// Section headers are line-anchored so a `# [workspace] in the docs`
// comment doesn't false-match.
function detectAppPkgRoot(rootDir) {
  if (!rootDir) return null;
  const genfile = path.join(rootDir, 'Genfile.toml');
  if (fs.existsSync(genfile)) {
    const content = fs.readFileSync(genfile, 'utf8');
    if (/^\s*\[workspace\]/m.test(content)) {
      return { shape: 'workspace', appPkgRoot: path.join(rootDir, 'packages/cambium') };
    }
    if (/^\s*\[package\]/m.test(content)) {
      return { shape: 'package', appPkgRoot: rootDir };
    }
  }
  // Legacy fallback — no Genfile but a packages/cambium/ subdir.
  if (fs.existsSync(path.join(rootDir, 'packages', 'cambium'))) {
    return { shape: 'workspace', appPkgRoot: path.join(rootDir, 'packages/cambium') };
  }
  return null;
}

// RED-289: walk workspaceRoot looking for engine folders. Three spots:
//   - workspaceRoot itself (user opened the engine dir directly)
//   - workspaceRoot/cambium/<name>/ (the RED-220 design-note convention)
//   - workspaceRoot/packages/<name>/ (unusual but supported)
// Engines deeper than one level down are ignored — if that becomes a
// real use case, widen the walk. Graceful against readdirSync failures
// on permission-denied or non-directory paths.
function findEngineFolders(root) {
  const found = [];
  if (!root) return found;
  if (fs.existsSync(path.join(root, 'cambium.engine.json'))) {
    found.push(root);
  }
  for (const subdir of ['cambium', 'packages']) {
    const parent = path.join(root, subdir);
    if (!fs.existsSync(parent)) continue;
    let entries;
    try { entries = fs.readdirSync(parent); } catch { continue; }
    for (const entry of entries) {
      const candidate = path.join(parent, entry);
      if (fs.existsSync(path.join(candidate, 'cambium.engine.json'))) {
        found.push(candidate);
      }
    }
  }
  return found;
}

// RED-289: scan an engine folder — every surface lives as a sibling of
// the gen (tool.json, action.json, corrector.ts, policy.rb, pool.rb,
// system.md, schemas.ts). Merges into the same module-global state
// that app-mode scans write to, so hover/goto works on engine siblings
// without caring about mode. Name collisions: engine siblings win
// (scanned after app-mode), matching "most-local source of truth".
async function scanEngineFolder(engineDir) {
  let entries;
  try { entries = fs.readdirSync(engineDir); } catch { return; }

  for (const f of entries) {
    const full = path.join(engineDir, f);

    if (f.endsWith('.system.md')) {
      const name = f.replace('.system.md', '');
      try {
        systemPrompts[name] = { path: full, content: fs.readFileSync(full, 'utf8').trim() };
      } catch {}
      continue;
    }
    if (f.endsWith('.tool.json')) {
      const name = f.replace('.tool.json', '');
      try {
        const def = JSON.parse(fs.readFileSync(full, 'utf8'));
        toolDefs[name] = { path: full, description: def.description ?? '' };
      } catch {}
      continue;
    }
    if (f.endsWith('.action.json')) {
      const name = f.replace('.action.json', '');
      try {
        const def = JSON.parse(fs.readFileSync(full, 'utf8'));
        actionDefs[name] = { path: full, description: def.description ?? '' };
      } catch {}
      continue;
    }
    if (f.endsWith('.corrector.ts')) {
      const name = f.replace('.corrector.ts', '');
      correctorFiles[name] = { path: full, origin: 'engine' };
      continue;
    }
    if (f.endsWith('.provider.ts') && !f.endsWith('.provider.d.ts') && !f.endsWith('.provider.test.ts')) {
      // RED-424: engine-mode custom provider. Basename minus `.provider` is the
      // model-id prefix; merges into the same providerDefs map app-mode writes.
      const name = f.slice(0, -'.provider.ts'.length);
      providerDefs[name] = { path: full };
      continue;
    }
    if (f.endsWith('.policy.rb')) {
      const name = f.replace('.policy.rb', '');
      try {
        policyPacks[name] = { path: full, content: fs.readFileSync(full, 'utf8').trim() };
      } catch {}
      continue;
    }
    if (f.endsWith('.pool.rb')) {
      const name = f.replace('.pool.rb', '');
      try {
        memoryPools[name] = { path: full, content: fs.readFileSync(full, 'utf8').trim() };
      } catch {}
      continue;
    }
  }

  // Schema exports from schemas.ts — engine-mode equivalent of
  // app-mode's src/contracts.ts scan below. Routed through the shared
  // classifier's export listing (#255) rather than an inline regex.
  const schemasPath = path.join(engineDir, 'schemas.ts');
  if (fs.existsSync(schemasPath)) {
    try {
      const content = fs.readFileSync(schemasPath, 'utf8');
      for (const { name, line } of await listSchemaNames(workspaceRoot, content)) {
        schemaExports[name] = { path: schemasPath, line };
      }
    } catch {}
  }
}

async function scanWorkspace() {
  if (!workspaceRoot) return;
  const shape = detectAppPkgRoot(workspaceRoot);
  const engineFolders = findEngineFolders(workspaceRoot);

  // Neither app mode nor engine mode visible → truly a non-Cambium
  // project that happens to have a .cmb.rb open. Skip all scans quietly.
  if (!shape && engineFolders.length === 0) { appPkgRoot = ''; return; }

  appPkgRoot = shape?.appPkgRoot ?? '';

  // Reset state — scans rebuild from disk on every `onDidChangeContent`.
  systemPrompts = {};
  toolDefs = {};
  actionDefs = {};
  correctorFiles = {};
  schemaExports = {};
  policyPacks = {};
  memoryPools = {};
  modelAliases = {};
  logProfiles = {};
  pipelineDefs = {};
  providerDefs = {};

  // App-mode scans gated on appPkgRoot being set. When workspaceRoot
  // is ITSELF an engine folder (e.g. user opened the engine dir
  // directly), detectAppPkgRoot returns null and all app-mode scans
  // are skipped — engine scans below handle everything.
  if (!appPkgRoot) {
    // Skip to engine scans.
    for (const engineDir of engineFolders) await scanEngineFolder(engineDir);
    return;
  }

  // Scan system prompts
  const systemsDir = path.join(appPkgRoot, 'app/systems');
  if (fs.existsSync(systemsDir)) {
    for (const f of fs.readdirSync(systemsDir)) {
      if (!f.endsWith('.system.md')) continue;
      const name = f.replace('.system.md', '');
      const fullPath = path.join(systemsDir, f);
      const content = fs.readFileSync(fullPath, 'utf8').trim();
      systemPrompts[name] = { path: fullPath, content };
    }
  }

  // Scan policy packs (RED-214)
  const policiesDir = path.join(appPkgRoot, 'app/policies');
  if (fs.existsSync(policiesDir)) {
    for (const f of fs.readdirSync(policiesDir)) {
      if (!f.endsWith('.policy.rb')) continue;
      const name = f.replace('.policy.rb', '');
      const fullPath = path.join(policiesDir, f);
      const content = fs.readFileSync(fullPath, 'utf8').trim();
      policyPacks[name] = { path: fullPath, content };
    }
  }

  // Scan memory pools (RED-215)
  const poolsDir = path.join(appPkgRoot, 'app/memory_pools');
  if (fs.existsSync(poolsDir)) {
    for (const f of fs.readdirSync(poolsDir)) {
      if (!f.endsWith('.pool.rb')) continue;
      const name = f.replace('.pool.rb', '');
      const fullPath = path.join(poolsDir, f);
      const content = fs.readFileSync(fullPath, 'utf8').trim();
      memoryPools[name] = { path: fullPath, content };
    }
  }

  // Scan pipelines (RED-381). Maps PascalCase class name → file info so
  // `gen:` kwargs on pipeline operators can autocomplete against the
  // workspace's declared pipeline classes too (alongside gen classes).
  const pipelinesDir = path.join(appPkgRoot, 'app/pipelines');
  if (fs.existsSync(pipelinesDir)) {
    for (const f of fs.readdirSync(pipelinesDir)) {
      if (!f.endsWith('.pipeline.rb')) continue;
      const basename = f.replace('.pipeline.rb', '');
      const fullPath = path.join(pipelinesDir, f);
      const content = fs.readFileSync(fullPath, 'utf8');
      // Extract the declared class name (`class Foo < Pipeline`).
      // Falls back to a PascalCased basename if no class line is found.
      const m = content.match(/^\s*class\s+([A-Z][A-Za-z0-9_]*)\s*<\s*Pipeline\b/m);
      const className = m ? m[1] : basename.replace(/(^|_)([a-z])/g, (_, _u, c) => c.toUpperCase());
      pipelineDefs[className] = { path: fullPath, content: content.trim(), basename };
    }
  }

  // Scan log profiles (RED-302)
  const logProfilesDir = path.join(appPkgRoot, 'app/log_profiles');
  if (fs.existsSync(logProfilesDir)) {
    for (const f of fs.readdirSync(logProfilesDir)) {
      if (!f.endsWith('.log_profile.rb')) continue;
      const name = f.replace('.log_profile.rb', '');
      const fullPath = path.join(logProfilesDir, f);
      const content = fs.readFileSync(fullPath, 'utf8').trim();
      logProfiles[name] = { path: fullPath, content };
    }
  }

  // Scan tool definitions
  const toolsDir = path.join(appPkgRoot, 'app/tools');
  if (fs.existsSync(toolsDir)) {
    for (const f of fs.readdirSync(toolsDir)) {
      if (!f.endsWith('.tool.json')) continue;
      const name = f.replace('.tool.json', '');
      const fullPath = path.join(toolsDir, f);
      try {
        const def = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        toolDefs[name] = { path: fullPath, description: def.description ?? '' };
      } catch {}
    }
  }

  // Scan action definitions (RED-212)
  const actionsDir = path.join(appPkgRoot, 'app/actions');
  if (fs.existsSync(actionsDir)) {
    for (const f of fs.readdirSync(actionsDir)) {
      if (!f.endsWith('.action.json')) continue;
      const name = f.replace('.action.json', '');
      const fullPath = path.join(actionsDir, f);
      try {
        const def = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        actionDefs[name] = { path: fullPath, description: def.description ?? '' };
      } catch {}
    }
  }

  // Scan framework correctors (RED-242 moved these to packages/cambium-runner/).
  const fwCorrectorsDir = path.join(workspaceRoot, 'packages/cambium-runner/src/correctors');
  if (fs.existsSync(fwCorrectorsDir)) {
    for (const f of fs.readdirSync(fwCorrectorsDir)) {
      if (f.endsWith('.test.ts') || f === 'index.ts' || f === 'types.ts') continue;
      if (!f.endsWith('.ts')) continue;
      const name = f.replace('.ts', '');
      correctorFiles[name] = { path: path.join(fwCorrectorsDir, f), origin: 'framework' };
    }
  }

  // Scan app correctors (RED-275). App wins on name collision, matching
  // the runtime's corrector precedence order (RED-299: `RunGenOptions.correctors` merge).
  const appCorrectorsDir = path.join(appPkgRoot, 'app/correctors');
  if (fs.existsSync(appCorrectorsDir)) {
    for (const f of fs.readdirSync(appCorrectorsDir)) {
      if (!f.endsWith('.corrector.ts')) continue;
      const name = f.replace('.corrector.ts', '');
      correctorFiles[name] = { path: path.join(appCorrectorsDir, f), origin: 'app' };
    }
  }

  // Scan app-mode custom providers (RED-393). Basename = model-id prefix; feeds
  // the `model "<prefix>:..."` completion / hover / go-to-def below. Engine-mode
  // providers (`<prefix>.provider.ts` siblings, RED-424) are scanned in
  // scanEngineFolder above and merge into the same providerDefs map.
  const providersDir = path.join(appPkgRoot, 'app/providers');
  if (fs.existsSync(providersDir)) {
    for (const f of fs.readdirSync(providersDir)) {
      if (!f.endsWith('.ts') || f.endsWith('.d.ts') || f.endsWith('.test.ts')) continue;
      const name = f.replace(/\.ts$/, '');
      providerDefs[name] = { path: path.join(providersDir, f) };
    }
  }

  // Scan schema exports from contracts.ts — routed through the shared
  // classifier's export listing (#255) rather than an inline regex.
  const contractsPath = path.join(appPkgRoot, 'src/contracts.ts');
  if (fs.existsSync(contractsPath)) {
    const content = fs.readFileSync(contractsPath, 'utf8');
    for (const { name, line } of await listSchemaNames(workspaceRoot, content)) {
      schemaExports[name] = { path: contractsPath, line };
    }
  }

  // Scan model aliases (RED-237) from app/config/models.rb.
  // Each alias is a top-level call: `default "omlx:Qwen3.5-27B-4bit"`.
  const modelsPath = path.join(appPkgRoot, 'app/config/models.rb');
  if (fs.existsSync(modelsPath)) {
    const lines = fs.readFileSync(modelsPath, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      // Skip comments + blank lines.
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^([a-z][a-z0-9_]*)\s+"([^"]+)"/);
      if (m) {
        modelAliases[m[1]] = { path: modelsPath, line: i, value: m[2] };
      }
    }
  }

  // RED-289: after app-mode scans, layer engine-folder scans on top.
  // Engine siblings win on name collision — they're the most-local
  // source of truth. Covers the "host project with engines under
  // cambium/" layout from the RED-220 design note.
  for (const engineDir of engineFolders) {
    await scanEngineFolder(engineDir);
  }
}

// ── Primitive documentation ───────────────────────────────────────────

const PRIMITIVE_DOCS = {
  model: {
    detail: 'Declares the LLM provider and model, with optional fallbacks.',
    doc: 'Single: `model "<provider>:<model>"` (e.g., `"omlx:Qwen3.5-27B-4bit"`).\n\nFallback chain (RED-421): `model "<primary>", "<fallback1>", "<fallback2>"` — ordered varargs. On a transient failure of the primary (5xx, 408, 425, 429), the runner tries the next candidate in declaration order. Deterministic failures (other 4xx) fail immediately — the same bad request fails on every provider.\n\nAlias (RED-237): `model :default` (or any arg) resolves through `app/config/models.rb` at compile time to a literal provider-prefixed id. The runner never sees the symbol.',
  },
  system: {
    detail: 'Declares the system prompt.',
    doc: 'Symbol resolves to `app/systems/<name>.system.md`.\nString is used inline.\n\n```ruby\nsystem :analyst      # loads from file\nsystem "You are..." # inline\n```',
  },
  describe: {
    detail: 'Machine-readable description of what the gen does (#196).',
    doc: 'A one-line, class-level statement of what the gen does — read by a self-description surface (`/v1/gens`, MCP `tools/list`, a shim `--catalog`) instead of the gen\'s source.\n\n```ruby\ndescribe "Extracts a 26-key semantic palette from wallpaper swatches"\n```\n\nMetadata only — never reaches the model or contributes to the prompt. Class-level only in v1 (per-method descriptions can come later, additively). Absent from the IR entirely when undeclared, so an existing gen compiles byte-identically.\n\nNot the same field as the per-field `description:` kwarg inside a `returns do … end` block, which lands nested under `returnSchema.properties.<field>.description` (JSON Schema docs) — same name, different nesting.\n\nSee [[P - GenModel]] § `describe`.',
  },
  temperature: {
    detail: 'Sets the sampling temperature.',
    doc: 'Lower = more deterministic, higher = more creative.\nTypical range: 0.0 - 1.0.',
  },
  max_tokens: {
    detail: 'Sets the maximum output tokens.',
    doc: 'Caps the model\'s response length. Affects cost and output completeness.',
  },
  effort: {
    detail: 'Output-steering control for Anthropic models that dropped sampling params (RED-325).',
    doc: 'Replaces `temperature` on Anthropic models that removed sampling params — Opus 4.7+, Fable 5, Mythos 5.\n\nValues (closed): `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`.\n\nCompile-time validated: only valid alongside an `anthropic:` model id; any other value or a non-Anthropic model is a compile error. The runner sends `output_config: { effort: … }` with `thinking: { type: "adaptive" }`. Mutually exclusive with `temperature`.\n\n```ruby\nmodel "anthropic:claude-opus-4-7"\neffort "high"\n```\n\nSee [[P - GenModel]] § `effort`.',
  },
  returns: {
    detail: 'Declares the return schema for AJV validation.',
    doc: 'Two forms (RED-419):\n\n**Block form (default)** — define the schema inline; no hand-written TypeScript needed:\n\n```ruby\nreturns do\n  field :name, String\n  field :tags, [String]\n  field :status, String, enum: %w[active archived]\n  field :score, Float, optional: true\nend\n```\n\nThe schema compiles to Draft-07 JSON inline in the IR and is self-sufficient at runtime.\n\n`enum:` also accepts a Hash (`{ billing: "Payment issues", technical: "Bugs" }`) to carry a per-option description — `mode :decision` only (#275); everywhere else it\'s a compile error. On a `mode :decision` gen the compiler also appends a `_decision` property (confidence + probabilities per choice field, `probability` per boolean field) that the author never declared in the block. See [[P - mode]] § `mode :decision` semantics.\n\n**Symbol form (escape hatch)** — reference a hand-written TypeBox export in `src/contracts.ts`:\n\n```ruby\nreturns AnalysisReport\n```\n\nUse this when the block vocabulary (String/Integer/Float/Boolean, arrays, nested objects, enum on String) doesn\'t cover your schema.\n\nSee [[P - returns]].',
  },
  uses: {
    detail: 'Declares allowed tools (deny-by-default).',
    doc: 'Tools must be defined in `app/tools/<name>.tool.json`.\nUndeclared tools cannot be called.\nEvery tool call is logged in the trace.\n\n```ruby\nuses :calculator, :file_read\n```',
  },
  corrects: {
    detail: 'Attaches deterministic correctors.',
    doc: 'Run after validation, before triggers.\nBuilt-in: `:math`, `:dates`, `:currency`, `:citations`, `:field_values` (RED-392; cross-checks output values against the grounding document, auto-invoked by `grounded_in verify: :field_values`).\n\nRED-298: optional `max_attempts:` (1..3, default 1) loops repair-and-rerun for correctors that can verify but not auto-fix (e.g. regex synthesis).\n\n```ruby\ncorrects :math, :dates\ncorrects :regex_x, max_attempts: 3\n```',
  },
  constrain: {
    detail: 'Declares a runtime constraint.',
    doc: 'Constraints change runtime behavior without changing the DSL.\n\n```ruby\nconstrain :tone, to: :professional\nconstrain :compound, strategy: :review\nconstrain :consistency, passes: 2\nconstrain :budget, max_tool_calls: 10\n```',
  },
  extract: {
    detail: 'Declares a typed signal extraction from the output.',
    doc: 'Signals are extracted after validation.\nUsed by triggers to fire tool calls or agent actions.\n\n```ruby\nextract :latency_ms, type: :number, path: "metrics.latency_ms_samples"\n```',
  },
  on: {
    detail: 'Declares a deterministic trigger.',
    doc: 'Fires when the named signal has values.\nThe model never decides to call a tool — signals drive triggers.\n\n```ruby\non :latency_ms do\n  tool :calculator, operation: "avg", target: "metrics.avg_latency_ms"\nend\n```',
  },
  generate: {
    detail: 'Executes a governed generation transaction.',
    doc: 'A `generate` block is a transaction with validate/repair/trace.\nNot an opaque LLM call.\n\n```ruby\ngenerate "analyze this document" do\n  with context: document\n  returns AnalysisReport\nend\n```',
  },
  grounded_in: {
    detail: 'Enforces output grounded in a source document.',
    doc: 'When `require_citations: true`, all claim items must include verbatim quotes.\nFabricated citations are flagged and repaired.\n\n`verify: :field_values` adds a value-level cross-check: each structured output field value must appear in the grounding document (RED-392).\n\n`fields:` is an allowlist of top-level output field names to cross-check; omit to check all fields. Only valid with `verify: :field_values` (RED-399).\n\n`format: :markdown | :json | :text` names the shape of a text source so the verifier also matches a derived plain-text view of it — the visible text of Markdown, the decoded strings of JSON (#169). Usually inferred at compile time from the extension of whichever path supplied the value (`--arg` over `from:`); declare it explicitly for serve / pipeline inputs, which have no path. What the model sees is unchanged \u2014 the derived view is verifier-only.\n\n```ruby\ngrounded_in :document, require_citations: true\ngrounded_in :invoice, verify: :field_values\ngrounded_in :invoice, verify: :field_values, fields: [:vendor, :total]\ngrounded_in :notes, from: "notes.md", require_citations: true   # format inferred: markdown\n```',
  },
  grounded_in_tools: {
    detail: 'Grounds numeric output in the run\'s own tool results (#274).',
    doc: 'For `mode :agentic` gens: verifies that numeric output values actually appear among the numbers the run\'s tools returned, instead of against a source document.\n\nA fabricated number fails the check and feeds one repair attempt; a repair that DELETES a grounded value fails the run (RED-175).\n\n`fields:` is REQUIRED — an allowlist of top-level output keys to check. Derived and computed fields (percentages, aggregates) are not tool-sourced and must not be checked. The allowlist gates at depth 0 only: everything under a named key is checked in full.\n\n**Numeric leaves only.** Strings are never verified — the only deterministic checks available for them either pass a wrong identifier that appears as a peer mention, or fail correct values from prose-returning tools.\n\n**Only tools returning structured numeric JSON contribute a corpus.** Cambium\'s built-in tools return prose and contribute none, so against them this verifies nothing — `meta.skipped` on the trace row is how you can tell. A custom tool from `cambium new tool` with numeric `outputSchema` properties is groundable; `meta.groundable_tools` / `meta.non_groundable_tools` name which is which.\n\n```ruby\nmode :agentic\ngrounded_in_tools fields: [:price, :volume]\n```\n\nSee [[P - grounded_in]] \u00a7 Grounding against tool results.',
  },
  exclude_from_prefix: {
    detail: 'Keeps a context key out of the prompt-cache prefix (#182).',
    doc: 'Names context keys that must reach the model but must NOT contribute to the cacheable prompt prefix (#182).\n\nThe prefix is addressed by a content hash, so one per-call byte splits the provider\'s prompt cache: a `fan_out` of 200 reviewers whose branches differ only in `page_id` gets 200 cache entries and shares nothing. Excluded keys render into the **uncached tail** of the user prompt instead — fully model-visible, just after the cache breakpoint.\n\n```ruby\nexclude_from_prefix :page_id\nexclude_from_prefix :page_id, :run_seq\n```\n\nKeys match `/^[a-z][a-z0-9_]*$/`. Naming the `grounded_in` source is a compile error (the document is the reason the prefix exists); so is naming a `_`-prefixed key (those are framework-internal and never reach the prompt at all). Absent from the IR entirely when undeclared, so an existing gen compiles byte-identically.\n\n**Scoped to the cached path.** Below the ~4KB cache floor, or on a provider that cannot mark a breakpoint (oMLX/Ollama always), the declaration is a no-op — the full prefix ships and the prompt is byte-identical to a gen that never declared it. Note that excluding a *large* key can itself drop the prefix under the floor and turn caching off; the `Generate` trace step reports `cache_prefix: { judged_chars, used, excluded_chars }` and the runner warns on that inversion.\n\nSee [[P - GenModel]] § exclude_from_prefix.',
  },
  enrich: {
    detail: 'Pre-generate context enrichment via sub-agent.',
    doc: 'Delegates raw context to a sub-agent for summarization before the main generate.\nOriginal context preserved; enriched output added alongside.\n\n```ruby\nenrich :document do\n  agent :LogSummarizer, method: :summarize\nend\n```',
  },
  mode: {
    detail: 'Controls the execution strategy for generate.',
    doc: '`mode :agentic` — multi-turn tool-use loop. Model calls tools, gets results, iterates.\n\n`mode :retro` (RED-215 phase 4) — retro memory agent. Reads a primary gen\'s trace and returns `MemoryWrites` rather than the primary\'s schema. Combined with `reads_trace_of :Primary`.\n\n`mode :decision` (#275) — routes a forced-choice/yes-no gen through a lightweight decision model (built-in `typesafe` provider, Jev) instead of a frontier LLM. The `returns do … end` block IS the question set (String + `enum:` → choice, Boolean → yes/no); output carries the answers plus a `_decision` confidence/probabilities envelope. Closed declaration set — no `returns :Symbol`/`corrects`/`constrain`/`grounded_in`/`enrich`/sampling kwargs (`temperature`/`max_tokens`/`effort`)/`exclude_from_prefix`/`memory`/`writes_memory_via`/`reads_trace_of`.\n\n```ruby\nmode :agentic\nmode :retro\nmode :decision\n```',
  },
  repair: {
    detail: 'Workspace repair model slot (RED-176) — declared in app/config/models.rb, not in a gen.',
    doc: 'Names the cheaper model that runs repair passes instead of each gen\'s own model.\n\n```ruby\n# app/config/models.rb\nrepair "omlx:nemotron-3-nano-4b", max_tokens: 900\nrepair :fast   # resolves through the aliases above\n```\n\nWorkspace-authoritative — there is no per-gen `repair:`; `model :repair` is a compile error (slot, not alias).\n\nAllowed kwargs: `max_tokens` (positive Integer), `temperature` (Numeric). `effort:` and `fallbacks:` are refused at parse time. Structural repair sites only — schema validate, consensus validate, enrich sub-gen. Absent → repair runs on the gen\'s model and the IR is byte-identical. See [C - Repair Loop] § Repair model slot.',
  },
  security: {
    detail: 'Configures tool-execution security policy (RED-137 / RED-214 / RED-248+).',
    doc: 'Two forms.\n\nInline:\n```ruby\nsecurity \\\n  network: {\n    allowlist: ["api.tavily.com"],\n    block_private: true,   # default\n    block_metadata: true,  # default\n  },\n  filesystem: {\n    allowlist_paths: ["/data/in"]   # RED-258 — replaces roots:\n  },\n  exec: {\n    runtime: :wasm,       # :wasm | :firecracker (sandboxed)\n    language: :javascript,\n    timeout: 30,\n    memory: 256,\n    cpu: 1\n  }\n```\n\nFor unsandboxed native exec (sharp-knife opt-in):\n```ruby\nsecurity \\\n  exec: { unsafe_native: true }\n```\n\nFrom a policy pack (RED-214) — resolves to `app/policies/<name>.policy.rb`:\n```ruby\nsecurity :research_defaults\n```\n\nMixing rule: each slot (network/filesystem/exec) can be set by exactly one source. Pack OR inline OK; both touching the same slot is a compile error.\n\nExec substrates: `:wasm` (RED-254, QuickJS-WASM), `:firecracker` (RED-251+, microVM with optional filesystem/network allowlists). `runtime: :native` is no longer accepted — use `unsafe_native: true` for the explicit unsandboxed opt-in.',
  },
  budget: {
    detail: 'Per-tool and per-run call budgets (RED-137 / RED-214).',
    doc: 'Two forms.\n\nInline:\n```ruby\nbudget \\\n  per_tool: { tavily: { max_calls: 5 } },\n  per_run:  { max_calls: 100 }\n```\n\nFrom a policy pack (RED-214):\n```ruby\nbudget :research_defaults\n```\n\nSame per-slot mixing rule as `security`. v1 supports `max_calls` only; token/USD deferred.',
  },
  with: {
    detail: 'Passes context into a generate block.',
    doc: 'Keyword arguments become context fields available during generation.\n\n```ruby\nwith context: document\n```',
  },
  tool: {
    detail: 'Queues a tool call inside a trigger block.',
    doc: 'Executes a registered tool when the trigger fires.\n\n```ruby\ntool :calculator, operation: "avg", target: "metrics.avg_latency_ms"\n```',
  },
  action: {
    detail: 'Dispatches a trigger action (RED-212).',
    doc: 'Parallel to `tool`, but for side-effect handlers (notifications, webhooks, Linear/Slack integrations) rather than data transforms. Declared at `app/actions/<name>.action.{json,ts}` and auto-discovered by the action registry.\n\n```ruby\non :latency_ms do\n  action :slack_notify, message: "latency spike detected"\nend\n```',
  },
  cron: {
    detail: 'Declares a scheduled fire (RED-273 / RED-305).',
    doc: '`cron` declares that this gen should run on a recurring schedule. Framework owns the declaration + runtime semantics (memory scope, fire_id, observability); operator\'s existing scheduler (crontab / k8s CronJob / Render / systemd / GH Actions) owns the lifecycle.\n\nNamed vocabulary:\n```ruby\ncron :daily, at: "9:00"\ncron :weekdays, at: "9:00"\ncron :weekly, at: "8:00"   # Sunday 8am\ncron :hourly\ncron :every_minute         # for testing\n```\n\nRaw crontab for anything the vocabulary doesn\'t cover:\n```ruby\ncron "30 14 * * 1-5"\n```\n\nKwargs: `at:` (HH:MM for daily/weekly/weekdays), `tz:` (default UTC), `method:` (which gen method to invoke), `id:` (explicit slug override).\n\nCompile to deploy-ready manifests with `cambium schedule compile <workspace> --target <k8s-cronjob|crontab|systemd|github-actions|render-cron>`.\n\nRuntime: operator invokes `cambium run <gen> --method <m> --fired-by schedule:<id>` at the declared cadence. `scope: :schedule` memory routes to a per-schedule bucket.',
  },
  log: {
    detail: 'Declares trace-fan-out destinations (RED-282 / RED-302).',
    doc: '`log` ships the run\'s event to one or more external destinations. Framework owns the event vocabulary (`complete` / `complete_with_warnings` / `failed`) and the dot-notation naming `<gen>.<method>.<event>` (e.g. `pattern_extractor.extract.complete`).\n\nProfile form (resolves from `app/log_profiles/<name>.log_profile.rb`):\n```ruby\nlog :app_default\n```\n\nInline form:\n```ruby\nlog :datadog, include: [:signals, :repair_attempts], granularity: :run\nlog :stdout\n```\n\nFramework built-in destinations: `:stdout` (human-readable, stderr), `:http_json` (generic POST), `:datadog` (DD intake with flattening + tags). App plugins via `app/logs/<name>.log.ts`.\n\nFire-and-forget async — sink errors emit `LogFailed` trace steps but never fail the run.',
  },
  memory: {
    detail: 'Declares a memory slot (RED-215).',
    doc: 'Per-gen memory bucket. The runner reads from it before `Generate` (injecting as a `## Memory` block in the system prompt) and writes to it after a successful run.\n\nThree strategies:\n```ruby\nmemory :conversation, strategy: :sliding_window, size: 20\nmemory :facts, strategy: :semantic, top_k: 5, embed: "omlx:bge-small-en"\nmemory :activity, strategy: :log                 # append-only, no read\n```\n\nScopes: `:session` (default, auto-generated id), `:global` (shared across runs), or a named pool (`scope: :support_team`) defined at `app/memory_pools/<name>.pool.rb`. Pool-scoped memory inherits `strategy` / `embed` / `keyed_by` from the pool (authoritative); the gen-site decl can only set reader knobs (`size`, `top_k`).\n\nWith `retain` (RED-239):\n```ruby\nmemory :conversation, strategy: :sliding_window, size: 20,\n       retain: { ttl: "7d", max_entries: 1000 }\n```',
  },
  memory_pool: {
    detail: 'Named memory pool (RED-215).',
    doc: 'Pool files live at `app/memory_pools/<name>.pool.rb` and declare the authoritative shape for any gen that opts in via `memory :slot, scope: :pool_name`.\n\n```ruby\n# app/memory_pools/support_team.pool.rb\nstrategy :semantic\nembed    "omlx:bge-small-en"\nkeyed_by :team_id\nretain   ttl: "30d"\n```\n\nPools own `strategy` / `embed` / `keyed_by` / `retain`; gen-site decls can only tighten reader knobs. Enforced by `MemoryPool::POOL_OWNED_SLOTS`.',
  },
  writes_memory_via: {
    detail: 'Routes memory writes through a retro agent (RED-215 phase 4).',
    doc: 'After a successful primary run, the runner invokes the named retro agent\'s `remember(ctx)` method (ActiveJob#perform analogue). The retro agent returns `MemoryWrites` with explicit `writes: [{ memory:, content: }]` entries, giving you full control over what lands in the bucket.\n\n```ruby\nwrites_memory_via :SupportMemoryAgent\n```\n\nRetro agent shape:\n```ruby\nclass SupportMemoryAgent < GenModel\n  mode :retro\n  reads_trace_of :SupportAnalyst\n  returns MemoryWrites\nend\n```\n\nFailures never propagate to the primary — best-effort writes emit `memory.write ok:false` trace steps.',
  },
  reads_trace_of: {
    detail: 'Retro agent trace access (RED-215 phase 4).',
    doc: 'Declares which primary gen\'s trace this retro agent reads. Paired with `mode :retro`. The runner builds the retro-agent context from the primary\'s trace (steps, signals, output) before invoking `remember(ctx)`.\n\n```ruby\nclass SupportMemoryAgent < GenModel\n  mode :retro\n  reads_trace_of :SupportAnalyst\n  returns MemoryWrites\nend\n```',
  },
  retain: {
    detail: 'Memory retention policy (RED-239).',
    doc: 'TTL + entry-cap on a memory bucket. Applied at prune time (invoked before every read to keep buckets honest).\n\n```ruby\nmemory :facts, strategy: :semantic, top_k: 5,\n       retain: { ttl: "30d", max_entries: 10_000 }\n```\n\nBoth bounds optional; `ttl` accepts `"30d" / "12h" / "3600s"` / `Integer` seconds. TTL zero and values above 10 years both rejected at compile time. A workspace-level `app/config/memory_policy.rb` can cap `max_ttl` / `default_ttl` / `max_entries` across all decls.',
  },

  // ── Pipeline operators (RED-381) ─────────────────────────────────────

  Pipeline: {
    detail: 'Multi-gen orchestration primitive (RED-374 / RED-381).',
    doc: 'Composes multiple sub-gens via `step` (sequential), `fan_out` (parallel), and `branch_on :signal` (deterministic conditional) operators. Rollup IR / trace / budget owned by the framework. Pipelines are zero-inference at the orchestration layer — the DSL compiles to a deterministic IR DAG; LLM calls happen only inside sub-gens.\n\n```ruby\nclass CiReview < Pipeline\n  input :pr, schema: PullRequest\n  step :recon, gen: SurfaceMapper, method: :map,\n    with: { ctx: bind(:input).pr }\n  fan_out :reviewers, collect_into: :reviews do\n    branch :security, agent: SecurityReviewer, method: :review\n    branch :perf,     agent: PerfReviewer,     method: :review\n  end\n  step :fix, gen: Fixer, method: :patch,\n    with: { reviews: bind(:reviewers) }\n  def review(pr); end\nend\n```\n\n1:1 stance: one class, one method, one chain. File: `app/pipelines/<name>.pipeline.rb`.',
  },
  step: {
    detail: 'Sequential pipeline operator (RED-381).',
    doc: 'Invokes a sub-gen as one step in a pipeline. `gen:` names the GenModel class; `method:` picks the entry method; `with:` declares bindings from upstream values (pipeline input or prior step outputs).\n\n```ruby\nstep :triage, gen: TriageGen, method: :assess,\n  with: { document: bind(:input).pr }\nstep :remediate, gen: RemediateGen, method: :plan,\n  with: { context: bind(:triage).summary }\n```\n\nStep results are stored under the step\'s id; downstream operators reference them via `bind(:step_id).field`. Forward references inside operator `with:` are compile errors.',
  },
  fan_out: {
    detail: 'Parallel pipeline operator — N sub-gens against same upstream context (RED-381).',
    doc: 'Dispatches N branches concurrently, collects their outputs as a typed array, applies threshold + failure-mode rules. Each branch is a full sub-gen sub-transaction with its own contract / trace.\n\n```ruby\nfan_out :reviewers, collect_into: :reviews do\n  branch :security,      agent: SecurityReviewer,      method: :review\n  branch :architectural, agent: ArchitecturalReviewer, method: :review\n  concurrency 2\n  on_branch_failure :continue   # :continue (default) | :fail_fast\n  require :all                  # :all (default) | :at_least, N\n  context :surface_map          # fields from prior step routed to every branch\n  prewarm false                 # true (default) | false — opt out of automatic cache warm-up\nend\n```\n\nDownstream `bind(:reviewers)` returns the typed array. Homogeneous-fan-out sugar (`agent X, method: :m; over [...], as: :slot`) expands to one branch per `over` value.\n\nWhen a fan_out has `concurrency > 1` and its branches share a grounded prefix, the runner auto-warms the provider prompt cache once per model tier before dispatch (best-effort; `prewarm false` opts out).',
  },
  branch_on: {
    detail: 'Deterministic conditional pipeline operator (RED-381).',
    doc: 'Routes execution based on an extracted signal value. Must be exhaustive — every reachable path is either a `match :literal do ... end` clause or covered by a `default do ... end` block. Missing default is a compile error in v1 (TypeBox enum-coverage introspection lands later).\n\n```ruby\nbranch_on bind(:triage).severity do\n  match :critical do\n    step :page_oncall, gen: PageOncall, method: :notify\n    step :remediate,   gen: RemediateGen, method: :plan\n  end\n  match :high do\n    step :remediate, gen: RemediateGen, method: :plan\n  end\n  default do\n    # explicit no-op for :low / :info\n  end\nend\n```\n\nNested step / fan_out / branch_on inside `match` and `default` bodies work — same dispatch as the top-level pipeline.',
  },
  input: {
    detail: 'Pipeline typed input slot (RED-381).',
    doc: 'Declares a typed input the pipeline accepts. Steps reference it via `bind(:input).<slot_name>`.\n\n```ruby\nclass CiReview < Pipeline\n  input :pr, schema: PullRequest\n  step :triage, gen: TriageGen, method: :assess,\n    with: { document: bind(:input).pr }\n  def review(pr); end\nend\n```\n\nMulti-input pipelines are supported (the CLI `--arg` must be a JSON object keying slots). The Ruby compiler validates the schema against `src/contracts.ts` like gen-side `returns` does.',
  },
  output: {
    detail: 'Pipeline output composition block (RED-381).',
    doc: 'Optional. When absent, pipeline output is the last step\'s result (typed by that step\'s `returns`). When present, composes a custom output shape from bind references against step results AND pipeline inputs.\n\n```ruby\noutput do\n  severity bind(:triage).severity\n  plan     bind(:remediate).plan\n  pr_url   bind(:input).pr\nend\n```\n\nThe assembled type falls out of the referenced steps\' TypeBox schemas — no extra `returns` declaration needed for the common case.',
  },
  bind_defaults: {
    detail: 'Pipeline binding default mode (RED-381).',
    doc: 'Sets how step inputs flow between operators when `with:` is omitted.\n\n* `:explicit` (default, Rails-y) — every step\'s inputs must be named at the call site via `with: { ... }`.\n* `:pass_through` — prior step\'s output flows into the next step\'s primary input slot automatically.\n\n```ruby\nbind_defaults :pass_through\n```\n\nThree-level cascade matching `app/config/models.rb` (RED-237) and `app/config/memory_policy.rb` (RED-239): a workspace-level `app/config/pipeline_policy.rb` can set the shop default; pipeline-level `bind_defaults` overrides it; per-step `with:` always wins.',
  },
  bind: {
    detail: 'Typed reference to a value flowing through the pipeline (RED-381).',
    doc: '`bind(:input)` returns the pipeline\'s declared input (single-slot shortcut) or `bind(:input).<slot>` for multi-input pipelines. `bind(:step_id)` returns a prior step\'s output; chained field access (`.severity`, `.meta.user_id`) drills into the typed result.\n\n```ruby\nbind(:input).pr            # → pipeline input slot\nbind(:triage)              # → prior step\'s full output\nbind(:triage).severity     # → field on prior step\'s output\nbind(:reviewers)           # → typed array from a fan_out\n```\n\nCompile-time validation walks every bind() expression against the resolved schemas — typos in input / step ids fire CompileError before the runner ever sees the IR.',
  },
};

// ── Hover ─────────────────────────────────────────────────────────────

connection.onHover((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;

  const line = doc.getText({
    start: { line: params.position.line, character: 0 },
    end: { line: params.position.line, character: 1000 },
  });

  const pos = params.position.character;
  const word = getWordAt(line, pos);
  if (!word) return null;

  // Check if hovering over a DSL primitive
  const prim = PRIMITIVE_DOCS[word];
  if (prim) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**${word}** — ${prim.detail}\n\n${prim.doc}`,
      },
    };
  }

  // Check if hovering over a symbol (:name)
  const symbolMatch = line.match(new RegExp(`:${word}\\b`));
  if (symbolMatch) {
    // System prompt reference
    if (systemPrompts[word]) {
      const sp = systemPrompts[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — System prompt\n\n*${sp.path}*\n\n---\n\n${sp.content}`,
        },
      };
    }

    // Tool reference
    if (toolDefs[word]) {
      const td = toolDefs[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Tool\n\n*${td.path}*\n\n${td.description}`,
        },
      };
    }

    // Corrector reference (RED-275: framework built-ins + app plugins share the map).
    if (correctorFiles[word]) {
      const cf = correctorFiles[word];
      const label = cf.origin === 'app' ? 'App corrector' : 'Framework corrector';
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — ${label}\n\n*${cf.path}*`,
        },
      };
    }

    // Log profile reference (RED-302) — only meaningful after `log :`
    // at line start. Gated to avoid collision with tool/corrector symbols.
    if (logProfiles[word] && /^\s*log\s+:/.test(line)) {
      const lp = logProfiles[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Log profile\n\n*${lp.path}*\n\n---\n\n\`\`\`ruby\n${lp.content}\n\`\`\``,
        },
      };
    }

    // Memory pool reference (RED-215) — only meaningful after `scope: :`
    // inside a memory decl. Gated to avoid collision with tool/corrector symbols.
    if (memoryPools[word] && /\bscope:\s*:/.test(line)) {
      const mp = memoryPools[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Memory pool\n\n*${mp.path}*\n\n---\n\n\`\`\`ruby\n${mp.content}\n\`\`\``,
        },
      };
    }

    // Action reference (RED-212) — only meaningful after `action :`.
    if (actionDefs[word] && /\baction\s+:/.test(line)) {
      const ad = actionDefs[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Trigger action\n\n*${ad.path}*\n\n${ad.description}`,
        },
      };
    }

    // Model alias reference (RED-237) — only meaningful after `model :`.
    if (modelAliases[word] && /\bmodel\s+:/.test(line)) {
      const ma = modelAliases[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Model alias → \`${ma.value}\`\n\n*${ma.path}:${ma.line + 1}*`,
        },
      };
    }

    // Policy pack reference (RED-214) — only meaningful after `security`
    // or `budget`; otherwise the symbol could collide with a tool/corrector.
    if (policyPacks[word] && /^\s*(security|budget)\s+:/.test(line)) {
      const pp = policyPacks[word];
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**:${word}** — Policy pack\n\n*${pp.path}*\n\n---\n\n\`\`\`ruby\n${pp.content}\n\`\`\``,
        },
      };
    }
  }

  // Model provider prefix (RED-393) — inside a `model "<prefix>:..."` or
  // `embed: "<prefix>:..."` literal, the prefix word is followed by `:`
  // (not preceded by one), so it falls outside the symbol block above.
  if ((BUILTIN_PROVIDERS[word] || providerDefs[word]) && /(?:\bmodel\s+|\bembed:\s*)"/.test(line)) {
    const where = providerDefs[word]
      ? `App provider — *${providerDefs[word].path}*`
      : `Framework built-in — ${BUILTIN_PROVIDERS[word]}`;
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**${word}:** — Model provider prefix\n\n${where}`,
      },
    };
  }

  // Check if hovering over a schema constant (PascalCase)
  if (word[0] === word[0].toUpperCase() && schemaExports[word]) {
    const se = schemaExports[word];
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**${word}** — TypeBox schema\n\n*${se.path}:${se.line + 1}*`,
      },
    };
  }

  return null;
});

// ── Go to definition ──────────────────────────────────────────────────

connection.onDefinition((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;

  const line = doc.getText({
    start: { line: params.position.line, character: 0 },
    end: { line: params.position.line, character: 1000 },
  });

  const pos = params.position.character;
  const word = getWordAt(line, pos);
  if (!word) return null;

  // Symbol → file
  if (systemPrompts[word]) {
    return { uri: 'file://' + systemPrompts[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  if (toolDefs[word]) {
    return { uri: 'file://' + toolDefs[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  if (correctorFiles[word]) {
    return { uri: 'file://' + correctorFiles[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  // Policy pack — only when called from a `security` or `budget` line
  // (RED-214). Other primitives can take colliding names without this.
  if (policyPacks[word] && /^\s*(security|budget)\s+:/.test(line)) {
    return { uri: 'file://' + policyPacks[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  // Log profile — only after `log :` at line start (RED-302).
  if (logProfiles[word] && /^\s*log\s+:/.test(line)) {
    return { uri: 'file://' + logProfiles[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  // Memory pool — only after `scope: :` (RED-215).
  if (memoryPools[word] && /\bscope:\s*:/.test(line)) {
    return { uri: 'file://' + memoryPools[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  // Action — only after `action :` (RED-212).
  if (actionDefs[word] && /\baction\s+:/.test(line)) {
    return { uri: 'file://' + actionDefs[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }
  // Model alias — only after `model :` (RED-237). Takes you to the
  // specific line in models.rb that defines the alias.
  if (modelAliases[word] && /\bmodel\s+:/.test(line)) {
    const ma = modelAliases[word];
    return { uri: 'file://' + ma.path, range: { start: { line: ma.line, character: 0 }, end: { line: ma.line, character: 0 } } };
  }

  // Model provider prefix → app/providers/<prefix>.ts (RED-393). Only app
  // providers have a file; built-ins (anthropic / omlx / ollama) have none.
  if (providerDefs[word] && /(?:\bmodel\s+|\bembed:\s*)"/.test(line)) {
    return { uri: 'file://' + providerDefs[word].path, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
  }

  // Schema constant → contracts.ts line
  if (schemaExports[word]) {
    const se = schemaExports[word];
    return { uri: 'file://' + se.path, range: { start: { line: se.line, character: 0 }, end: { line: se.line, character: 0 } } };
  }

  // Extract signal → find the extract declaration in the same file
  const text = doc.getText();
  const extractMatch = text.match(new RegExp(`extract\\s+:${word}\\b`));
  if (extractMatch) {
    const offset = extractMatch.index;
    const beforeMatch = text.slice(0, offset);
    const lineNum = (beforeMatch.match(/\n/g) || []).length;
    return { uri: params.textDocument.uri, range: { start: { line: lineNum, character: 0 }, end: { line: lineNum, character: 0 } } };
  }

  return null;
});

// ── Completions ───────────────────────────────────────────────────────

connection.onCompletion((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];

  const line = doc.getText({
    start: { line: params.position.line, character: 0 },
    end: { line: params.position.line, character: params.position.character },
  });

  // After "system :" → suggest system prompts
  if (/system\s+:/.test(line)) {
    return Object.keys(systemPrompts).map(name => ({
      label: name,
      kind: CompletionItemKind.Value,
      detail: systemPrompts[name].content.slice(0, 60) + '...',
      documentation: systemPrompts[name].content,
    }));
  }

  // After "security :" or "budget :" → suggest policy packs (RED-214)
  if (/(security|budget)\s+:/.test(line)) {
    return Object.keys(policyPacks).map(name => ({
      label: name,
      kind: CompletionItemKind.Value,
      detail: 'policy pack',
      documentation: policyPacks[name].content,
    }));
  }

  // After "uses :" → suggest tools
  if (/uses\s+.*:/.test(line)) {
    return Object.keys(toolDefs).map(name => ({
      label: name,
      kind: CompletionItemKind.Function,
      detail: toolDefs[name].description,
    }));
  }

  // After "corrects :" → suggest correctors (framework + app, RED-275).
  if (/corrects\s+.*:/.test(line)) {
    return Object.entries(correctorFiles).map(([name, cf]) => ({
      label: name,
      kind: CompletionItemKind.Function,
      detail: cf.origin === 'app' ? `App corrector: ${name}` : `Framework corrector: ${name}`,
    }));
  }

  // After "returns " → suggest schema names
  if (/returns\s+/.test(line)) {
    return Object.keys(schemaExports).map(name => ({
      label: name,
      kind: CompletionItemKind.Class,
      detail: `Schema: ${name}`,
    }));
  }

  // After "constrain :" → suggest constraint names
  if (/constrain\s+:/.test(line)) {
    return ['tone', 'compound', 'consistency', 'budget'].map(name => ({
      label: name,
      kind: CompletionItemKind.Property,
      detail: PRIMITIVE_DOCS.constrain?.detail,
    }));
  }

  // After "on :" → suggest signal names from extract declarations in the file
  if (/on\s+:/.test(line)) {
    const text = doc.getText();
    const signals = [];
    for (const m of text.matchAll(/extract\s+:(\w+)/g)) {
      signals.push(m[1]);
    }
    return signals.map(name => ({
      label: name,
      kind: CompletionItemKind.Event,
      detail: `Signal: ${name}`,
    }));
  }

  // After "mode :" → suggest modes
  if (/mode\s+:/.test(line)) {
    return [
      { label: 'agentic',  kind: CompletionItemKind.EnumMember, detail: 'Multi-turn tool-use loop' },
      { label: 'retro',    kind: CompletionItemKind.EnumMember, detail: 'Retro memory agent (RED-215 phase 4)' },
      { label: 'decision', kind: CompletionItemKind.EnumMember, detail: 'Forced-choice/yes-no via a lightweight decision model (#275)' },
    ];
  }

  // After "model :" → suggest aliases from app/config/models.rb (RED-237).
  if (/^\s*model\s+:/.test(line)) {
    return Object.entries(modelAliases).map(([name, ma]) => ({
      label: name,
      kind: CompletionItemKind.Value,
      detail: `→ ${ma.value}`,
    }));
  }

  // Inside a `model "<prefix>:..."` (or `embed: "<prefix>:..."`) literal,
  // before the colon → suggest provider prefixes: framework built-ins plus
  // discovered app/providers/*.ts (RED-393). App providers shadow built-ins
  // on prefix collision, matching the runtime registry order. Inserts
  // `<prefix>:` so the model name can follow.
  if (/(?:\bmodel\s+|\bembed:\s*)"[^":]*$/.test(line)) {
    const prefixes = new Map();
    for (const [name, desc] of Object.entries(BUILTIN_PROVIDERS)) {
      prefixes.set(name, `Built-in provider — ${desc}`);
    }
    // App providers second so they win on prefix collision.
    for (const name of Object.keys(providerDefs)) {
      prefixes.set(name, `App provider — app/providers/${name}.ts`);
    }
    return [...prefixes].map(([name, detail]) => ({
      label: name,
      kind: CompletionItemKind.Value,
      detail,
      insertText: `${name}:`,
    }));
  }

  // After "action :" → suggest action names (RED-212). Only applies inside
  // trigger blocks, but we don't do full parse-context detection — the
  // `action :` prefix is distinctive enough to avoid noise.
  if (/\baction\s+:/.test(line)) {
    return Object.entries(actionDefs).map(([name, ad]) => ({
      label: name,
      kind: CompletionItemKind.Function,
      detail: ad.description,
    }));
  }

  // After "writes_memory_via :" → suggest gens that declare `mode :retro`
  // (RED-215 phase 4).
  if (/^\s*writes_memory_via\s+:/.test(line)) {
    const retroAgents = [];
    const gensDir = path.join(appPkgRoot, 'app/gens');
    if (fs.existsSync(gensDir)) {
      for (const f of fs.readdirSync(gensDir)) {
        if (!f.endsWith('.cmb.rb')) continue;
        const content = fs.readFileSync(path.join(gensDir, f), 'utf8');
        if (!/mode\s+:retro\b/.test(content)) continue;
        const classMatch = content.match(/class\s+(\w+)/);
        if (classMatch) {
          retroAgents.push({
            label: classMatch[1],
            kind: CompletionItemKind.Class,
            detail: `Retro agent from ${f}`,
          });
        }
      }
    }
    return retroAgents;
  }

  // After "scope: :" inside a memory decl → suggest memory pools (RED-215).
  if (/\bscope:\s*:/.test(line)) {
    return Object.entries(memoryPools).map(([name, mp]) => ({
      label: name,
      kind: CompletionItemKind.Value,
      detail: 'memory pool',
      documentation: mp.content,
    }));
  }

  // After "memory" at start of line → suggest memory kwargs.
  if (/^\s*memory\s+$/.test(line) || /^\s*memory\s+:\w+,\s*$/.test(line)) {
    return [
      { label: 'strategy:',   kind: CompletionItemKind.Property, detail: ':sliding_window | :semantic | :log' },
      { label: 'size:',       kind: CompletionItemKind.Property, detail: 'For :sliding_window — last N entries' },
      { label: 'top_k:',      kind: CompletionItemKind.Property, detail: 'For :semantic — nearest-neighbor count' },
      { label: 'embed:',      kind: CompletionItemKind.Property, detail: 'For :semantic — embedding model id' },
      { label: 'scope:',      kind: CompletionItemKind.Property, detail: ':session (default) | :global | :pool_name' },
      { label: 'keyed_by:',   kind: CompletionItemKind.Property, detail: 'Subkey for pool lookups' },
      { label: 'retain:',     kind: CompletionItemKind.Property, detail: '{ ttl: "30d", max_entries: 1000 } — RED-239' },
      { label: 'query:',      kind: CompletionItemKind.Property, detail: 'Literal query for :semantic — RED-238' },
      { label: 'arg_field:',  kind: CompletionItemKind.Property, detail: 'Pluck query from ctx.input JSON — RED-238' },
    ];
  }

  // After "enrich :" → suggest available agents from workspace scan
  if (/enrich\s+:/.test(line)) {
    // Scan for agent classes in the workspace
    const agentCompletions = [];
    const gensDir = path.join(appPkgRoot, 'app/gens');
    if (fs.existsSync(gensDir)) {
      for (const f of fs.readdirSync(gensDir)) {
        if (!f.endsWith('.cmb.rb')) continue;
        const name = f.replace('.cmb.rb', '');
        const content = fs.readFileSync(path.join(gensDir, f), 'utf8');
        const classMatch = content.match(/class\s+(\w+)/);
        if (classMatch) {
          agentCompletions.push({
            label: classMatch[1],
            kind: CompletionItemKind.Class,
            detail: `Agent from ${f}`,
          });
        }
      }
    }
    return agentCompletions;
  }

  // After "security" at start of line → suggest security keywords
  if (/^\s*security\s*$/.test(line)) {
    return [
      { label: 'network:',    kind: CompletionItemKind.Property, detail: 'Network egress policy { allowlist, denylist, block_private, block_metadata }' },
      { label: 'filesystem:', kind: CompletionItemKind.Property, detail: 'Filesystem policy { allowlist_paths } — RED-258' },
      { label: 'exec:',       kind: CompletionItemKind.Property, detail: 'Exec policy { runtime, language, cpu, memory, timeout } — RED-248/254/258/259' },
    ];
  }

  // After "budget" at start of line → suggest budget keywords
  if (/^\s*budget\s*$/.test(line)) {
    return [
      { label: 'per_tool:', kind: CompletionItemKind.Property, detail: 'Per-tool limits { toolname: { max_calls } }' },
      { label: 'per_run:',  kind: CompletionItemKind.Property, detail: 'Per-run limits { max_calls }' },
    ];
  }

  // Start of line → suggest primitives
  if (/^\s*$/.test(line) || /^\s+\w*$/.test(line)) {
    return Object.entries(PRIMITIVE_DOCS).map(([name, info]) => ({
      label: name,
      kind: CompletionItemKind.Keyword,
      detail: info.detail,
      documentation: { kind: MarkupKind.Markdown, value: info.doc },
    }));
  }

  return [];
});

// ── Helpers ───────────────────────────────────────────────────────────

function getWordAt(line, pos) {
  // Find the word at the cursor position
  const before = line.slice(0, pos + 1);
  const after = line.slice(pos);
  const startMatch = before.match(/(\w+)$/);
  const endMatch = after.match(/^(\w*)/);
  if (!startMatch) return null;
  return startMatch[1] + (endMatch ? endMatch[1].slice(1) : '');
}

// ── Initialize ────────────────────────────────────────────────────────

connection.onInitialize(async (params) => {
  workspaceRoot = params.workspaceFolders?.[0]?.uri?.replace('file://', '') ?? '';
  await scanWorkspace();

  return {
    capabilities: {
      textDocumentSync: 1,
      hoverProvider: true,
      definitionProvider: true,
      completionProvider: {
        triggerCharacters: [':', ' '],
      },
    },
  };
});

// Re-scan when files change
documents.onDidChangeContent(() => {
  scanWorkspace().catch((err) => {
    console.error('[cambium-syntax] workspace re-scan failed:', err);
  });
});

documents.listen(connection);
connection.listen();
