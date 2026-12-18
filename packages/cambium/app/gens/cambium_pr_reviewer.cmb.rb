# Stage 2 of the Cambium CI Review pipeline (RED-381). Consumes the
# structured CambiumDiffAnalysis from Stage 1 and produces a typed
# CambiumCiReview — concerns + severity + verdict — suitable for
# posting as a PR review.

class CambiumPrReviewer < GenModel
  model :default
  system :cambium_pr_reviewer
  # VERIFIED (#361): the maya endpoint (GLM-5.3-Flash via app/providers/maya.ts)
  # honors reasoning_effort — probed: `high` produces a reasoning_content
  # channel and schema-conformant JSON under native response_format. Watch
  # for output-ceiling truncation anyway: reasoning tokens count against
  # max_tokens, and a truncated review is the #273 failure class. The osmos
  # experiment (125-129K reasoning chars at every effort level) showed the
  # hint can be ignored on oversized prompts — the ceiling watch is not
  # theoretical.
  #
  # WHY NOT `max` (or `xhigh`), verified at runtime rather than assumed: the
  # `maya` provider is `openaiCompatible`, whose REASONING_EFFORT map clamps
  # both extra declared levels to the wire's ceiling — `max` and `xhigh` send
  # `reasoning_effort: "high"`, byte-identical to this. Confirmed by capturing
  # the request body: high/xhigh/max all put "high" on the wire. So declaring
  # `max` here would only prove the compiler accepts the vocabulary; it would
  # tell us nothing about the model, and a verdict change could not be read as
  # "max works". Maya's own wire vocabulary has a real `max`, but the factory
  # clamp stands in the way — widening it is tracked in the default-providers
  # issue.
  effort :high
  temperature 0.2
  max_tokens 32000

  returns CambiumCiReview

  # Three context keys, all injected by the pipeline. The values written
  # here are placeholders: `compile.rb` probes gen methods with exactly one
  # argument (`inst.public_send(m, arg)`), so `surfaces` and `diff` need
  # defaults or the compile fails on arity, and at run time the pipeline
  # runner merges the bind-resolved values keyed by the `with:` param names
  # over the compiled context. The prompt the model sees is therefore
  # `ANALYSIS: <stage 1 JSON>` + `SURFACES: <floor list>` + `DIFF: <the
  # diff>` — the diff is the evidence, the analysis is the framing.
  #
  # The one failure mode worth knowing: a context value of nil is *skipped*
  # by prompt assembly rather than erroring, so a broken binding would
  # quietly hand the reviewer no diff and degrade it back to summary-only
  # judging. The system prompt makes the reviewer check for its own DIFF
  # section and refuse to approve without one, the workflow's
  # apply-verdict-ceiling script caps the verdict vocabulary, and the
  # pipeline-source pin in tests/cambium_ci_review.test.ts guards the
  # binding itself — three layers, because prompt-level instructions are
  # the layer that has already failed once (#333).
  def review(analysis, surfaces = nil, diff = nil)
    generate "review this Cambium PR: the analyzer's classification sets the risk framing, the diff is the evidence" do
      with context: { analysis: analysis, surfaces: surfaces, diff: diff }
      returns CambiumCiReview
    end
  end
end
