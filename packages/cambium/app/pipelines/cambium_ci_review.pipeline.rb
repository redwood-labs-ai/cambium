# Cambium CI Review — Cambium reviewing Cambium.
#
# A real, runnable two-stage pipeline that reviews PRs against this
# very repo. Stage 1 classifies the diff into Cambium-flavored
# subsystem labels + risk categories; Stage 2 reasons from the
# structured analysis to produce a typed review with prioritized
# concerns and a verdict.
#
# Replaces the Phase H "fake reviewers" approach — this is the actual
# canonical example. The agents (CambiumDiffAnalyzer + CambiumPrReviewer)
# ship alongside; the contracts (CambiumDiffAnalysis + CambiumCiReview)
# live in src/contracts.ts.
#
# Usage:
#   cambium run packages/cambium/app/pipelines/cambium_ci_review.pipeline.rb \
#     --method review --arg <path-to-json-file> [--mock]
#
#   The pipeline is MULTI-SLOT (`diff` + `surfaces`, #233), so --arg must
#   be a JSON object supplying both: {"diff": "<unified diff text>",
#   "surfaces": ["docs", "ruby_dsl", ...]}. `scripts/ci-review-input.mjs`
#   builds this object from a diff file + a changed-file list; see
#   `.forgejo/workflows/ci-review.yml`'s "Compute PR diff + touched
#   surfaces" step. A single-slot `--arg <raw-diff-text>` invocation
#   (pre-#233) no longer works — #226 refuses a multi-slot pipeline that
#   doesn't supply every declared slot.

class CambiumCiReview < Pipeline
  input :diff, schema: PullRequestDiff

  # #233: deterministic touched-surface floor, computed by the workflow
  # from the PR's changed-file paths (`classifyTouchedSurfaces` in
  # `src/contracts.ts`) and threaded to Stage 2 alongside Stage 1's own
  # classification. Stage 1's `touched_surfaces` may ADD surfaces this
  # list can't reveal (`trace`, most obviously) but this list is never
  # subtracted from — see `app/systems/cambium_pr_reviewer.system.md`.
  input :surfaces, schema: CambiumTouchedSurfaces

  # COUPLED TO `MAX_BYTES` in `.forgejo/workflows/ci-review.yml` — neither
  # number can move without the other. The budget charges **input** tokens
  # too (`budget.addTokens(usage.total_tokens)`, and `total_tokens` is prompt +
  # completion), so the whole diff is billed here.
  #
  # Worst case at MAX_BYTES=200000, pessimistic 2.5 bytes/token:
  #
  #   stage 1 input   ~80,000 tok   (200,000 B diff)
  #   stage 1 output   32,000 tok   (max_tokens)
  #   stage 2         ~39,000 tok   (7 KB system + analysis, 32,000 output)
  #   repair headroom ~40,000 tok   (2 attempts)
  #                            ----
  #                     ~191,000 tok
  #
  # 100_000 was sized for the old 60 KB cap (~15-20k input tokens); the
  # comment here used to say "most PRs land well under the cap", which was
  # true until MAX_BYTES went to 200000 and stopped being true for a PR of
  # that size. 200_000 is sized to match the cap the pipeline is now allowed
  # to receive, and still bounds spend — it is not unlimited. Re-derive BOTH
  # numbers together.
  #
  # Do not read this as a fix for anything. PR #333's review job failed at
  # 5m40s and failed again at 5m38s AFTER this was raised to 200_000, so the
  # budget was not the cause — that failure is still unexplained, and its log
  # was never read (this Forgejo exposes no Actions log API). An earlier note
  # here claimed #333 "failed one byte over"; that was a guess, it was wrong,
  # and it is why this paragraph no longer asserts a cause.
  budget tokens: 200_000

  # Stage 1: classify the diff into structured analysis. The analyzer
  # sees the raw diff text.
  step :analyze, gen: CambiumDiffAnalyzer, method: :analyze,
    with: { diff: bind(:input).diff }

  # Stage 2: judge, with the analysis, the deterministic surface floor, AND
  # the diff itself.
  #
  # Stage 2 used to get only the analysis, on the theory that stage 1's
  # key_excerpts were enough to anchor concerns on. They are not. The schema
  # caps excerpts at 5 snippets of 5-15 lines, so on a 620-line diff the
  # reviewer judged at most ~12% of the changed lines — and it showed:
  # confident findings about code it never read (#320), and on PR #333 a
  # review that asked twice for tests already in the diff because the byte
  # cap had clipped the diff to 8 of 25 files and nothing consumed the
  # `input_truncated` header (#336). The analysis still earns its place — it
  # sets the risk framing and tells stage 2 where to look first. It just no
  # longer decides what stage 2 is allowed to see. Cost: stage 2's prompt
  # grows by the diff, so `:default` needs a 32k-plus context window — the
  # MAX_BYTES cap and `budget tokens:` above are derived together with that
  # in mind; re-derive all three as a unit.
  step :review, gen: CambiumPrReviewer, method: :review,
    with: { analysis: bind(:analyze), surfaces: bind(:input).surfaces, diff: bind(:input).diff }

  def review(diff)
    # Empty body per the 1:1 stance (RED-374). The operator chain
    # above is what runs; this method exists only to name the entry
    # point and type the input parameter.
  end
end
