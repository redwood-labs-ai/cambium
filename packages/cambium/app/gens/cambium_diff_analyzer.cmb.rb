# Stage 1 of the Cambium CI Review pipeline (RED-381). Classifies a
# Cambium-repo PR diff into a structured CambiumDiffAnalysis — touched
# subsystems, Cambium-specific risk categories, magnitude, and key
# excerpts the reviewer should look at. Stage 2 (CambiumPrReviewer)
# reasons from this output to produce the typed review.

class CambiumDiffAnalyzer < GenModel
  model :default
  system :cambium_diff_analyzer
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
  temperature 0.1
  max_tokens 32000

  returns CambiumDiffAnalysis

  def analyze(diff)
    generate "classify this Cambium PR diff into subsystems, risks, magnitude, and key excerpts" do
      with context: diff
      returns CambiumDiffAnalysis
    end
  end
end
