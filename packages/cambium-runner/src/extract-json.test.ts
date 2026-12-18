import { describe, it, expect } from 'vitest';
import { extractJsonObject } from './runner.js';
import type { JsonExtractSink } from './step-handlers.js';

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

// #348: the extractor cut from the candidate `{` to the LAST `}` in the
// text, so a complete object followed by anything holding a brace — a
// second object, a note with a `}` — failed the parse, and the runner's
// ReaskForJson then resent the whole prompt (~100k tokens per re-ask on
// the Amazon Ergo Bedrock run; ~18% of that run's cost). The fix scans
// forward with a brace counter that skips strings and escapes, and takes
// the FIRST complete object.
describe('extractJsonObject trailing text after a complete object (#348)', () => {
  it('issue repro: an object followed by an object — the first object wins', () => {
    const sink: JsonExtractSink = {};
    const out = extractJsonObject('{"x":1}\n{"wanted":[]}', sink);
    expect(out).toEqual({ x: 1 });
    expect(sink.trailingChars).toBe('{"wanted":[]}'.length);
  });

  it('issue repro: an object followed by prose that holds a brace', () => {
    const sink: JsonExtractSink = {};
    const out = extractJsonObject('{"x":1,"y":[1,2]}\nNote: done }', sink);
    expect(out).toEqual({ x: 1, y: [1, 2] });
    expect(sink.trailingChars).toBe('Note: done }'.length);
  });

  it('issue repro: an object followed by a closing fence still parses', () => {
    const sink: JsonExtractSink = {};
    expect(extractJsonObject('{"x":1}\n```', sink)).toEqual({ x: 1 });
    expect(sink.trailingChars).toBe(3);
  });

  it('braces inside string values do not end the object', () => {
    const sink: JsonExtractSink = {};
    const out = extractJsonObject('{"note": "use { and } carefully", "n": 2} trailing }', sink);
    expect(out).toEqual({ note: 'use { and } carefully', n: 2 });
    expect(sink.trailingChars).toBe('trailing }'.length);
  });

  it('escaped quotes inside strings do not confuse the scanner', () => {
    const out = extractJsonObject('{"s": "he said \\"hi\\" } ok", "b": {"c": 1}} and more');
    expect(out).toEqual({ s: 'he said "hi" } ok', b: { c: 1 } });
  });

  it('reports nothing when the object ends the text', () => {
    const sink: JsonExtractSink = {};
    expect(extractJsonObject('{"x":1}', sink)).toEqual({ x: 1 });
    expect(sink.trailingChars).toBeUndefined();
  });

  it('reports nothing when only whitespace follows the object', () => {
    const sink: JsonExtractSink = {};
    expect(extractJsonObject('{"x":1}   \n  ', sink)).toEqual({ x: 1 });
    expect(sink.trailingChars).toBeUndefined();
  });

  it('trailing-comma rescue composes with trailing text', () => {
    const sink: JsonExtractSink = {};
    expect(extractJsonObject('{"a": 1,} done }', sink)).toEqual({ a: 1 });
    expect(sink.trailingChars).toBe('done }'.length);
  });

  it('pretty-printed object with trailing text parses (0.15.0 fixes compose)', () => {
    const text = '{\n  "ticker": "MU",\n  "verdict": "pass"\n}\n\nThat is my analysis.';
    expect(extractJsonObject(text)).toEqual({ ticker: 'MU', verdict: 'pass' });
  });

  it('a complete object followed by truncated brace-free text is rescued (RED-174 shape) — and now reported', () => {
    // The legacy cut-to-last-`}` rescue: the fragment's last `}` closes the
    // top-level object, the truncated continuation holds no brace. The
    // balanced path returns the same object — and now SINK-REPORTS the
    // dropped tail, which is exactly the silent "prefix object validates"
    // case RED-174's ceiling gate exists for.
    const sink: JsonExtractSink = {};
    const tail = 'and then the response was cut off mid-sentence: ';
    const out = extractJsonObject('{"a": 1}' + tail, sink);
    expect(out).toEqual({ a: 1 });
    expect(sink.trailingChars).toBe(tail.trim().length);
  });

  it('a truly unclosed object still throws — nothing to rescue', () => {
    // The single `}` closes the NESTED object; the top-level one never
    // closed, so neither the balanced scan nor the legacy cut yields a
    // parseable slice (same as 0.15.0 — the re-ask path owns this).
    expect(() => extractJsonObject('{"a": {"b": 1}, {"c": 2')).toThrow();
  });

  it('prose preamble with a stray brace still skips to the real object', () => {
    const sink: JsonExtractSink = {};
    const out = extractJsonObject('Here is the result (see note {1}):\n{"a": 1} end', sink);
    expect(out).toEqual({ a: 1 });
    expect(sink.trailingChars).toBe('end'.length);
  });

  it('genuinely broken JSON still throws', () => {
    expect(() => extractJsonObject('{"a": ,} junk {')).toThrow();
  });
});
