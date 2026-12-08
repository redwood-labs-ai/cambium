#!/usr/bin/env bash
#
# Build the CI review's input from a PR diff.
#
# Single source of truth for the three decisions that shape what the reviewer
# is able to see. It lives in a script rather than inline in ci-review.yml so
# that the README's local-repro recipe can invoke the same code instead of
# restating it — a restated copy drifts, and when it drifts the local run stops
# reproducing CI, which is the only reason the recipe exists.
#
#   1. Exclusions. The lockfile alone is 94 KB of JSON the model cannot read.
#      Names still reach the reviewer via the --stat trailer, so the
#      "deps changed" rules keep firing.
#      NOTE: the exclude pathspecs need the `glob` magic to match root-level
#      files — `:(exclude)**/package-lock.json` silently matches nothing at
#      the repo root (verified on git 2.54), which is exactly the file the
#      exclusion exists to drop.
#
#   2. Context width. `git diff` defaults to -U3, which shows WHAT changed and
#      routinely not enough to judge whether it is correct — a hunk's
#      preconditions sit further up the function. Widen as far as the byte
#      cap allows and let the cap pick the width, rather than fixing a
#      constant that is either too narrow for small PRs or truncating for
#      large ones.
#
#   3. The metadata header. files_changed, diff_context_lines and
#      input_truncated are computed here from git, before any clipping, and
#      the prompts instruct both stages to trust the header over their own
#      counting. A reviewer that cannot tell its input was clipped will
#      approve the part it was shown.
#
# Usage:
#   scripts/build-review-input.sh <base-sha> [out-path]
#
# Must be run from the repo root (the workflow and the README recipe both
# do). Env:
#   MAX_BYTES  byte ceiling for the diff body (default 60000, ~15-20k tokens).
#              Lower it in step with a smaller-context model; the script picks
#              a narrower -U on its own and logs which width it settled on.
set -euo pipefail

BASE="${1:?usage: build-review-input.sh <base-sha> [out-path]}"
OUT="${2:-/tmp/pr.diff}"
MAX_BYTES="${MAX_BYTES:-60000}"

BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT

EXCLUDES=(
  ':(exclude,glob)**/package-lock.json'
  ':(exclude,glob)**/dist/**'
  ':(exclude,glob)**/*.map'
  ':(exclude,glob)**/*.min.js'
)

# Widest-that-fits. Measured on real PRs: a 620-line diff fits at -U25
# (34 KB), a 1500-line one lands at -U15 (56 KB).
CONTEXT=3
for U in 25 20 15 10 5 3; do
  git diff -U"$U" "$BASE"...HEAD -- . "${EXCLUDES[@]}" > "$BODY"
  CONTEXT="$U"
  [ "$(wc -c < "$BODY")" -le "$MAX_BYTES" ] && break
done

TRUNCATED=false
if [ "$(wc -c < "$BODY")" -gt "$MAX_BYTES" ]; then
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::warning::diff too big even at -U$CONTEXT ($(wc -c < "$BODY") bytes) — trimming to $MAX_BYTES"
  else
    echo "WARNING: diff too big even at -U$CONTEXT ($(wc -c < "$BODY") bytes) — trimming to $MAX_BYTES" >&2
  fi
  head -c "$MAX_BYTES" "$BODY" > "$BODY.trim" && mv "$BODY.trim" "$BODY"
  TRUNCATED=true
fi

# NUL-count: robust against paths containing newlines, which a `wc -l`
# count would miss or double.
FILES_CHANGED="$(git diff --name-only -z "$BASE"...HEAD | tr -cd '\0' | wc -c | tr -d ' ')"

{
  echo "## Review input metadata (authoritative — trust over your own count)"
  echo "- files_changed: $FILES_CHANGED"
  echo "- diff_context_lines: $CONTEXT"
  echo "- input_truncated: $TRUNCATED"
  if [ "$TRUNCATED" = "true" ]; then
    echo "- NOTE: the hunks below are CLIPPED at $MAX_BYTES bytes. Whole files"
    echo "  are missing from the body. You have not seen this PR."
  fi
  echo
  cat "$BODY"
  echo
  echo "## Files changed (git diff --stat; lockfile and assets shown here, bodies omitted)"
  git diff --stat "$BASE"...HEAD
} > "$OUT"

echo "Diff context width: -U$CONTEXT | files_changed: $FILES_CHANGED | truncated: $TRUNCATED"
echo "Review input: $(wc -c < "$OUT") bytes, $(wc -l < "$OUT") lines -> $OUT"
