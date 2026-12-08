import { describe, it, expect } from 'vitest';
import { extractJsonObject } from './runner.js';

// The parse gate every gen's final output walks. A trailing comma before a
// closer is the most common LLM JSON defect; strict JSON.parse used to kill
// the whole run on it (Ornith-1.5-122B agentic run, 2026-11-03).
describe('extractJsonObject trailing-comma rescue', () => {
  it('rescues a trailing comma before }', () => {
    const out = extractJsonObject('{"a": 1, "b": {"c": 2,},}');
    expect(out).toEqual({ a: 1, b: { c: 2 } });
  });

  it('rescues a trailing comma before ] and before nested closers', () => {
    const out = extractJsonObject('{"xs": [1, 2, 3,], "o": {"k": "v",},}');
    expect(out).toEqual({ xs: [1, 2, 3], o: { k: 'v' } });
  });

  it('leaves a trailing comma inside a string value untouched', () => {
    // Legal JSON that a naive regex would corrupt: the `,\n  }` lives inside
    // the string. Strict parse succeeds, so the lenient path never runs —
    // and the value must come back byte-exact.
    const text = '{"note": "list ends with a comma,\\n}"}';
    const out = extractJsonObject(text);
    expect(out.note).toBe('list ends with a comma,\n}');
  });

  it('still throws a parse error for genuinely broken JSON', () => {
    expect(() => extractJsonObject('{"a": ,}')).toThrow(/not valid JSON|Expecting/);
  });

  it('rescues the real-world shape: pretty-printed object, comma before final brace', () => {
    const text = '{\n  "ticker": "MU",\n  "criteria": [\n    {"id": "c1", "verdict": "pass",},\n  ],\n}';
    expect(extractJsonObject(text)).toEqual({
      ticker: 'MU',
      criteria: [{ id: 'c1', verdict: 'pass' }],
    });
  });

  it('finds a pretty-printed top-level object (regression: `{"` start heuristic picked an INNER object)', () => {
    // The old heuristic searched `{"` before `{\n`, so this text sliced from
    // the inner `{"id"` to the last `}` — unparseable no matter what the
    // model emitted. Valid pretty-printed JSON must parse byte-clean.
    const text = '{\n  "ticker": "MU",\n  "criteria": [\n    {"id": "c1", "verdict": "pass"}\n  ]\n}';
    expect(extractJsonObject(text)).toEqual({
      ticker: 'MU',
      criteria: [{ id: 'c1', verdict: 'pass' }],
    });
  });

  it('still skips a prose preamble containing a stray brace', () => {
    const text = 'Here is the result (see note {1}):\n{"a": 1}';
    expect(extractJsonObject(text)).toEqual({ a: 1 });
  });
});
