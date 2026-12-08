/**
 * #296: compiled IR must not embed the build-machine absolute path.
 *
 * `entry.source` keeps its job ("where the gen lives" — runners
 * re-resolve it against run-time cwd; see C - IR § entry.source
 * portability), but an absolute gen/pipeline path passed to
 * `cambium compile` used to be stamped verbatim into every emitted
 * `.ir.json` — leaking the build machine's layout (`/home/<user>/…`,
 * `C:\Users\…`) into distributable artifacts and making artifacts
 * byte-different per build host. Now: paths at/under the compile cwd
 * emit workspace-relative; paths outside it stay operator-supplied
 * verbatim (an honest absolute pointer beats a relative lie).
 *
 * Workspace layout mirrors run_ir.test.ts's engine fixtures
 * (sentinel + app/gens + Genfile). Everything lives under tmpdir —
 * never inside REPO_ROOT, so the repo's own compile-all never walks
 * these fixtures.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = process.cwd();
const CLI = join(REPO_ROOT, 'cli/cambium.mjs');

let ws: string; // engine workspace (compile cwd lives inside it)
let otherWs: string; // second bare workspace for out-of-cwd + isolation runs
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'cambium-296-ws-'));
  otherWs = mkdtempSync(join(tmpdir(), 'cambium-296-other-'));
});
afterEach(() => {
  for (const dir of [ws, otherWs]) {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

function runCli(args: string[], cwd: string) {
  return spawnSync('node', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });
}

/** Engine workspace: sentinel + contracts + one gen + its Genfile. Returns gen path. */
function writeGenWorkspace(root: string): string {
  writeFileSync(join(root, 'cambium.engine.json'), '{}');
  writeFileSync(join(root, 'Genfile.toml'), `[package]\nname = "ws"\nversion = "0.0.0"\n`);
  mkdirSync(join(root, 'app/gens'), { recursive: true });
  const gen = join(root, 'app/gens/tag.cmb.rb');
  writeFileSync(gen, `
class TagGen < GenModel
  model "omlx:stub"
  system "inline"
  returns do
    field :summary, String
  end

  def analyze(document)
    generate "go" do
      with context: document
    end
  end
end
`.trim());
  return gen;
}

describe('#296 portable entry.source', () => {
  it('absolute gen path inside cwd compiles to a workspace-relative entry.source', () => {
    writeGenWorkspace(ws);
    const res = runCli(
      ['compile', join(ws, 'app/gens/tag.cmb.rb'), '--method', 'analyze', '-o', 'tag.ir.json'],
      ws,
    );
    expect(res.status, res.stderr).toBe(0);

    const ir = JSON.parse(readFileSync(join(ws, 'tag.ir.json'), 'utf8'));
    expect(ir.entry.source).toBe('app/gens/tag.cmb.rb');
    expect(ir.entry.source.startsWith('/')).toBe(false);
  });

  it('absolute and relative invocations of the same gen emit byte-identical IR', () => {
    const gen = writeGenWorkspace(ws);
    const abs = runCli(['compile', gen, '--method', 'analyze', '-o', 'abs.ir.json'], ws);
    expect(abs.status, abs.stderr).toBe(0);
    const rel = runCli(['compile', 'app/gens/tag.cmb.rb', '--method', 'analyze', '-o', 'rel.ir.json'], ws);
    expect(rel.status, rel.stderr).toBe(0);

    const absBytes = readFileSync(join(ws, 'abs.ir.json'), 'utf8');
    const relBytes = readFileSync(join(ws, 'rel.ir.json'), 'utf8');
    expect(JSON.parse(absBytes).entry.source).toBe('app/gens/tag.cmb.rb');
    // Host-independent build: the whole artifact, not just entry.source,
    // is byte-identical whether the operator passed abs or rel.
    expect(absBytes).toBe(relBytes);
  });

  it('gen outside cwd keeps the operator-supplied absolute path verbatim', () => {
    const gen = writeGenWorkspace(otherWs); // gen lives in otherWs…
    const out = join(ws, 'tag.ir.json');
    const res = runCli(['compile', gen, '--method', 'analyze', '-o', out], ws); // …compiled from ws
    expect(res.status, res.stderr).toBe(0);

    const ir = JSON.parse(readFileSync(out, 'utf8'));
    // Out-of-workspace: preserve the raw path — a relative path here
    // would resolve into the wrong place on any other machine.
    expect(ir.entry.source).toBe(gen);
  });

  it('pipeline IR entry.source is relativized the same way', () => {
    writeGenWorkspace(ws); // sentinel + Genfile + sibling gen for `gen:` refs
    mkdirSync(join(ws, 'app/pipelines'), { recursive: true });
    const pipeRel = 'app/pipelines/sweep.pipeline.rb';
    writeFileSync(join(ws, pipeRel), `
class Sweep296 < Pipeline
  input :doc, schema: Ticket296

  step :triage, gen: TagGen, method: :analyze,
    with: { document: bind(:input).doc }

  def run(doc)
  end
end
`.trim());
    const out = join(ws, 'sweep.ir.json');
    const res = runCli(['compile', join(ws, pipeRel), '-o', out], ws); // no --method → { method => ir } map
    expect(res.status, res.stderr).toBe(0);

    const ir = JSON.parse(readFileSync(out, 'utf8'));
    expect(ir.run.entry.source).toBe(pipeRel);
    expect(ir.run.name).toBe('Sweep296');
  });

  it('no absolute build-machine path survives anywhere in the emitted gen IR', () => {
    writeGenWorkspace(ws);
    const res = runCli(
      ['compile', join(ws, 'app/gens/tag.cmb.rb'), '--method', 'analyze', '-o', 'tag.ir.json'],
      ws,
    );
    expect(res.status, res.stderr).toBe(0);

    const text = readFileSync(join(ws, 'tag.ir.json'), 'utf8');
    expect(text).not.toContain(ws);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toMatch(/"source": *\//);
  });
});
