import type { CorrectorFn, CorrectorResult, CorrectorIssue } from './types.js';

/**
 * #274: Tool-values corrector. Verifies that NUMERIC leaf values in the output
 * appear among the numbers the run's own tools returned.
 *
 * This is the value-level cross-check for `mode :agentic` gens, where the source
 * of truth for most fields is what the tools returned rather than a grounding
 * document. `field_values` asks "is this value in the source document?"; this
 * asks "is this number anywhere in the tool results?".
 *
 * The haystack is deliberately NOT a document. Tool results are structured JSON
 * carrying raw values (`"305.9300"`, `28229375`), so matching is numeric
 * equality with a float-representation epsilon (DEC-005) rather than the
 * normalized substring match `field_values` uses.
 *
 * Like the citations and field_values correctors, this is verification-only —
 * it flags issues but does not auto-fix. The repair loop handles re-generation.
 */
export type ToolValuesResult = {
  passed: Array<{ path: string; value: any }>;
  failed: Array<{ path: string; value: any; reason: string }>;
  skipped: Array<{ path: string; reason: string }>;
  totalChecked: number;
  allValid: boolean;
};

/**
 * DEC-005: numeric equality with float-representation slack — ~9 significant
 * digits, enough for repr noise and trailing-zero formatting (`305.93` vs
 * `305.9300` parse to the same double), nowhere near enough to pass any
 * human-scale rounding.
 *
 * Deliberately NOT a percentage tolerance: on a stock price 0.5% is ~$1.50, so
 * a loose epsilon would silently pass a wrong price — the exact failure this
 * corrector exists to catch. A *rounded* value therefore fails and is fed to
 * repair, which is correct: the check asks "did you copy the number", and a
 * rounded number is not the number.
 *
 * Says nothing about integers past float64's exact-integer range (~9e15), where
 * two distinct integers can collide at JSON.parse before this runs. Documented
 * in `P - grounded_in` § Limitations rather than papered over here.
 */
export const NUMERIC_EPSILON = 1e-9;

export function numbersEqual(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= NUMERIC_EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * A leaf is checked iff it is a number, or a string that is *only* a number —
 * an optional currency mark, digits, thousands separators, one decimal point.
 *
 * DEC-002: everything else is SKIPPED, not weakly checked. Strings are never
 * verified in v1 because the only deterministic checks available for them are
 * either too weak (substring presence passes a wrong company that appears as a
 * peer mention in a search snippet) or too brittle (whole-scalar equality fails
 * correct values from prose-returning tools, and a false failure here buys a
 * repair that can hard-fail the run via the deletion guard).
 */
// AUD-F4: comma groups must be canonical 3-digit groups. The loose `[\d,]+`
// this replaced accepted "1,23" — a European decimal meaning 1.23 — and checked it
// as 123, which can PASS against a corpus value of 123. A false pass is worse than
// a skip, so anything non-canonical now falls through to 'not numeric'.
const BARE_NUMBER = /^\s*[$€£¥]?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*$/;

/** Parse a numeric leaf to a number, or null when it is not one. */
function numericLeaf(value: any): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!BARE_NUMBER.test(trimmed)) return null;
  // Strip the currency mark and thousands separators; keep sign and decimal.
  const stripped = trimmed.replace(/[$€£¥\s,]/g, '');
  if (stripped === '' || stripped === '+' || stripped === '-') return null;
  const n = Number(stripped);
  return Number.isFinite(n) ? n : null;
}

export const toolValues: CorrectorFn = (data, context): CorrectorResult => {
  const issues: CorrectorIssue[] = [];
  const output = structuredClone(data);
  const corpus = context.toolNumbers ?? [];

  const toolResult: ToolValuesResult = {
    passed: [],
    failed: [],
    skipped: [],
    totalChecked: 0,
    allValid: true,
  };

  walkAndCheck(output, '', corpus, issues, toolResult, context.fields);

  return {
    corrected: false,
    output,
    issues,
    meta: { toolValuesResult: toolResult },
  };
};

function walkAndCheck(
  obj: any,
  basePath: string,
  corpus: number[],
  issues: CorrectorIssue[],
  toolResult: ToolValuesResult,
  fields?: string[],
): void {
  if (obj == null) return;

  // Skip non-objects (primitives at the root)
  if (typeof obj !== 'object') {
    checkLeafValue('', obj, corpus, issues, toolResult);
    return;
  }

  // Arrays: check each element
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      walkAndCheck(obj[i], `${basePath}[${i}]`, corpus, issues, toolResult, fields);
    }
    return;
  }

  // Objects: skip citations fields (already verified by the citations corrector),
  // then recurse into all other fields
  for (const key of Object.keys(obj)) {
    // Same allowlist semantics as field_values: the gate is at depth 0 only, and
    // everything UNDER an allowed top-level key is walked in full.
    if (fields && fields.length > 0 && basePath === '' && !fields.includes(key)) {
      toolResult.skipped.push({
        path: key,
        reason: 'not in fields allowlist',
      });
      continue;
    }

    if (key === 'citations') {
      toolResult.skipped.push({
        path: basePath ? `${basePath}.${key}` : key,
        reason: 'already verified by citations corrector',
      });
      continue;
    }

    const value = obj[key];
    const path = basePath ? `${basePath}.${key}` : key;

    if (value != null && typeof value === 'object') {
      walkAndCheck(value, path, corpus, issues, toolResult, fields);
    } else {
      checkLeafValue(path, value, corpus, issues, toolResult);
    }
  }
}

function checkLeafValue(
  path: string,
  value: any,
  corpus: number[],
  issues: CorrectorIssue[],
  toolResult: ToolValuesResult,
): void {
  if (value == null) {
    toolResult.skipped.push({ path, reason: 'null/undefined' });
    return;
  }

  if (typeof value === 'boolean') {
    toolResult.skipped.push({ path, reason: 'boolean' });
    return;
  }

  const n = numericLeaf(value);
  if (n === null) {
    // DEC-002: a non-numeric leaf is skipped, never failed. The reason string is
    // what a trace reader needs to understand the coverage gap.
    toolResult.skipped.push({ path, reason: 'not numeric' });
    return;
  }

  // An empty haystack is not evidence of a fabrication. The runner skips before
  // it ever calls this (DEC-011), but the corrector must not fail every numeric
  // leaf if it is reached directly — there is nothing to compare against.
  if (corpus.length === 0) {
    toolResult.skipped.push({ path, reason: 'no tool results to check against' });
    return;
  }

  toolResult.totalChecked++;

  if (corpus.some((c) => numbersEqual(n, c))) {
    toolResult.passed.push({ path, value });
  } else {
    toolResult.failed.push({
      path,
      value,
      reason: 'value not found in tool results',
    });
    toolResult.allValid = false;

    const shown = String(value);
    const truncated = shown.length > 60 ? `${shown.slice(0, 57)}...` : shown;
    issues.push({
      path,
      message: `Tool-sourced value not found in tool results: "${truncated}"`,
      severity: 'error',
      original: value,
    });
  }
}