export type CorrectorIssue = {
  path: string;
  message: string;
  severity: 'fixed' | 'warning' | 'error';
  original?: any;
  corrected?: any;
};

export type CorrectorResult = {
  corrected: boolean;
  output: any;
  issues: CorrectorIssue[];
  meta?: Record<string, any>;
};

/**
 * What a corrector is handed alongside the data.
 *
 * `document` is the grounding source as the MODEL saw it. `derivedDocument`
 * (#169) is the optional format-aware plain-text view of that same source —
 * visible Markdown text, decoded JSON strings. It is verifier-only by
 * design (DEC-001): it never enters `groundingTextByKey`, so no prompt and
 * no prompt-cache key moves because a gen declared a `format:`.
 */
export type CorrectorContext = {
  document?: string;
  derivedDocument?: string;
  fields?: string[];
  /**
   * The gen's compiled output JSON Schema. Additive (#214-era, 2026-11-03):
   * lets a deterministic corrector find its target paths from the contract
   * itself instead of a hand-maintained field list that drifts when the gen
   * changes. Correctors must treat it as read-only.
   */
  schema?: any;
  /**
   * #274: the numbers the run's own tools returned — the haystack for the
   * `tool_values` corrector. Built by the runner from the successful tool
   * dispatches recorded in the `AgenticTurn` trace rows. Additive and optional:
   * absent for every corrector that does not read it.
   */
  toolNumbers?: number[];
};

export type CorrectorFn = (data: any, context: CorrectorContext) => CorrectorResult;

/** Which haystack a passing citation / field value was found in (#169). */
export type MatchedVia = 'document' | 'derived';
