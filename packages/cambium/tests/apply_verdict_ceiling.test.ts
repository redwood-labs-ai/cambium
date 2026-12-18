/**
 * #320/#336 — scripts/apply-verdict-ceiling.mjs: the deterministic verdict
 * ceiling that makes `input_truncated` load-bearing.
 *
 * The reviewer's prompt carries the ceiling as a rule (approve is unavailable
 * on a clipped diff). A rule is not a floor: #333's review approved a diff it
 * had only seen 8 of 25 files of. This script reads the same metadata header
 * the models read and downgrades an `approve` itself, so the posted verdict
 * cannot exceed what the reviewer was shown.
 *
 * The header-parse pin matters as much as the downgrade: the truncation flag
 * must come from the metadata header BEFORE the first `diff --git` line. A PR
 * that edits this machinery contains the literal string
 * `- input_truncated: true` inside its own diff hunks — parsing the whole
 * file would trip the ceiling on every future change to these very files.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..', '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'apply-verdict-ceiling.mjs');

const SPAWN_TIMEOUT_MS = 15_000;

let root: string;

interface Concern {
  severity: string;
  category: string;
  message: string;
  file?: string;
}

interface ReviewJson {
  summary: string;
  concerns: Concern[];
  overall_verdict: string;
}

function review(verdict: string, concerns: Concern[] = []): ReviewJson {
  return { summary: 'stub', concerns, overall_verdict: verdict };
}

function inputWith(truncated: string): string {
  return [
    '## Review input metadata (authoritative — trust over your own count)',
    '- files_changed: 25',
    '- diff_context_lines: 6',
    `- input_truncated: ${truncated}`,
    '## Files changed (git diff --stat; lockfile and assets shown here, bodies omitted)',
    ' src/foo.ts | 10 +-',
    'diff --git a/src/foo.ts b/src/foo.ts',
    '--- a/src/foo.ts',
    '+++ b/src/foo.ts',
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    '',
  ].join('\n');
}

/** Writes review.json + pr.diff into a fresh per-case dir; returns the paths. */
function writeCase(name: string, reviewObj: ReviewJson | null, inputContent: string | null) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const reviewPath = join(dir, 'review.json');
  const inputPath = join(dir, 'pr.diff');
  if (reviewObj !== null) writeFileSync(reviewPath, JSON.stringify(reviewObj));
  if (inputContent !== null) writeFileSync(inputPath, inputContent);
  return { dir, reviewPath, inputPath };
}

function spawn(scriptArgs: string[]) {
  return spawnSync('node', [SCRIPT, ...scriptArgs], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
}

function readReview(reviewPath: string): ReviewJson {
  return JSON.parse(readFileSync(reviewPath, 'utf8'));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'orion-ceiling-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('apply-verdict-ceiling (#320/#336)', () => {
  it('downgrades approve to approve_with_suggestions when the input was truncated, and says why', () => {
    const { reviewPath } = writeCase('downgrade', review('approve'), inputWith('true'));
    const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('DOWNGRADED');
    const out = readReview(reviewPath);
    expect(out.overall_verdict).toBe('approve_with_suggestions');
    expect(out.concerns).toHaveLength(1);
    expect(out.concerns[0].category).toBe('review-input-truncated');
    expect(out.concerns[0].severity).toBe('suggestion');
    expect(out.concerns[0].message).toContain('#320/#336');
    expect(out.summary).toBe('stub'); // the model's own fields survive untouched
  });

  it('appends the ceiling concern to existing concerns instead of replacing them', () => {
    const { reviewPath } = writeCase(
      'append',
      review('approve', [{ severity: 'nit', category: 'style', message: 'x' }]),
      inputWith('true'),
    );
    expect(spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]).status).toBe(0);
    const out = readReview(reviewPath);
    expect(out.concerns).toHaveLength(2);
    expect(out.concerns[0]).toEqual({ severity: 'nit', category: 'style', message: 'x' });
    expect(out.concerns[1].category).toBe('review-input-truncated');
  });

  it('leaves approve_with_suggestions and request_changes alone when truncated', () => {
    for (const verdict of ['approve_with_suggestions', 'request_changes']) {
      const { reviewPath } = writeCase(`noop-${verdict}`, review(verdict), inputWith('true'));
      const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
      expect(r.stdout).toContain('no-op');
      expect(readReview(reviewPath).overall_verdict).toBe(verdict);
    }
  });

  it('leaves approve alone when the input was NOT truncated', () => {
    const { reviewPath } = writeCase('untruncated', review('approve'), inputWith('false'));
    const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
    expect(r.stdout).toContain('no-op');
    expect(readReview(reviewPath).overall_verdict).toBe('approve');
  });

  it('does not trip on the literal header string appearing inside diff hunks', () => {
    // A PR that edits the review machinery contains `- input_truncated: true`
    // in its own hunks; the flag must be read from the header only.
    const poisoned = [
      '## Review input metadata (authoritative — trust over your own count)',
      '- files_changed: 1',
      '- diff_context_lines: 3',
      '- input_truncated: false',
      'diff --git a/scripts/apply-verdict-ceiling.mjs b/scripts/apply-verdict-ceiling.mjs',
      '+  truncated = /^- input_truncated:\\s*true\\s*$/m.test(headerRegion);',
      '+// - input_truncated: true',
      '',
    ].join('\n');
    const { reviewPath } = writeCase('poisoned', review('approve'), poisoned);
    const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
    expect(r.stdout).toContain('no-op');
    expect(readReview(reviewPath).overall_verdict).toBe('approve');
  });

  it('treats a missing header (no metadata block at all) as not truncated', () => {
    const { reviewPath } = writeCase('noheader', review('approve'), 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
    const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
    expect(r.stdout).toContain('no-op');
    expect(readReview(reviewPath).overall_verdict).toBe('approve');
  });

  it('is idempotent — a second run adds nothing', () => {
    const { reviewPath } = writeCase('idempotent', review('approve'), inputWith('true'));
    const inputPath = join(dirname(reviewPath), 'pr.diff');
    expect(spawn([reviewPath, inputPath]).status).toBe(0);
    const first = readFileSync(reviewPath, 'utf8');
    const r = spawn([reviewPath, inputPath]);
    expect(r.stdout).toContain('no-op');
    expect(readFileSync(reviewPath, 'utf8')).toBe(first);
  });

  it('passes through (exit 0, verdict untouched, warning on stderr) when the review input file is missing', () => {
    const { reviewPath } = writeCase('missing-input', review('approve'), null);
    const r = spawn([reviewPath, join(dirname(reviewPath), 'no-such-input.diff')]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('warning');
    expect(readReview(reviewPath).overall_verdict).toBe('approve');
  });

  it('exits 2 when review.json is missing — a ceiling over nothing is not a ceiling', () => {
    const { inputPath } = writeCase('missing-review', null, inputWith('true'));
    const r = spawn([join(dirname(inputPath), 'no-such-review.json'), inputPath]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('cannot read/parse');
  });

  it('exits 2 when review.json is unparseable', () => {
    const dir = join(root, 'unparseable');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'review.json'), '{ not json');
    writeFileSync(join(dir, 'pr.diff'), inputWith('true'));
    const r = spawn([join(dir, 'review.json'), join(dir, 'pr.diff')]);
    expect(r.status).toBe(2);
  });

  it('exits 2 on a JSON payload that is not a review (no overall_verdict)', () => {
    const dir = join(root, 'not-a-review');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'review.json'), JSON.stringify({ summary: 'not a review' }));
    writeFileSync(join(dir, 'pr.diff'), inputWith('true'));
    const r = spawn([join(dir, 'review.json'), join(dir, 'pr.diff')]);
    expect(r.status).toBe(2);
  });

  it('handles a truncated input with no diff body (header + stat trailer only)', () => {
    const headerOnly = [
      '## Review input metadata (authoritative — trust over your own count)',
      '- files_changed: 3',
      '- diff_context_lines: 3',
      '- input_truncated: true',
    ].join('\n');
    const { reviewPath } = writeCase('header-only', review('approve'), headerOnly);
    const r = spawn([reviewPath, join(dirname(reviewPath), 'pr.diff')]);
    expect(r.status).toBe(0);
    expect(readReview(reviewPath).overall_verdict).toBe('approve_with_suggestions');
  });
});