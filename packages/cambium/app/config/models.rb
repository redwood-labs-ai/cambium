# RED-237: workspace-configurable model aliases.
#
# Each directive maps a symbolic name to a literal provider:model id.
# Gens reference these by symbol (`model :default`, `embed: :embedding`);
# the compiler resolves them to literals before emitting IR, so the
# runner always sees concrete ids. Adding a new alias? Just add a line.
# Swapping what `:default` resolves to? Change one string — every gen
# referencing `:default` picks it up on next compile.
#
# Names must match /\A[a-z][a-z0-9_]*\z/. Values must be literal provider-
# prefixed model ids (contain `:`).
#
# `maya:` resolves through app/providers/maya.ts (RED-393) — the GLM-5.3-Flash
# endpoint the CI self-review pipeline runs against (probe + env in
# .forgejo/workflows/ci-review.yml). It serves exactly one model:
# glm-5.3-flash — so :default, :fast and the repair slot all ride it.
# omlx:bge-small-en on :embedding is deliberately left as-is: nothing in
# this workspace references it (no memory pools), so the alias is inert.

default   "maya:glm-5.3-flash"
fast      "maya:glm-5.3-flash"
embedding "omlx:bge-small-en"
# Its max_tokens is a FLOOR: the ceiling in force is max(gen, this), so match
# the biggest gen in the workspace (RED-174: "match repair's ceiling to the largest
# gen's, not the smallest").
repair    "maya:glm-5.3-flash", max_tokens: 16000, temperature: 0
