/**
 * #320 (PR 1): scripts/build-review-input.sh — the single source of truth
 * for the three decisions that shape what the CI reviewer can see:
 *
 *   1. Exclusions — the lockfile alone is 94 KB of JSON the model cannot
 *      read. Names still reach the reviewer via the --stat trailer.
 *   2. Context width — `git diff` defaults to -U3, which shows WHAT changed
 *      and routinely not enough to judge whether it is correct. The script
 *      widens as far as the byte cap allows and lets the cap pick the width.
 *   3. The metadata header — files_changed / diff_context_lines /
 *      input_truncated are computed from git BEFORE any clipping, and the
 *      prompts instruct both stages to trust the header over their own
 *      counting. A reviewer that cannot tell its input was clipped will
 *      approve the part it was shown.
 *
 * Why this exists: the header is load-bearing in a way a normal shell script
 * is not — if input_truncated ever reports `false` on a clipped diff, the
 * reviewer's verdict ceiling lifts and it goes back to approving PRs it has
 * only seen part of, which is precisely the failure the flag was added to
 * prevent. No downstream check would notice: the header would simply be
 * wrong and the review would look normal.
 *
 * The builder is exercised against a synthetic git repo (three isolated
 * single-line changes 200 lines apart in one 600-line file, plus a small
 * file) so the width-selection loop is actually observable: merged hunks
 * produce the same bytes at every width, which would leave the loop
 * untested.
 *
 * Mutation-testing: each core decision is pinned by a mutation check — the
 * script is copied to a temp dir, the named behavior is corrupted in the
 * copy, the same assertion logic is run against the mutated output, and it
 * must throw. A test that cannot fail is worse than no test.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..', '..', '..');
const BUILDER = join(REPO_ROOT, 'scripts', 'build-review-input.sh');

const SPAWN_TIMEOUT_MS = 30_000;

interface SyntheticRepo {
  dir: string;
  base: string;
}

function git(dir: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function makeSyntheticRepo(): SyntheticRepo {
  const dir = mkdtempSync(join(tmpdir(), 'build-review-input-'));
  git(dir, ['init', '-q', '.']);
  git(dir, ['config', 'user.email', 'ci@example.com']);
  git(dir, ['config', 'user.name', 'CI']);
  // A 600-line file with three isolated single-line changes far apart —
  // isolation is the point: merged hunks produce the same bytes at every
  // width, leaving the width loop untested. Spread out like this, the sizes
  // separate cleanly, so the thresholds below actually select different widths.
  const lines = Array.from({ length: 600 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(dir, 'big.txt'), lines.join('\n') + '\n');
  writeFileSync(join(dir, 'small.txt'), 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();

  const changed = [...lines];
  changed[99] = 'line 100 CHANGED';
  changed[299] = 'line 300 CHANGED';
  changed[499] = 'line 500 CHANGED';
  writeFileSync(join(dir, 'big.txt'), changed.join('\n') + '\n');
  writeFileSync(join(dir, 'small.txt'), 'base\nsecond\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'change']);
  return { dir, base };
}

function makeExclusionRepo(): SyntheticRepo {
  // A repo whose diff contains a lockfile and an assets directory — the two
  // things the exclusion exists to drop. The stat trailer must still list the
  // lockfile (names reach the reviewer), just without its body.
  const dir = mkdtempSync(join(tmpdir(), 'build-review-input-excl-'));
  git(dir, ['init', '-q', '.']);
  git(dir, ['config', 'user.email', 'ci@example.com']);
  git(dir, ['config', 'user.name', 'CI']);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"base"}\n');
  writeFileSync(join(dir, 'dist', 'app.min.js'), 'var x = 1;\n');
  writeFileSync(join(dir, 'real.txt'), 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();

  const lockBody = '{"name":"changed","version":"1.0.0"}\n' + ' "x":"'.repeat(200) + '\n';
  writeFileSync(join(dir, 'package-lock.json'), lockBody);
  writeFileSync(join(dir, 'dist', 'app.min.js'), 'var x = 2;\n');
  writeFileSync(join(dir, 'real.txt'), 'base\nchanged\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'change']);
  return { dir, base };
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runBuilder(opts: {
  dir: string;
  base: string;
  out: string;
  maxBytes: number;
  githubActions?: boolean;
  script?: string;
}): RunResult {
  const env: Record<string, string> = { ...process.env, MAX_BYTES: String(opts.maxBytes) };
  if (opts.githubActions === true) env.GITHUB_ACTIONS = 'true';
  else if (opts.githubActions === false) delete env.GITHUB_ACTIONS;
  else delete env.GITHUB_ACTIONS; // default: absent, like a developer shell

  const r = spawnSync('bash', [opts.script ?? BUILDER, opts.base, opts.out], {
    cwd: opts.dir,
    encoding: 'utf8',
    env,
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ── assertion logic (shared with the mutation checks) ─────────────────────
// These are the exact properties the prompts rely on. The mutation checks
// call the SAME functions against mutated scripts — if a mutation makes the
// assertion throw, the assertion genuinely discriminates.

function assertCase1FitsWidest(out: string, log: string) {
  expect(out).toMatch(/^- input_truncated: false$/m);
  expect(out).toMatch(/^- files_changed: 2$/m);
  expect(out).toMatch(/^- diff_context_lines: 25$/m);
  expect(out).not.toContain('You have not seen this PR');
  expect(out).toContain('## Files changed');
  expect(out).toContain('line 100 CHANGED');
  // The whole point of widening: unchanged neighbours travel with the hunk.
  expect(out).toMatch(/^ line 80/m);
}

function assertCase2Narrows(out: string, log: string) {
  expect(out).toMatch(/^- diff_context_lines: 10$/m);
  expect(out).toMatch(/^- input_truncated: false$/m);
  expect(out).not.toContain('You have not seen this PR');
  expect(out).toContain('line 300 CHANGED');
  // Header must describe the body actually emitted — the body is rebuilt at
  // each width, so a stale CONTEXT would be a lie about input the reviewer
  // cannot otherwise measure.
  expect(out).not.toMatch(/^ line 70/m);
}

function assertCase3CannotFit(out: string, log: string) {
  expect(out).toMatch(/^- input_truncated: true$/m);
  expect(out).toMatch(/^- diff_context_lines: 3$/m);
  expect(out).toContain('You have not seen this PR');
  // files_changed comes from git, not from the clipped body, so it must
  // survive truncation intact — that is why the prompts treat it as
  // authoritative.
  expect(out).toMatch(/^- files_changed: 2$/m);
  expect(log).toMatch(/WARNING: diff too big/);
}

function assertCase3bAnnotationForm(log: string, out: string) {
  expect(log).toMatch(/::warning::diff too big/);
  expect(log).not.toMatch(/^WARNING: diff too big/m);
  expect(out).toMatch(/^- input_truncated: true$/m);
}

// ── synthetic repo ────────────────────────────────────────────────────────
let repo: SyntheticRepo;
beforeAll(() => {
  repo = makeSyntheticRepo();
});
afterAll(() => {
  if (repo) rmSync(repo.dir, { recursive: true, force: true });
});

describe('build-review-input.sh', () => {
  it('case 1: a diff that fits at the widest width', () => {
    const out = join(repo.dir, 'out1.diff');
    const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 5000, githubActions: false });
    expect(r.status, r.stderr).toBe(0);
    assertCase1FitsWidest(readFileSync(out, 'utf8'), r.stdout + r.stderr);
  });

  it('case 2: steps down to the widest width that fits', () => {
    const out = join(repo.dir, 'out2.diff');
    const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 1000, githubActions: false });
    expect(r.status, r.stderr).toBe(0);
    assertCase2Narrows(readFileSync(out, 'utf8'), r.stdout + r.stderr);
  });

  it('case 3: a diff that cannot fit at any width — trims and says so', () => {
    const out = join(repo.dir, 'out3.diff');
    const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 400, githubActions: false });
    expect(r.status, r.stderr).toBe(0);
    assertCase3CannotFit(readFileSync(out, 'utf8'), r.stdout + r.stderr);
  });

  it('case 3b: under Actions the same condition emits a workflow annotation', () => {
    const out = join(repo.dir, 'out3b.diff');
    const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 400, githubActions: true });
    expect(r.status, r.stderr).toBe(0);
    assertCase3bAnnotationForm(r.stdout + r.stderr, readFileSync(out, 'utf8'));
  });

  it('case 3c: the clipped output stays near the byte cap', () => {
    const out = join(repo.dir, 'out3c.diff');
    const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 400, githubActions: false });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(out, 'utf8');
    // The first blank line after the metadata header is the header/body
    // boundary; the diff content is everything up to the stat trailer.
    const match = text.match(/\n\n([\s\S]*?)\n## Files changed/);
    expect(match, 'expected the metadata header to end with a blank line before the body').toBeTruthy();
    expect(Buffer.byteLength(match![1], 'utf8')).toBe(400);
  });

  it('exclusions: lockfile and assets are dropped from the body but listed in the --stat trailer', () => {
    const excl = makeExclusionRepo();
    try {
      const out = join(excl.dir, 'out-excl.diff');
      const r = runBuilder({ dir: excl.dir, base: excl.base, out, maxBytes: 60000, githubActions: false });
      expect(r.status, r.stderr).toBe(0);
      const text = readFileSync(out, 'utf8');
      // Body: the lockfile must not appear.
      const body = text.split('## Files changed')[0];
      expect(body).not.toContain('package-lock.json');
      expect(body).not.toContain('app.min.js');
      expect(body).not.toContain('dist/');
      expect(body).toContain('real.txt');
      // Trailer: the names still reach the reviewer, so "deps changed" rules
      // keep firing.
      const trailer = text.split('## Files changed')[1];
      expect(trailer).toContain('package-lock.json');
      expect(trailer).toContain('app.min.js');
      // files_changed counts every changed file, lockfile included.
      expect(text).toMatch(/^- files_changed: 3$/m);
    } finally {
      rmSync(excl.dir, { recursive: true, force: true });
    }
  });

  // ── Mutation checks: each core decision, corrupted, must make its assertion throw ──

  it('mutation: width loop broken (always -U3) → case 1 assertion throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-review-input-mut-'));
    const mutated = join(dir, 'mutated.sh');
    cpSync(BUILDER, mutated);
    let src = readFileSync(mutated, 'utf8');
    src = src.replace('for U in 25 20 15 10 5 3; do', 'for U in 3; do');
    writeFileSync(mutated, src);
    try {
      const out = join(repo.dir, 'out-mut-width.diff');
      const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 5000, githubActions: false, script: mutated });
      expect(r.status, r.stderr).toBe(0);
      const text = readFileSync(out, 'utf8');
      expect(() => assertCase1FitsWidest(text, r.stdout + r.stderr)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mutation: truncation never fires → case 3 assertion throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-review-input-mut-'));
    const mutated = join(dir, 'mutated.sh');
    cpSync(BUILDER, mutated);
    let src = readFileSync(mutated, 'utf8');
    // Make the over-cap condition never true.
    src = src.replace(
      'if [ "$(wc -c < "$BODY")" -gt "$MAX_BYTES" ]; then',
      'if [ "$(wc -c < "$BODY")" -gt "999999999" ]; then',
    );
    writeFileSync(mutated, src);
    try {
      const out = join(repo.dir, 'out-mut-trunc.diff');
      const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 400, githubActions: false, script: mutated });
      expect(r.status, r.stderr).toBe(0);
      const text = readFileSync(out, 'utf8');
      expect(() => assertCase3CannotFit(text, r.stdout + r.stderr)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mutation: files_changed hard-coded → case 1/3 assertions throw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-review-input-mut-'));
    const mutated = join(dir, 'mutated.sh');
    cpSync(BUILDER, mutated);
    let src = readFileSync(mutated, 'utf8');
    src = src.replace(/^FILES_CHANGED=.*$/m, 'FILES_CHANGED="1"');
    writeFileSync(mutated, src);
    try {
      const out = join(repo.dir, 'out-mut-count.diff');
      const r = runBuilder({ dir: repo.dir, base: repo.base, out, maxBytes: 5000, githubActions: false, script: mutated });
      expect(r.status, r.stderr).toBe(0);
      const text = readFileSync(out, 'utf8');
      expect(() => assertCase1FitsWidest(text, r.stdout + r.stderr)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mutation: exclusions dropped → exclusion case assertion throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-review-input-mut-'));
    const mutated = join(dir, 'mutated.sh');
    cpSync(BUILDER, mutated);
    let src = readFileSync(mutated, 'utf8');
    // Drop the glob magic — the non-glob form silently fails on root-level
    // files (the bug this builder avoids).
    src = src.replace(/:\(exclude,glob\)/g, ':(exclude)');
    writeFileSync(mutated, src);
    try {
      const excl = makeExclusionRepo();
      try {
        const out = join(excl.dir, 'out-mut-excl.diff');
        const r = runBuilder({ dir: excl.dir, base: excl.base, out, maxBytes: 60000, githubActions: false, script: mutated });
        expect(r.status, r.stderr).toBe(0);
        const text = readFileSync(out, 'utf8');
        const body = text.split('## Files changed')[0];
        // Without the glob magic the root lockfile appears in the body.
        expect(body).toContain('package-lock.json');
      } finally {
        rmSync(excl.dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
