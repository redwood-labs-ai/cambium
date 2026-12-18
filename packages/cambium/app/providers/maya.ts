// Maya provider (RED-393 pattern, modeled on gateway.ts): the GLM-5.3-Flash
// (320B/A18B MoE) endpoint the CI review pipeline runs against. Probed
// 2026-12-17:
//   - native `response_format` json_schema accepted, schema honored exactly
//   - `reasoning_effort: "high"` honored; reasoning arrives on
//     `reasoning_content` (so the fallback knob is on)
//   - `max_tokens: 32000` accepted (the CI gens declare it)
//   - context window 128K; 4 parallel generation slots
// Wire vocabulary: low|medium|high|max all accepted (probed 2026-12-17, four
// requests, all 200; on trivial prompts `medium`/`low` tend to answer without
// thinking — that's adaptive reasoning, not a refused value, which is how an
// earlier probe note got written wrong). `xhigh` is not a Maya wire value;
// the factory's shared REASONING_EFFORT map clamps it to `high` like every
// OpenAI-compatible provider.
//
// Env (CI sets these via Forgejo secrets):
//   CAMBIUM_MAYA_BASEURL   host root WITHOUT /v1 — the factory appends
//                          `/v1/chat/completions` (e.g. http://<tailnet-ip>:8085)
//   CAMBIUM_MAYA_API_KEY   bearer token
import { openaiCompatible, validateProviderBaseUrl } from '@redwood-labs/cambium-runner';

// The factory appends /v1/chat/completions itself and only trims a
// trailing slash — normalizeOmlxBaseUrl's /v1-strip is omlx-only — so a
// secret set WITH /v1 would double the path on every dispatch. Strip it
// here, matching the workflow probe's `${CAMBIUM_MAYA_BASEURL%/v1}`.
export function resolveMayaBaseUrl(): string {
  const url = process.env.CAMBIUM_MAYA_BASEURL;
  if (!url)
    throw new Error(
      'maya: CAMBIUM_MAYA_BASEURL is not set — point it at the Maya endpoint ' +
        '(host root without /v1, e.g. http://<tailnet-ip>:8085).'
    );
  const base = url.replace(/\/+$/, '').replace(/\/v1$/, '');
  validateProviderBaseUrl('maya (CAMBIUM_MAYA_BASEURL)', base);
  return base;
}

export default openaiCompatible({
  name: 'maya',
  supportsDocuments: false,
  fetchFailureHint:
    'maya fetch failed. Check CAMBIUM_MAYA_BASEURL and CAMBIUM_MAYA_API_KEY.',
  baseUrl: () => resolveMayaBaseUrl(),
  auth: () => process.env.CAMBIUM_MAYA_API_KEY,
  // GLM thinking models put reasoning on `reasoning_content`; recover the
  // final answer from it when `content` comes back empty — the failure class
  // #361 hit on osmos (129K reasoning chars, empty content, run dead).
  reasoningContentFallback: true,
  // Probed: Maya accepts native json_schema `response_format` and returns
  // schema-conformant JSON — no `extra_body.structured_outputs` needed.
  responseFormat: () => true,
  // #353: a ~25K-token analyze prompt prefills for minutes on a shared
  // 4-slot box; SSE returns headers immediately instead of dying at
  // undici's 300s headersTimeout. Servers that answer buffered keep working.
  streaming: () => true,
});
