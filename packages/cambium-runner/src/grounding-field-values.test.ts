import { describe, it, expect, afterEach } from 'vitest';
import { runGen } from './runner.js';
import { builtinCorrectors } from './correctors/index.js';

// RED-392: runner integration for `grounded_in verify: :field_values`.
// Exercises runGen's step 5b: the GroundingFieldValueCheck trace step and
// the repair feed. We use `resumeCandidate` (RED-312) to seed an exact
// candidate so the field-value check is deterministic without depending on
// mock-generate's output shape.

const PermissiveSchema: any = {
  $id: 'Extract',
  type: 'object',
  additionalProperties: true,
};

function baseIR(): any {
  return {
    version: '0.2',
    entry: { class: 'Extractor', method: 'extract', source: 'extractor.cmb.rb' },
    model: { id: 'omlx:test', temperature: 0.1, max_tokens: 100 },
    system: 'test',
    mode: 'single',
    policies: {
      tools_allowed: [],
      correctors: [],
      constraints: {},
      // verify-only grounding: step 5 (citations) is skipped, step 5b runs.
      grounding: { source: 'document', require_citations: false, verify: 'field_values' },
      security: {},
    },
    returnSchemaId: 'Extract',
    context: { document: 'The vendor is Acme and the total is 12345 dollars.' },
    enrichments: [],
    signals: [],
    triggers: [],
    steps: [{ id: 'g1', type: 'Generate', prompt: 'extract', with: { context: 'doc' }, returns: 'Extract' }],
  };
}

afterEach(() => {
  delete process.env.CAMBIUM_ALLOW_MOCK;
});

describe('grounded_in verify: :field_values — runner step 5b (RED-392)', () => {
  it('emits GroundingFieldValueCheck ok:true and fires no repair when all values are in the doc', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { Extract: PermissiveSchema },
      // every leaf value appears in the document → grounded
      resumeCandidate: { vendor: 'Acme', total: 12345 },
      parentRunId: 'run_src',
      // no mock needed: resumeCandidate skips Generate and the candidate
      // passes the field-value check, so no model call ever happens.
    });

    const types = result.trace.steps.map((s: any) => s.type);
    expect(types).toContain('GroundingFieldValueCheck');
    expect(types).not.toContain('Repair');

    const fv = result.trace.steps.find((s: any) => s.type === 'GroundingFieldValueCheck');
    expect(fv.ok).toBe(true);
    expect(fv.meta.failed).toBe(0);
    expect(result.ok).toBe(true);
  });

  it('emits GroundingFieldValueCheck ok:false and feeds a repair when a value is not in the doc', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const result = await runGen({
      ir: baseIR(),
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // "Globex" is NOT in the document → ungrounded → repair fires
      resumeCandidate: { vendor: 'Globex', total: 12345 },
      parentRunId: 'run_src',
    });

    const types = result.trace.steps.map((s: any) => s.type);
    const fv = result.trace.steps.find((s: any) => s.type === 'GroundingFieldValueCheck');
    expect(fv.ok).toBe(false);
    expect(fv.meta.failed).toBeGreaterThan(0);
    // the field-value error is fed into the repair loop
    expect(types).toContain('Repair');
    expect(types).toContain('ValidateAfterGroundingValues');
  });

  // RED-398: after a field-values repair passes schema revalidation, the
  // corrector re-runs and emits GroundingFieldValueCheckAfterRepair. These
  // tests pin that branch (AUD-001 — it shipped with no committed coverage).
  it('emits GroundingFieldValueCheckAfterRepair ok:false when the repair leaves a value ungrounded', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const result = await runGen({
      ir: baseIR(),
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // "Globex" is ungrounded → repair fires; the deterministic mock repair
      // emits a summary string that is itself not in the doc → re-verify fails.
      resumeCandidate: { vendor: 'Globex', total: 12345 },
      parentRunId: 'run_src',
    });

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingFieldValueCheckAfterRepair',
    );
    expect(after).toBeDefined();
    expect(after.ok).toBe(false);
    expect(after.meta.failed).toBeGreaterThan(0);
  });

  // GR-1 (2026-11-03, live on NTDOY): a grounding repair re-emits the whole
  // output, so fields a deterministic corrector ADDED to the pre-repair bytes
  // vanish unless every corrector re-runs on the repaired bytes. This pins
  // CorrectReverifyAfterGroundingRepair.
  it('re-runs non-field_values correctors after a grounding repair so added fields survive', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const ir = baseIR();
    // Document contains the deterministic mock repair's summary string, so the
    // repaired candidate is fully grounded and the post-repair path accepts it.
    // doc holds the mock repair's summary string AND the corrector's added
    // value, so the post-repair field_values rerun stays fully grounded.
    ir.context.document = 'Report. Mock analysis (model provider not available). Status: watch.';
    ir.policies.correctors = ['adds_status'];
    const addsStatus = (data: any) => {
      if (data && typeof data === 'object' && data.status === undefined) {
        return {
          corrected: true,
          output: { ...data, status: 'watch' },
          issues: [{ path: '.status', message: 'status was absent, derived as watch', severity: 'fixed' as const, corrected: 'watch' }],
        };
      }
      return { corrected: false, output: data, issues: [] };
    };
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // vendor ungrounded → grounding repair fires; the corrector first adds
      // status:'watch' to the pre-repair bytes.
      resumeCandidate: { vendor: 'Globex' },
      parentRunId: 'run_src',
      correctors: { ...builtinCorrectors, adds_status: addsStatus as any },
    });
    const reverify = result.trace.steps.find(
      (s: any) => s.type === 'CorrectReverifyAfterGroundingRepair',
    );
    expect(reverify).toBeDefined();
    expect(reverify.meta.corrector).toBe('adds_status');
    // the shipped output carries the corrector-added field, not just the
    // repair model's re-emitted fields.
    expect((result.output as any)?.status).toBe('watch');
    expect(result.ok).toBe(true);
  });

  it('emits GroundingFieldValueCheckAfterRepair ok:true when the repair lands a grounded value', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const ir = baseIR();
    // Document contains the deterministic mock repair's summary string, so the
    // post-repair candidate's only checked leaf is grounded → re-verify passes.
    ir.context.document = 'Report. Mock analysis (model provider not available).';
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // "Globex" is not in the doc → initial check fails → repair fires.
      resumeCandidate: { vendor: 'Globex' },
      parentRunId: 'run_src',
    });

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingFieldValueCheckAfterRepair',
    );
    expect(after).toBeDefined();
    expect(after.ok).toBe(true);
    expect(after.meta.failed).toBe(0);
  });

  // RED-175: the same guard as the citations path, on grounded values. The mock
  // repair re-emits a smaller object than the candidate it was handed, so the
  // re-verify has to call that a deletion — "nothing failed" is not the report
  // an operator wants when half the answer is gone.
  it('fails the run when the repair deletes grounded values (RED-175)', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const ir = baseIR();
    // Doc carries every grounded leaf on both sides, so nothing fails: the only
    // signal that the repair destroyed content is the before/after count.
    ir.context.document = 'The vendor is Acme and the total is 12345 dollars. Mock analysis (model provider not available).';
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // "999" is ungrounded → repair fires on a 4-leaf candidate.
      resumeCandidate: { vendor: 'Acme', total: 999, note: 'Acme', note2: '12345 dollars' },
      parentRunId: 'run_src',
    });

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingFieldValueCheckAfterRepair',
    ) as any;
    expect(after).toBeDefined();
    // Guard counts GROUNDED values: 3 of the 4 leaves passed before the
    // repair; the mock repair's single summary leaf is grounded → 1 after.
    expect(after.meta.values_before).toBe(3);
    expect(after.meta.values_after).toBe(1);
    expect(after.meta.total_before).toBe(4);
    expect(after.meta.total_after).toBe(1);
    expect(after.meta.deleted_by_repair).toBe(true);
    expect(after.meta.failed).toBe(0);      // the old vacuous-clean shape
    expect(after.ok).toBe(false);
    expect(result.ok).toBe(false);
    expect((result.trace as any).final.ok).toBe(false);
  });

  // 2026-11-04, live on AAPL (run_20261104_145308_c11286): the model fabricated
  // a guidance block; the repair deleted exactly the ungrounded fields and kept
  // every grounded one — the right fix. The old totalChecked-based guard counted
  // the deleted FABRICATIONS as lost content and killed a fully valid output.
  // Deleting failed values must never trip the deletion guard.
  it('accepts a repair that deletes ONLY ungrounded values (grounded count unchanged)', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const ir = baseIR();
    // Doc grounds the candidate's kept leaf AND the mock repair's summary leaf,
    // so the only value that disappears is the one that FAILED the check.
    ir.context.document = 'The vendor is Acme. Mock analysis (model provider not available).';
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      mock: true,
      // 'Acme' grounded (1 passed), 999 ungrounded (1 failed) → repair fires;
      // mock repair re-emits {summary: '...'} — grounded, and the failed 999
      // is gone. totalChecked drops 2 → 1; grounded count holds at 1.
      resumeCandidate: { vendor: 'Acme', total: 999 },
      parentRunId: 'run_src',
    });

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingFieldValueCheckAfterRepair',
    ) as any;
    expect(after).toBeDefined();
    expect(after.meta.values_before).toBe(1);
    expect(after.meta.values_after).toBe(1);
    expect(after.meta.total_before).toBe(2);
    expect(after.meta.total_after).toBe(1);
    expect(after.meta.deleted_by_repair).toBe(false);
    expect(after.meta.failed).toBe(0);
    expect(after.ok).toBe(true);
    expect(result.ok).toBe(true);
  });

  // #327-1: a corrector mutation in the CorrectReverifyAfterGroundingRepair
  // loop ships to the field_values rerun — it must revalidate against the
  // return schema first (same contract as the main loop's
  // ValidateAfterCorrect). The mock repair re-emits exactly
  // { summary, metrics, key_facts }, so a closed schema admitting those three
  // keys accepts the repair but rejects a corrector that bolts on `status`.
  // The corrector keys its mutation on the mock repair's summary, so it is
  // inert on the pre-repair bytes (main loop) and only mutates post-repair.
  it('fails the run when a post-grounding-repair corrector mutation breaks the schema (#327-1)', async () => {
    process.env.CAMBIUM_ALLOW_MOCK = '1';
    const ir = baseIR();
    ir.policies.correctors = ['poisons_status'];
    const ClosedSchema: any = {
      $id: 'Extract',
      type: 'object',
      additionalProperties: false,
      properties: { summary: { type: 'string' }, metrics: { type: 'object' }, key_facts: { type: 'array' } },
    };
    const poisonsStatus = (data: any) => {
      if (data?.summary === 'Mock analysis (model provider not available).') {
        return {
          corrected: true,
          output: { ...data, status: 'watch' },
          issues: [{ path: '.status', message: 'status derived as watch', severity: 'fixed' as const, corrected: 'watch' }],
        };
      }
      return { corrected: false, output: data, issues: [] };
    };
    const result = await runGen({
      ir,
      schemas: { Extract: ClosedSchema },
      mock: true,
      // summary 'not grounded anywhere' → fvCheck fails → repair fires →
      // reverify corrector sees the mock summary and mutates → schema break.
      resumeCandidate: { summary: 'ungrounded claim', metrics: {}, key_facts: [] },
      parentRunId: 'run_src',
      correctors: { ...builtinCorrectors, poisons_status: poisonsStatus as any },
    });
    const broke = result.trace.steps.find(
      (s: any) => s.type === 'ValidateAfterCorrect' && s.ok === false,
    );
    expect(broke).toBeDefined();
    expect(result.ok).toBe(false);
  });

  it('does not run step 5b when verify is absent (citations-only / no verify)', async () => {
    const ir = baseIR();
    ir.policies.grounding = { source: 'document', require_citations: false }; // no verify
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      resumeCandidate: { vendor: 'Globex' }, // would fail field-values, but check is off
      parentRunId: 'run_src',
    });
    const types = result.trace.steps.map((s: any) => s.type);
    expect(types).not.toContain('GroundingFieldValueCheck');
    expect(result.ok).toBe(true);
  });

  // zach-stocks MU run (run_20261102_212052_50aaa3): a filing-grounded gen
  // invoked with a bare ticker gets a ~3-character grounding document. The
  // gen contract says the filing blocks are then OMITTED; when the model
  // populates them anyway, checking 27 substantive values against "MU\n"
  // manufactures failures, buys two repair generations, and hard-fails the
  // run on deleted_by_repair. A document too short to ground ANY value
  // skips the value-level verification instead.
  it('skips value-level verification when the grounding document is too short to ground anything', async () => {
    const ir = baseIR();
    ir.context.document = 'MU\n'; // bare ticker, NTDOY-style degradation
    const result = await runGen({
      ir,
      schemas: { Extract: PermissiveSchema },
      // substantive values that are NOT in the 3-char doc — would fail 100%
      resumeCandidate: { vendor: 'Globex', total: 999 },
      parentRunId: 'run_src',
    });

    const fv = result.trace.steps.find((s: any) => s.type === 'GroundingFieldValueCheck');
    expect(fv).toBeDefined();
    expect(fv.ok).toBe(true);
    expect(fv.meta.skipped).toBe('no substantive grounding document');
    expect(fv.meta.doc_chars).toBe(2);
    const types = result.trace.steps.map((s: any) => s.type);
    expect(types).not.toContain('Repair');
    expect(result.ok).toBe(true);
  });
});
