/**
 * #301 — effort on a mixed fallback chain warns, doesn't error.
 *
 * RED-421 fallbacks are a deliberate degrade; a leg that can't honor
 * `effort` is a legal config whose loss must be named. The warning fires
 * at compile time (compile.rb `warn` → stderr) because only there are the
 * fallback ids alias-resolved — the lint surface regex-scans sources and
 * can't name them. IR JSON goes to stdout and stays clean.
 *
 * anthropic: and omlx: both honor the control (#317); anything else warns.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function compile(genBody: string): { stdout: string; stderr: string; status: number } {
  const dir = mkdtempSync(join(tmpdir(), 'cambium-effort-warn-'));
  dirs.push(dir);
  const path = join(dir, `${basename(dir)}.cmb.rb`);
  writeFileSync(path, genBody);
  const r = spawnSync(
    'ruby',
    [`${REPO_ROOT}/ruby/cambium/compile.rb`, path, '--method', 'analyze', '--arg', 'packages/cambium/examples/fixtures/incident.txt'],
    { encoding: 'utf8', cwd: REPO_ROOT },
  );
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status ?? 1 };
}

const GEN = (model: string, effort: string | null) => `
class WarnGen < GenModel
  model ${model}
  system "inline"
  ${effort ? `effort ${effort}` : ''}
  returns do
    field :result, String
  end
  def analyze(doc)
    generate "go" do
      with context: doc
    end
  end
end
`.trim() + '\n';

describe('#301 effort warning on mixed fallback chains', () => {
  it('warns once per non-honoring fallback, naming it specifically', () => {
    const r = compile(GEN('"anthropic:claude-opus-4-7", "ollama:qwen", "ollama:small"', ':max'));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).effort).toBe('max');
    const warns = r.stderr.split('\n').filter((l) => l.includes('effort:'));
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain("fallback[0] 'ollama:qwen'");
    expect(warns[1]).toContain("fallback[1] 'ollama:small'");
    expect(warns[0]).toContain("applies to 'anthropic:claude-opus-4-7'");
  });

  it('is silent when every leg honors effort (anthropic + omlx + maya mix)', () => {
    const r = compile(GEN('"anthropic:claude-opus-4-7", "maya:glm-5.3-flash", "omlx:glm-5.3-flash"', ':high'));
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('effort:');
  });

  it('accepts effort on a maya: id (#361 — app provider on the openaiCompatible factory)', () => {
    const r = compile(GEN('"maya:glm-5.3-flash"', ':high'));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).model.id).toBe('maya:glm-5.3-flash');
    expect(r.stderr).not.toContain('effort:');
  });

  it('is silent when no effort is declared', () => {
    const r = compile(GEN('"anthropic:claude-opus-4-7", "ollama:qwen"', null));
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('effort:');
  });

  it('still refuses when no leg honors effort (primary is the mistake)', () => {
    const r = compile(GEN('"ollama:qwen"', ':high'));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('can only be used with an Anthropic, omlx, or maya model');
  });
});
