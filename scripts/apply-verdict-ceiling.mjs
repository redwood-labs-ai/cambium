#!/usr/bin/env node
// apply-verdict-ceiling.mjs — the deterministic verdict ceiling for the
// CI review pipeline (#320 / #336).
//
// The reviewer's system prompt already carries the ceiling as a rule: when
// the diff body was clipped at the byte cap (`input_truncated: true` in the
// review-input metadata header), `approve` is unavailable — a review of a
// partial diff cannot honestly bless the whole PR. A prompt rule is the
// layer that has already failed once here (#333: the clipped-input review
// approved outright, twice asking for tests the diff contained). This
// script is the floor: it reads the same deterministic header the models
// read — computed by scripts/build-review-input.sh from git BEFORE any
// clipping — and downgrades an `approve` to `approve_with_suggestions`,
// adding a concern that says the review was partial and why the verdict
// moved.
//
// Usage: node scripts/apply-verdict-ceiling.mjs <review.json> <review-input-file>
//
// Exit codes:
//   0  ceiling applied, or a verified no-op (verdict not `approve`, or the
//      input says the diff was not truncated)
//   2  <review.json> missing or unparseable — the pipeline step that should
//      have produced it failed, so this invocation cannot vouch for the
//      verdict it is being asked to ceiling
// A missing/unreadable review-INPUT file is a warning, not an error: with no
// header to read, the verdict stands unmodified (the workflow always builds
// the input, so this only fires on a broken manual run).
//
// Idempotent: a second run over an already-downgraded review is a no-op.

import { readFileSync, writeFileSync } from 'node:fs';

const HEADER_SCAN_BYTES = 65536;

function fail(msg) {
  console.error(`apply-verdict-ceiling: ${msg}`);
  process.exit(2);
}

function main() {
  const [reviewPath, inputPath] = process.argv.slice(2);
  if (!reviewPath || !inputPath) {
    fail('usage: apply-verdict-ceiling.mjs <review.json> <review-input-file>');
  }

  let review;
  try {
    review = JSON.parse(readFileSync(reviewPath, 'utf8'));
  } catch (err) {
    fail(`cannot read/parse review JSON at ${reviewPath}: ${err.message}`);
  }
  if (!review || typeof review !== 'object' || typeof review.overall_verdict !== 'string') {
    fail(`${reviewPath} does not look like a CambiumCiReview (missing overall_verdict)`);
  }

  // The truncation flag lives in the metadata header, which build-review-input.sh
  // writes at the very top of the file. Only scan the region BEFORE the first
  // `diff --git` line (capped at HEADER_SCAN_BYTES when the file has no diff
  // body): a hunk in the diff itself could contain the literal
  // `- input_truncated: true` — e.g. a PR that edits this very machinery — and
  // must not trip the ceiling.
  let truncated = false;
  let inputReadable = true;
  let raw;
  try {
    raw = readFileSync(inputPath, 'utf8').slice(0, HEADER_SCAN_BYTES);
  } catch {
    inputReadable = false;
  }
  if (inputReadable) {
    const gitStart = raw.search(/^diff --git /m);
    const headerRegion = gitStart === -1 ? raw : raw.slice(0, gitStart);
    truncated = /^- input_truncated:\s*true\s*$/m.test(headerRegion);
  } else {
    console.warn(
      `apply-verdict-ceiling: warning — cannot read review input ${inputPath}; ` +
        'truncation unknown, verdict left as-is',
    );
  }

  const before = review.overall_verdict;
  if (!truncated) {
    console.log(`apply-verdict-ceiling: no-op (input_truncated=${inputReadable ? 'false' : 'unknown'}, verdict=${before})`);
    return;
  }
  if (before !== 'approve') {
    console.log(`apply-verdict-ceiling: no-op (input truncated, verdict=${before} is already capped)`);
    return;
  }

  review.overall_verdict = 'approve_with_suggestions';
  review.concerns = Array.isArray(review.concerns) ? review.concerns : [];
  review.concerns.push({
    severity: 'suggestion',
    category: 'review-input-truncated',
    message:
      'Verdict ceiling applied (#320/#336): the review input was clipped at the byte cap, ' +
      'so whole files were missing from what the reviewer saw — `approve` is unavailable on ' +
      'a partial review. The model returned `approve`; this job downgraded it. The file list ' +
      'at the end of the diff shows what was not seen.',
  });

  try {
    writeFileSync(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  } catch (err) {
    fail(`cannot write ${reviewPath}: ${err.message}`);
  }
  console.log(
    'apply-verdict-ceiling: DOWNGRADED approve -> approve_with_suggestions ' +
      '(review input truncated; verdict ceiling #320/#336)',
  );
}

main();