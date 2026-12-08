# Stage 2 of the Cambium CI Review pipeline (RED-381). Consumes the
# structured CambiumDiffAnalysis from Stage 1 and produces a typed
# CambiumCiReview — concerns + severity + verdict — suitable for
# posting as a PR review.

class CambiumPrReviewer < GenModel
  model :default
  system :cambium_pr_reviewer
  # EXPERIMENT (#333 follow-up): does glm-5.3-flash actually respond to
  # reasoning_effort? The compile gate accepts effort on omlx: ids (#317) and
  # the openaiCompatible factory forwards it, but nothing here has verified the
  # endpoint honors it. Watch for output-ceiling truncation: reasoning tokens
  # count against max_tokens, and a truncated review is the #273 failure class.
  #
  # WHY NOT `max` (or `xhigh`), verified at runtime rather than assumed: the
  # `omlx` provider is `openaiCompatible`, whose REASONING_EFFORT map clamps
  # both extra declared levels to the wire's ceiling — `max` and `xhigh` send
  # `reasoning_effort: "high"`, byte-identical to this. Confirmed by capturing
  # the request body: high/xhigh/max all put "high" on the wire. So declaring
  # `max` here would only prove the compiler accepts the vocabulary; it would
  # tell us nothing about the model, and a verdict change could not be read as
  # "max works". Reaching real depth past `high` needs a provider whose wire
  # vocabulary has it — tracked in the default-providers issue.
  effort :high
  temperature 0.2
  max_tokens 32000

  returns CambiumCiReview

  def review(analysis)
    generate "review this Cambium PR based on the upstream analyzer's classification" do
      with context: analysis
      returns CambiumCiReview
    end
  end
end
