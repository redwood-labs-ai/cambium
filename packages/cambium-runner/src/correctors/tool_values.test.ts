import { describe, it, expect } from 'vitest';
import { toolValues, numbersEqual, NUMERIC_EPSILON } from './tool_values.js';

// The corpus the runner builds from successful tool dispatches (DEC-004):
// a quote tool's volume and price, flat.
const corpus = [28229375, 305.93, 25.51, 13769];

describe('tool-values corrector', () => {
  it('passes when the number appears in the tool corpus', () => {
    const result = toolValues({ volume: 28229375, price: 305.93 }, { toolNumbers: corpus });
    const tv = result.meta?.toolValuesResult;
    expect(tv.allValid).toBe(true);
    expect(tv.passed).toHaveLength(2);
    expect(tv.failed).toHaveLength(0);
    expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('fails a fabricated number with the right path', () => {
    const result = toolValues({ volume: 412567890, price: 305.93 }, { toolNumbers: corpus });
    const tv = result.meta?.toolValuesResult;
    expect(tv.allValid).toBe(false);
    expect(tv.failed).toHaveLength(1);
    expect(tv.failed[0].path).toBe('volume');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].severity).toBe('error');
    expect(result.issues[0].path).toBe('volume');
    expect(result.issues[0].message).toContain('Tool-sourced value not found in tool results');
  });

  it('matches a value the tool printed with trailing zeros', () => {
    // Tool returned "305.9300"; the output carries 305.93. Same double.
    const result = toolValues({ price: 305.93 }, { toolNumbers: [305.9300] });
    expect(result.meta?.toolValuesResult.passed).toHaveLength(1);
  });

  it('matches a comma / currency-formatted string against a numeric corpus value', () => {
    const result = toolValues(
      { volume: '28,229,375', revenue: '$13,769' },
      { toolNumbers: corpus },
    );
    const tv = result.meta?.toolValuesResult;
    expect(tv.allValid).toBe(true);
    expect(tv.passed.map((p: any) => p.path).sort()).toEqual(['revenue', 'volume']);
  });

  it('skips a non-numeric string rather than failing it (DEC-002)', () => {
    const result = toolValues({ ticker: 'NVDA', company: 'NVIDIA Corporation' }, { toolNumbers: corpus });
    const tv = result.meta?.toolValuesResult;
    expect(tv.allValid).toBe(true);
    expect(tv.totalChecked).toBe(0);
    expect(tv.skipped.map((s: any) => s.reason)).toEqual(['not numeric', 'not numeric']);
  });

  it('skips a string that is not purely numeric', () => {
    const result = toolValues({ volume: '28 million shares' }, { toolNumbers: corpus });
    expect(result.meta?.toolValuesResult.skipped[0].reason).toBe('not numeric');
  });

  it('skips null/undefined/boolean values', () => {
    const result = toolValues(
      { volume: null, price: undefined, rounded: true },
      { toolNumbers: corpus },
    );
    const skipped = result.meta?.toolValuesResult.skipped ?? [];
    expect(skipped.map((s: any) => s.path).sort()).toEqual(['price', 'rounded', 'volume']);
  });

  it('skips the citations subtree', () => {
    const result = toolValues(
      { volume: 28229375, citations: [{ quote: 'x', page: 3 }] },
      { toolNumbers: corpus },
    );
    const tv = result.meta?.toolValuesResult;
    expect(tv.passed).toHaveLength(1);
    expect(tv.skipped.some((s: any) => s.path === 'citations')).toBe(true);
  });

  it('honours the fields allowlist at depth 0 and descends fully under a named key', () => {
    const result = toolValues(
      { volume: 28229375, derived_pct: 12.5, data: { nested_volume: 28229375, junk: 99 } },
      { toolNumbers: corpus, fields: ['volume', 'data'] },
    );
    const tv = result.meta?.toolValuesResult;
    // The allowlist gates at depth 0 ONLY: `derived_pct` is skipped for not
    // being named.
    expect(tv.skipped.map((s: any) => s.path)).toContain('derived_pct');
    // Everything UNDER a named key is walked in full — `data.nested_volume` is
    // reached (AUD-005).
    expect(tv.passed.map((p: any) => p.path)).toContain('data.nested_volume');
    // …which is also exactly DEC-003's false-positive class: a derived number
    // sharing a named top-level key gets dragged in and fails. Naming the
    // ancestor, not the leaf, is the contract.
    expect(tv.failed.map((f: any) => f.path)).toContain('data.junk');
  });

  it('reports an empty corpus as nothing checked, never as a failure', () => {
    const result = toolValues({ volume: 412567890 }, { toolNumbers: [] });
    const tv = result.meta?.toolValuesResult;
    expect(tv.totalChecked).toBe(0);
    expect(tv.allValid).toBe(true);
    expect(tv.skipped[0].reason).toBe('no tool results to check against');
    expect(result.issues).toHaveLength(0);
  });

  it('is verification-only — never mutates the output', () => {
    const input = { volume: 412567890 };
    const result = toolValues(input, { toolNumbers: corpus });
    expect(result.corrected).toBe(false);
    expect(result.output).toEqual(input);
    expect(result.output).not.toBe(input);
  });

  it('treats a missing corpus as empty', () => {
    const result = toolValues({ volume: 1 }, {});
    expect(result.meta?.toolValuesResult.totalChecked).toBe(0);
    expect(result.meta?.toolValuesResult.allValid).toBe(true);
  });
});

describe('numbersEqual (DEC-005)', () => {
  it('accepts float-representation slack', () => {
    expect(numbersEqual(0.1 + 0.2, 0.3)).toBe(true);
    expect(numbersEqual(305.93, 305.9300)).toBe(true);
  });

  it('rejects the fabrications this ticket exists to catch', () => {
    expect(numbersEqual(18.5, 25.51)).toBe(false);
    expect(numbersEqual(412567890, 28229375)).toBe(false);
  });

  it('rejects human-scale rounding — a rounded number is not the number', () => {
    expect(numbersEqual(25.5, 25.51)).toBe(false);
    expect(numbersEqual(306, 305.93)).toBe(false);
  });

  it('handles zero and negative zero', () => {
    expect(numbersEqual(0, -0)).toBe(true);
    expect(numbersEqual(-0, 0)).toBe(true);
  });

  it('rejects non-finite', () => {
    expect(numbersEqual(NaN, 1)).toBe(false);
    expect(numbersEqual(1, Infinity)).toBe(false);
  });

  it('exposes the tolerance as one tunable constant', () => {
    expect(NUMERIC_EPSILON).toBe(1e-9);
  });
});
// AUD-F4: a non-canonical comma group must not silently become a different number.
describe('#274 BARE_NUMBER comma groups (AUD-F4)', () => {
  it('rejects a European-decimal "1,23" instead of reading it as 123', () => {
    // corpus contains 123; a loose regex would PASS this. It must skip instead.
    const res = toolValues(
      { v: '1,23' },
      { fields: ['v'], toolNumbers: [123] } as any,
    );
    expect(res.meta?.toolValuesResult.totalChecked).toBe(0);
    expect(res.meta?.toolValuesResult.failed).toHaveLength(0);
  });

  it('still accepts canonical groups like "1,234,567"', () => {
    const res = toolValues(
      { v: '1,234,567' },
      { fields: ['v'], toolNumbers: [1234567] } as any,
    );
    expect(res.meta?.toolValuesResult.totalChecked).toBe(1);
    expect(res.meta?.toolValuesResult.allValid).toBe(true);
  });
});
