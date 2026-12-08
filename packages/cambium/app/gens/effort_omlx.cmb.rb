# Golden fixture for `effort` on an OpenAI-compatible model (#317).
#
# effort is no longer Anthropic-only: the omlx provider forwards it as
# `reasoning_effort` on the wire (xhigh/max clamp to high). This gen pins
# the emitted-when-set shape for an `omlx:` model id, next to
# effort_anthropic.cmb.rb, so neither family can silently drop the field.

class EffortOmlx < GenModel
  model "omlx:glm-5.3-flash"
  system "inline system prompt"

  effort :high

  returns do
    field :result, String
  end

  def analyze(document)
    generate "analyze the document" do
      with context: document
    end
  end
end
