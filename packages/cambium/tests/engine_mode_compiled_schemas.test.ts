/**
 * Engine-mode schemas resolution: a PUBLISHED engine host ships compiled
 * `schemas.js` (the `.ts` source is not in the npm tarball). runGenFromIr's
 * engine discovery must resolve the compiled sibling — previously it
 * hardcoded `schemas.ts` and hard-failed every compiled host (found wiring
 * redwood-scanner's cambium/triage_decision engine into dist, 2026-12-02).
 *
 * Fixture: engine folder with ONLY schemas.js (no .ts). A dev-time caller
 * with schemas.ts present keeps working (existing engine_mode_e2e covers it);
 * this test pins the compiled-host half.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = process.cwd();

function setupCompiledEngine(engineDir: string) {
  mkdirSync(engineDir, { recursive: true });
  writeFileSync(join(engineDir, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(engineDir, 'cambium.engine.json'), JSON.stringify({ name: 'compiled_engine', version: '0.1.0' }));
  // Compiled sibling ONLY — no schemas.ts anywhere.
  writeFileSync(join(engineDir, 'schemas.js'), 'export const CompiledReport = { $id: "CompiledReport", type: "object" };\n');
  writeFileSync(
    join(engineDir, 'compiled_gen.cmb.rb'),
    [
      'class CompiledGen < GenModel',
      '  describe "compiled-host regression gen"',
      '  model "omlx:mock-model"',
      '  returns CompiledReport',
      '  def run(input)',
      '    generate "summarize" do',
      '      with context: input',
      '      returns CompiledReport',
      '    end',
      '  end',
      'end',
      '',
    ].join('\n'),
  );
}

describe('engine-mode compiled-host schemas resolution', () => {
  it('runGenFromIr loads schemas.js when no schemas.ts exists', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'cambium-compiled-engine-'));
    const engineDir = join(scratch, 'engine');
    try {
      setupCompiledEngine(engineDir);

      const ruby = spawnSync('ruby', [
        join(REPO_ROOT, 'ruby', 'cambium', 'compile.rb'),
        join(engineDir, 'compiled_gen.cmb.rb'),
        '--method', 'run',
      ], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
      expect(ruby.status, `compile failed: ${ruby.stderr}`).toBe(0);
      const ir = JSON.parse(ruby.stdout);

      const runner = await import('../../cambium-runner/src/index.js');
      process.env.CAMBIUM_ALLOW_MOCK = '1';
      try {
        const result = await runner.runGenFromIr({ ir, engineDir, mock: true });
        // The historical failure mode was exactly this throw:
        // "Engine schemas file not found: <engineDir>/schemas.ts".
        expect(result.errorMessage ?? '', 'run must not fail on schemas resolution').not.toMatch(/schemas file not found/i);
        expect(result.ok, `unexpected failure: ${result.errorMessage}`).toBe(true);
      } finally {
        delete process.env.CAMBIUM_ALLOW_MOCK;
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
