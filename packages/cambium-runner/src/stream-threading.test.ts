/**
 * #345 (part 2, slice 2): runner-level streaming threading —
 * `runGen({ streamDeltas })` + `isStreamEligibleFinalStep`.
 *
 * What this file pins:
 *  - the static eligibility rule (pure predicate table — every
 *    disqualifier flips the answer);
 *  - eligible gen: the final Generate step dispatches via
 *    `makeGenerateTextStream`; the hook sees the step's text exactly once,
 *    in order (part 1's invariant, through the threaded path);
 *  - ineligible gen (default repair budget): fully batch — the hook never
 *    fires and the provider's `generateTextStream` is never called;
 *  - multi-step gen: only the FINAL step streams; earlier steps stay batch;
 *  - replay run: Generate never fires — the hook stays silent;
 *  - no hook: batch behavior is unchanged regardless of eligibility.
 *
 * Provider-level streaming contracts (SSE/NDJSON consumers, error taxonomy,
 * zero-delta rule) are pinned in providers/factories.test.ts and
 * stream-dispatch.test.ts (part 1). The serve SSE wire lands with slice 3.
 */
import { describe, it, expect } from 'vitest';
import { runGen, isStreamEligibleFinalStep } from './runner.js';
import { defineProvider } from './providers/registry.js';

const MockSchema = {
  $id: 'MockOutput',
  type: 'object',
  additionalProperties: true,
  properties: {
    summary: { type: 'string' },
    metrics: { type: 'object' },
    key_facts: { type: 'array' },
  },
  required: ['summary'],
};

const SCHEMAS = { MockOutput: MockSchema } as any;

function baseIR(overrides: {
  policies?: Record<string, any>;
  steps?: any[];
  mode?: string;
} = {}) {
  return {
    version: '0.2',
    entry: { class: 'Test', method: 'test', source: 'test.cmb.rb' },
    model: { id: 'omlx:test-model', temperature: 0.1, max_tokens: 100 },
    system: 'test system',
    mode: (overrides.mode ?? 'single') as any,
    policies: {
      tools_allowed: [],
      correctors: [],
      constraints: {},
      grounding: null,
      security: {},
      max_repair_attempts: 0, // the streaming opt-in (slice 2 rule)
      ...(overrides.policies ?? {}),
    },
    returnSchemaId: 'MockOutput',
    context: { document: 'test document' },
    enrichments: [],
    signals: [],
    triggers: [],
    steps: overrides.steps ?? [
      {
        id: 'generate_1',
        type: 'Generate' as const,
        prompt: 'say something',
        with: { context: 'test document' },
        returns: 'MockOutput',
      },
    ],
  };
}

/** Fake provider registered under the 'omlx' prefix (`_testProviders` win
 *  over built-ins — RED-421). Records which dispatch paths were taken. */
function fakeProvider(batchText: string, streamText: string, streamChunks?: string[]) {
  const calls: string[] = [];
  const provider = defineProvider({
    supportsDocuments: false,
    async generateText(_opts: any) {
      calls.push('batch');
      return { text: batchText, stopReason: 'stop' };
    },
    async generateWithTools() {
      throw new Error('not used');
    },
    async generateTextStream(_opts: any, onDelta: (d: string) => void) {
      calls.push('stream');
      for (const frag of streamChunks ?? [streamText]) onDelta(frag);
      return { text: streamText, stopReason: 'stop' };
    },
  } as any);
  return { provider, calls };
}

describe('isStreamEligibleFinalStep — static rule', () => {
  // `any` return on purpose: the mutator tests below assign/delete policy
  // keys that the literal shape doesn't declare (repair, max_repair_attempts
  // presence) — that IS the surface under test.
  const baseInput = (): any => ({
    ir: { mode: 'single', steps: [{ type: 'Generate' }], policies: { max_repair_attempts: 0 } },
    isReplay: false,
    hasStreamHook: true,
    correctorDeclCount: 0,
  });

  it('eligible when every static condition holds', () => {
    expect(isStreamEligibleFinalStep(baseInput() as any)).toBe(true);
  });

  const disqualifiers: Array<[string, (i: any) => void]> = [
    ['no stream hook', (i) => { i.hasStreamHook = false; }],
    ['replay run', (i) => { i.isReplay = true; }],
    ['agentic mode', (i) => { i.ir.mode = 'agentic'; }],
    ['decision mode', (i) => { i.ir.mode = 'decision'; }],
    ['no steps', (i) => { i.ir.steps = []; }],
    ['final step is not Generate', (i) => { i.ir.steps = [{ type: 'Generate' }, { type: 'Other' }]; }],
    ['default repair budget (2)', (i) => { delete i.ir.policies.max_repair_attempts; }],
    ['explicit repair budget > 0', (i) => { i.ir.policies.max_repair_attempts = 3; }],
    ['repair.max_attempts > 0 override', (i) => { i.ir.policies.repair = { max_attempts: 2 }; }],
    ['compound constraint declared', (i) => { i.ir.policies.constraints = { compound: { strategy: 'review' } }; }],
    ['consistency constraint declared', (i) => { i.ir.policies.constraints = { consistency: { passes: 2 } }; }],
    ['corrector declarations present', (i) => { i.correctorDeclCount = 1; }],
    ['citation enforcement declared', (i) => { i.ir.policies.grounding = { require_citations: true }; }],
    ['grounding verify :field_values without require_citations (RED-392: mutates + repair-regenerates)', (i) => { i.ir.policies.grounding = { require_citations: false, verify: 'field_values' }; }],
  ];
  for (const [name, mutate] of disqualifiers) {
    it(`disqualified: ${name}`, () => {
      const i = baseInput();
      mutate(i);
      expect(isStreamEligibleFinalStep(i as any)).toBe(false);
    });
  }

  it('repair.max_attempts: 0 wins over max_repair_attempts > 0', () => {
    const i = baseInput();
    i.ir.policies.max_repair_attempts = 3;
    i.ir.policies.repair = { max_attempts: 0 };
    expect(isStreamEligibleFinalStep(i as any)).toBe(true);
  });

  it('legacy IR without a mode field is eligible (matches the dispatch else-branch)', () => {
    const i = baseInput();
    delete i.ir.mode;
    expect(isStreamEligibleFinalStep(i as any)).toBe(true);
  });
});

describe('runGen streaming threading (#345 part 2 slice 2)', () => {
  it('eligible gen: the final step streams — hook sees the text exactly once, in order', async () => {
    const FINAL = '{"summary":"hello world"}';
    const { provider, calls } = fakeProvider('{"summary":"batch"}', FINAL, [
      '{"sum', 'mary":"hel', 'lo world"}',
    ]);
    const deltas: string[] = [];
    const result = await runGen({
      ir: baseIR() as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
      streamDeltas: (d: string) => deltas.push(d),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['stream']);
    expect(deltas.join('')).toBe(FINAL); // exactly-once, in order
  });

  it('eligible gen + non-JSON output: hook delivers attempt 1 exactly once and the run fails — budget-0 can never re-ask it away (review: #273 soundness)', async () => {
    const { provider, calls } = fakeProvider('not json', 'definitely not json', ['definitely ', 'not json']);
    const deltas: string[] = [];
    const result = await runGen({
      ir: baseIR() as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
      streamDeltas: (d: string) => deltas.push(d),
    });
    // The #273 no-JSON re-ask is gated on `attempt < repairPolicy.maxAttempts`
    // — dead at 0 — so the streamed attempt is never replaced by a different
    // final attempt; the run simply fails with the deltas already delivered.
    expect(result.ok).toBe(false);
    expect(calls).toEqual(['stream']); // no re-ask dispatch, no repair regen
    expect(deltas.join('')).toBe('definitely not json');
  });

  it('ineligible gen (default repair budget): fully batch — hook never fires', async () => {
    const ir = baseIR();
    delete (ir.policies as any).max_repair_attempts; // default 2 → disqualified
    const { provider, calls } = fakeProvider('{"summary":"batch"}', '{"summary":"stream"}');
    const deltas: string[] = [];
    const result = await runGen({
      ir: ir as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
      streamDeltas: (d: string) => deltas.push(d),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['batch']); // the streaming Fn was never touched
    expect(deltas).toEqual([]);
  });

  it('multi-step gen: only the FINAL step streams; earlier steps stay batch', async () => {
    const FIRST = '{"summary":"first"}';
    const FINAL = '{"summary":"final"}';
    const ir = baseIR({
      steps: [
        { id: 'generate_1', type: 'Generate', prompt: 'step one', with: { context: 'test document' }, returns: 'MockOutput' },
        { id: 'generate_2', type: 'Generate', prompt: 'step two', with: { context: 'test document' }, returns: 'MockOutput' },
      ],
    });
    const { provider, calls } = fakeProvider(FIRST, FINAL, ['{"summa', 'ry":"final"}']);
    const deltas: string[] = [];
    const result = await runGen({
      ir: ir as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
      streamDeltas: (d: string) => deltas.push(d),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['batch', 'stream']); // step 1 batch, step 2 streamed
    expect(deltas.join('')).toBe(FINAL); // deltas are the final step's, only
  });

  it('replay run: Generate never fires — hook stays silent', async () => {
    const { provider, calls } = fakeProvider('{"summary":"batch"}', '{"summary":"stream"}');
    const deltas: string[] = [];
    const result = await runGen({
      ir: baseIR() as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
      resumeCandidate: { summary: 'seeded' },
      streamDeltas: (d: string) => deltas.push(d),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([]); // no LLM calls at all
    expect(deltas).toEqual([]);
  });

  it('no hook + eligible IR: batch behavior unchanged', async () => {
    const { provider, calls } = fakeProvider('{"summary":"batch"}', '{"summary":"stream"}');
    const result = await runGen({
      ir: baseIR() as any,
      schemas: SCHEMAS,
      _testProviders: new Map([['omlx', provider]]),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['batch']);
  });
});
