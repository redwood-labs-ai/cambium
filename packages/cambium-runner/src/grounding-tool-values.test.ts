import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGen } from './runner.js';
import { collectToolNumbers, schemaHasNumericLeaf, MAX_TOOL_EVIDENCE_CHARS } from './runner.js';

// #274: runner integration for `grounded_in_tools` — step 5c.
//
// Unlike the field-values test, `resumeCandidate` CANNOT seed this path: it
// short-circuits the generate branches (isReplay), so the agentic branch that
// builds the corpus never runs. That is AUD-007's replay skip, and it is tested
// separately below. These cases drive a real agentic loop: an injected provider
// issues a tool call, then a final JSON answer, and the tool is a real plugin
// fixture loaded from a temp app root.

const PermissiveSchema: any = {
  $id: 'QuoteOut',
  type: 'object',
  additionalProperties: true,
};

// AUD-F1 probe: the revalidate-leak branch needs a schema that can actually
// REJECT the repair's output. PermissiveSchema accepts everything, so it can
// never reach the `else` of `if (tgRevalidate.ok)`.
const StrictSchema: any = {
  $id: 'QuoteOut',
  type: 'object',
  required: ['volume', 'price'],
  additionalProperties: false,
  properties: {
    volume: { type: 'integer' },
    price: { type: 'number' },
  },
};

let appRoot: string;

beforeAll(() => {
  appRoot = mkdtempSync(join(tmpdir(), 'cambium-tg-'));
  writeFileSync(join(appRoot, 'Genfile.toml'), '[package]\n');
  mkdirSync(join(appRoot, 'app', 'tools'), { recursive: true });

  // A custom tool returning STRUCTURED NUMERIC JSON — the case the primitive
  // exists for. Cambium's built-in tools return prose and contribute no corpus
  // (DEC-013), so the corpus here comes from an app-supplied tool.
  writeFileSync(
    join(appRoot, 'app', 'tools', 'quote.tool.json'),
    JSON.stringify({
      name: 'quote',
      description: 'Structured numeric quote fixture.',
      permissions: { pure: true },
      inputSchema: {
        type: 'object',
        required: ['symbol'],
        properties: { symbol: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        required: ['volume', 'price'],
        properties: {
          symbol: { type: 'string' },
          volume: { type: 'integer' },
          price: { type: 'number' },
        },
        additionalProperties: false,
      },
    }),
  );
  writeFileSync(
    join(appRoot, 'app', 'tools', 'quote.tool.ts'),
    `export async function execute(input: any): Promise<any> {
  if (input?.symbol === 'PROSE') return { note: 'no numbers here at all' };
  if (input?.symbol === 'BOOM') throw new Error('upstream 503');
  return { symbol: input?.symbol ?? 'AAPL', volume: 28229375, price: 305.93 };
}
`,
  );
});

afterAll(() => {
  rmSync(appRoot, { recursive: true, force: true });
});

/**
 * A provider that issues one tool call, then answers with `finalJson`.
 *
 * `repairJson` is what the semantic repair pass gets — repair dispatches through
 * the TOOLS-LESS `generateText`, not `generateWithTools` (#232), so a stub that
 * only implements `generateWithTools` fails the moment a check fires.
 */
function toolThen(finalJson: string, symbol = 'AAPL', repairJson?: string): Map<string, any> {
  let turns = 0;
  const provider = {
    async generateText(_opts: any) {
      // The GenerateTextFn contract is `{ text }` — NOT the raw provider's
      // `{ message: { content } }`. makeGenerateText adapts between them.
      return { text: repairJson ?? finalJson };
    },
    async generateWithTools(_opts: any) {
      turns += 1;
      if (turns === 1) {
        return {
          message: {
            content: '',
            tool_calls: [{
              id: 'call_1',
              type: 'function' as const,
              function: { name: 'quote', arguments: JSON.stringify({ symbol }) },
            }],
          },
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
      }
      return {
        message: { content: finalJson },
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
    },
  };
  return new Map([['omlx', provider]]);
}

function baseIR(): any {
  return {
    version: '0.2',
    entry: { class: 'QuoteGens', method: 'analyze', source: 'quote_gens.cmb.rb' },
    model: { id: 'omlx:test', temperature: 0.1, max_tokens: 100 },
    system: 'test',
    mode: 'agentic',
    policies: {
      tools_allowed: ['quote'],
      correctors: [],
      constraints: {},
      grounding: null,
      tool_grounding: { fields: ['volume', 'price'] },
      security: {},
    },
    returnSchemaId: 'QuoteOut',
    context: { document: 'AAPL quote request' },
    enrichments: [],
    signals: [],
    triggers: [],
    steps: [{ id: 'g1', type: 'Generate', prompt: 'get the quote', with: { context: 'doc' }, returns: 'QuoteOut' }],
  };
}

describe('#274 grounded_in_tools — runner step 5c', () => {
  it('PASSES a gen whose numeric output matches the tool results', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(JSON.stringify({ volume: 28229375, price: 305.93 })),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check).toBeDefined();
    expect(check.ok).toBe(true);
    expect(check.meta.failed).toBe(0);
    expect(check.meta.passed).toBe(2);
    expect(check.meta.corpus_numbers).toBeGreaterThan(0);
    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(false);
  });

  it('FAILS the check and fires a repair when a number appears nowhere in the tool results', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      // volume 412567890 was never returned by the tool (it returned 28229375)
      _testProviders: toolThen(JSON.stringify({ volume: 412567890, price: 305.93 })),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check.ok).toBe(false);
    expect(check.meta.failed).toBe(1);
    const detail = check.meta.details.find((d: any) => d.path === 'volume');
    expect(detail).toBeDefined();
    expect(detail.value).toBe(412567890);
    // The fabrication is not shipped silently — a repair fires.
    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(true);
  });

  it('FAILS THE RUN when the repair leaves a number ungrounded (#274 goal test 1)', async () => {
    const fabricated = JSON.stringify({ volume: 412567890, price: 305.93 });
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      // repair returns the same fabricated number → still ungrounded
      _testProviders: toolThen(fabricated, 'AAPL', fabricated),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check.ok).toBe(false);

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingToolValueCheckAfterRepair',
    );
    expect(after).toBeDefined();
    expect(after.ok).toBe(false);
    expect(after.meta.failed).toBeGreaterThan(0);
    // Not a deletion — this fails on the unhealed value itself. DEV-001: this is
    // where `grounded_in_tools` is deliberately STRICTER than the citation and
    // field-value grounding sites, which accept after one repair attempt.
    expect(after.meta.deleted_by_repair).toBe(false);
    expect(result.ok).toBe(false);
  });

  // AUD-F1: two terminal states of the repair attempt bypass the fail-closed
  // ruling entirely and fall through to the unconditional `finalOk = true`,
  // shipping the ORIGINAL fabricated output as a success. A repair model that
  // answers in prose, or returns the wrong shape, is a routine event.
  it('FAILS THE RUN when the repair returns unparseable output (AUD-F1a)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        'I could not determine the volume. Not JSON at all.',
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    expect(result.ok).toBe(false);
  });

  it('FAILS THE RUN when the repaired output fails schema revalidation (AUD-F1b)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      // volume as a string: schema-invalid, so tgRevalidate.ok is false
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({ volume: 'not a number', price: 305.93 }),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    expect(result.ok).toBe(false);
  });

  // AUD-F6 gap 4: a gen may declare BOTH grounding flavors independently. The
  // handoff matters because 5b's repair can mutate `parsed` before 5c reads it,
  // so both checks must run over the same bytes and neither may starve the
  // other's context.
  it('runs both grounding flavors when a gen declares them together', async () => {
    const ir = baseIR();
    ir.policies.grounding = {
      source: 'document',
      require_citations: false,
      verify: 'field_values',
    };
    // The document carries both numbers, so the field-value check passes.
    ir.context.document = 'AAPL closed at 305.93 on volume 28229375.';

    const result = await runGen({
      ir,
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(JSON.stringify({ volume: 28229375, price: 305.93 })),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const types = result.trace.steps.map((s: any) => s.type);
    expect(types).toContain('GroundingToolValueCheck');
    expect(types).toContain('GroundingFieldValueCheck');

    const fv = result.trace.steps.find((s: any) => s.type === 'GroundingFieldValueCheck');
    const tv = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(fv.ok).toBe(true);
    expect(tv.ok).toBe(true);
    // Both verified against their OWN source — neither borrowed the other's.
    expect(fv.meta.totalChecked).toBeGreaterThan(0);
    expect(tv.meta.totalChecked).toBeGreaterThan(0);
    expect(result.ok).toBe(true);
  });

  // SEC-F1: when the corrector THROWS, runCorrectorPipeline synthesises an
  // error issue and returns NO toolValuesResult — so `tgRerunResult ? allValid
  // : true` read ok:true and the unhealed check read `?? 0`, blinding BOTH
  // guards. 5b has a fallback for exactly this (`fvStillErrors`); 5c dropped it
  // when the block was copied. This is the one site declared stricter than the
  // others, so it must not be the only one that greens a check that never ran.
  it('FAILS THE RUN when the tool_values corrector throws (SEC-F1)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({ volume: 412567890, price: 305.93 }),
      ),
      // A throwing corrector under the same name — opts.correctors wins over
      // built-ins (the documented engine-mode precedence).
      correctors: {
        tool_values: () => { throw new Error('simulated corrector failure'); },
      } as any,
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    expect(result.ok).toBe(false);
  });

  // SEC-F4: the deletion guard compares COUNTS, so a repair that preserves the
  // count defeats it — swapping two grounded values between fields, or deleting
  // one grounded field and adding a different grounded one. Set membership is
  // what the corrector actually checks, so identity and placement were unguarded.
  it('FAILS when the repair swaps two grounded values between fields (SEC-F4)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      // pre-repair: volume fabricated, price grounded (1 passed).
      // repair swaps price's value onto volume and invents a second grounded
      // number elsewhere -> count stays >= before, but (path,value) is lost.
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({ volume: 305.93, price: 28229375 }),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    // `price: 305.93` was grounded and is now gone; both values now sit under
    // the wrong keys. Shipping that green is content loss, not a repair.
    expect(result.ok).toBe(false);
  });

  // PR #333 CI review: "confirm ... trace-step emission ordering ... and that
  // the reused ValidateAfterGroundingValues step (with added meta.subject) fires
  // in the right sequence relative to GroundingToolValueCheckAfterRepair."
  // Asserted rather than argued — the ordering IS the contract a trace consumer
  // reads, and a silent reorder would be invisible without this.
  it('emits the grounding trace steps in the documented order', async () => {
    const fabricated = JSON.stringify({ volume: 412567890, price: 305.93 });
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      _testProviders: toolThen(
        fabricated,
        'AAPL',
        JSON.stringify({ volume: 28229375, price: 305.93 }),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const types = result.trace.steps
      .map((s: any) => s.type)
      .filter((t: string) =>
        ['Generate', 'AgenticTurn', 'GroundingToolValueCheck', 'Repair',
         'ValidateAfterGroundingValues', 'GroundingToolValueCheckAfterRepair']
          .includes(t),
      );

    // check -> repair -> revalidate -> (corrector re-verify, none declared)
    // -> after-repair re-check. The revalidate row MUST precede the after row:
    // that is the RED-398 shape, and reordering it would let an unverified
    // repair look healed.
    expect(types.indexOf('GroundingToolValueCheck')).toBeLessThan(types.indexOf('Repair'));
    expect(types.indexOf('Repair')).toBeLessThan(types.indexOf('ValidateAfterGroundingValues'));
    expect(types.indexOf('ValidateAfterGroundingValues')).toBeLessThan(
      types.indexOf('GroundingToolValueCheckAfterRepair'),
    );
    // The revalidate row is the SHARED one, tagged so a trace reader can tell
    // which grounding flavor it belongs to.
    const rv = result.trace.steps.find(
      (s: any) => s.type === 'ValidateAfterGroundingValues',
    );
    expect(rv.meta.subject).toBe('tool_values');
    expect(result.ok).toBe(true);
  });

  // PR #333 CI review: budget pre-call gate ordering on the repair path. The
  // new site adds no tool dispatch, but it does add a model call — so its spend
  // must be counted, not silently free. `pushRepairStep` pairs the trace push
  // with budget tracking precisely so a new site cannot leak it.
  it('counts the grounding repair\'s tokens toward the run (no spend leak)', async () => {
    const fabricated = JSON.stringify({ volume: 412567890, price: 305.93 });
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      // every stub call reports 15 tokens: the agentic turn plus the repair
      _testProviders: toolThen(fabricated, 'AAPL', fabricated),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(true);
    // Generate (agentic turn) + Repair. If the repair were unaccounted, the
    // total would be a single call's worth.
    expect(result.trace.final.usage.total_tokens).toBeGreaterThanOrEqual(30);
  });

  // AUD-F6 gap 3: the test IR declares no correctors, so the #327 re-verify
  // loop (and its CorrectReverifyAfterGroundingRepair row) never ran for a
  // tool-grounded gen. "Copied from tested code" is exactly how `effort` stayed
  // inert from 0.10.0 to 0.13.0, so pin that it executes here.
  it('re-verifies declared correctors after a tool-values repair (AUD-F6 gap 3)', async () => {
    const ir = baseIR();
    ir.policies.correctors = [{ name: 'currency' }];
    const result = await runGen({
      ir,
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({ volume: 28229375, price: 305.93 }),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const rv = result.trace.steps.find(
      (s: any) => s.type === 'CorrectReverifyAfterGroundingRepair',
    );
    expect(rv).toBeDefined();
    expect(rv.meta.corrector).toBe('currency');
    expect(rv.ok).toBe(true);
  });

  // AUD-F3: compile.rb refuses this combination, but the IR is a distributable
  // artifact that a hand-built one never passed through the compiler. Without
  // the guard it would skip vacuously and report a green promise.
  it('REFUSES a non-agentic IR carrying tool_grounding instead of skipping green (AUD-F3)', async () => {
    const ir = baseIR();
    ir.mode = 'standard';
    let threw: Error | undefined;
    try {
      await runGen({
        ir,
        schemas: { QuoteOut: PermissiveSchema },
        _testProviders: toolThen(JSON.stringify({ volume: 1, price: 2 })),
        appRoot,
        parentRunId: 'run_tg',
      } as any);
    } catch (e: any) {
      threw = e;
    }
    expect(threw).toBeDefined();
    expect(String(threw?.message)).toContain('requires mode :agentic');
  });

  // AUD-F6 gap 2: the third DEC-011 skip reason. It must not masquerade as
  // "no tools were called" — an operator needs to tell a dispatch failure from
  // a run that never reached its tools.
  it('FAILS on total tool failure, naming it rather than a missing call (SEC-F2)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(JSON.stringify({ volume: 28229375, price: 305.93 }), 'BOOM'),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    // SEC-F2: every dispatch failed, so nothing could be verified — that is a
    // failure, not a skip. A gen that declared the primitive asked not to ship
    // unverified numbers, and total tool failure is when the model invents most.
    expect(check.ok).toBe(false);
    expect(result.ok).toBe(false);
    // The reason is still named precisely: the calls DID happen, and reporting
    // tool_calls: 0 here would be the lie the three-reason split exists to
    // prevent. Distinguishing "nothing dispatched" from "everything failed" is
    // what tells an operator to look at the tool, not the gen.
    expect(check.meta.skipped).toBe('no successful tool calls');
    expect(check.meta.tool_calls).toBe(1);
  });

  // AUD-F6 gap 5: the reused trace row must identify which grounding flavor it
  // belongs to, or an operator reading a trace cannot tell tool-values from
  // field-values.
  it('tags the revalidate row with meta.subject tool_values (AUD-F6 gap 5)', async () => {
    const fabricated = JSON.stringify({ volume: 412567890, price: 305.93 });
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: StrictSchema },
      _testProviders: toolThen(fabricated, 'AAPL', fabricated),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const rv = result.trace.steps.find(
      (s: any) => s.type === 'ValidateAfterGroundingValues',
    );
    expect(rv).toBeDefined();
    expect(rv.meta.subject).toBe('tool_values');
  });

  it('HARD-FAILS the run when the repair deletes a grounded value (RED-175)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      // Pre-repair: volume is fabricated (fails), price is grounded (passes).
      // The guard counts PASSED values — so dropping the FAILED one is the fix
      // working, and only dropping a GROUNDED one is deletion. Repair therefore
      // has to drop `price` to trip it: grounded 1 → 0.
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({}),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingToolValueCheckAfterRepair',
    );
    expect(after.ok).toBe(false);
    expect(after.meta.deleted_by_repair).toBe(true);
    expect(after.meta.values_before).toBe(1);
    expect(after.meta.values_after).toBe(0);
    expect(result.ok).toBe(false);
  });

  it('a repair that heals the value lets the run pass', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(
        JSON.stringify({ volume: 412567890, price: 305.93 }),
        'AAPL',
        JSON.stringify({ volume: 28229375, price: 305.93 }),
      ),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const after = result.trace.steps.find(
      (s: any) => s.type === 'GroundingToolValueCheckAfterRepair',
    );
    expect(after.ok).toBe(true);
    expect(after.meta.deleted_by_repair).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('reports groundability per dispatched tool (DEC-014, goal test 6)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(JSON.stringify({ volume: 28229375, price: 305.93 })),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check.meta.groundable_tools).toEqual(['quote']);
    expect(check.meta.non_groundable_tools).toEqual([]);
  });

  it('SKIPS with the numeric-specific reason when tools return no numbers (AUD-001, goal test 5)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      // The fixture returns prose for symbol PROSE — no numeric scalars at all.
      _testProviders: toolThen(JSON.stringify({ volume: 412567890, price: 1 }), 'PROSE'),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check.ok).toBe(true);
    // The skip must NOT be able to masquerade as "no tools were called".
    expect(check.meta.skipped).toBe('tool results contained no numeric values');
    expect(check.meta.tool_calls).not.toBe(0);
    expect(check.meta.totalChecked).toBe(0);
    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(false);
  });

  it('replay skips the check by construction (AUD-007)', async () => {
    const result = await runGen({
      ir: baseIR(),
      schemas: { QuoteOut: PermissiveSchema },
      resumeCandidate: { volume: 412567890, price: 305.93 },
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    const check = result.trace.steps.find((s: any) => s.type === 'GroundingToolValueCheck');
    expect(check.ok).toBe(true);
    expect(check.meta.skipped).toBe('no tool calls');
    expect(check.meta.tool_calls).toBe(0);
  });

  it('does not run the check at all when the primitive is undeclared', async () => {
    const ir = baseIR();
    ir.policies.tool_grounding = undefined;
    const result = await runGen({
      ir,
      schemas: { QuoteOut: PermissiveSchema },
      _testProviders: toolThen(JSON.stringify({ volume: 412567890 })),
      appRoot,
      parentRunId: 'run_tg',
    } as any);

    expect(result.trace.steps.some((s: any) => s.type === 'GroundingToolValueCheck')).toBe(false);
  });
});

describe('#274 collectToolNumbers — corpus construction (STEP-005)', () => {
  const turn = (results: any[]) => [{ type: 'AgenticTurn', meta: { results } }];

  it('collects from a successful dispatch and skips failure + duplicate entries (DEC-004)', () => {
    const out = collectToolNumbers(turn([
      { tool: 'quote', operation: 'quote', input: { symbol: 'AAPL' }, output: { volume: 28229375, price: 305.93 } },
      { tool: 'broken', input: { q: 1 } },                                  // failed: no output
      { tool: 'quote', input: { symbol: 'AAPL' }, duplicate: true },        // RED-184 echo
    ]));

    expect(out.numbers.sort((a, b) => a - b)).toEqual([305.93, 28229375]);
    expect(out.stats).toMatchObject({ observed: 3, dispatched: 2, successful: 1, failed: 1 });
  });

  it('walks nested objects and arrays', () => {
    const out = collectToolNumbers(turn([
      { tool: 't', output: { rows: [{ a: 1 }, { b: 2 }], deep: { c: { d: 3 } } } },
    ]));
    expect(out.numbers.sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it('excludes Infinity and NaN', () => {
    const out = collectToolNumbers(turn([
      { tool: 't', output: { ok: 5, bad1: Infinity, bad2: NaN, bad3: -Infinity } },
    ]));
    expect(out.numbers).toEqual([5]);
  });

  it('ignores strings — DEC-002 verifies numbers only', () => {
    const out = collectToolNumbers(turn([
      { tool: 't', output: { title: 'AAPL', snippet: 'traded 28229375 shares' } },
    ]));
    expect(out.numbers).toEqual([]);
  });

  it('labels the repair evidence with the tool and its input (DEC-007)', () => {
    const out = collectToolNumbers(turn([
      { tool: 'quote', input: { symbol: 'AAPL' }, output: { volume: 28229375 } },
    ]));
    expect(out.evidence).toContain('quote');
    expect(out.evidence).toContain('AAPL');
    expect(out.evidence).toContain('volume: 28229375');
  });

  it('tolerates a trace with no AgenticTurn rows', () => {
    const out = collectToolNumbers([{ type: 'Generate', meta: {} }]);
    expect(out.numbers).toEqual([]);
    expect(out.evidence).toBe('');
  });

  // AUD-F2: DEC-007's 60 KB evidence cap. The trap this guards is subtler than
  // the cost it bounds — the cap must NOT trim `numbers`, because a truncated
  // corpus would report genuinely-grounded values as ungrounded, and a false
  // failure here buys a repair that can hard-fail the run.
  it('caps the repair evidence at DEC-007\'s bound on a huge tool result', () => {
    const many: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) many[`leaf_${i}`] = i * 7.5;
    const out = collectToolNumbers([{
      type: 'AgenticTurn',
      meta: { results: [{ tool: 'quote', input: {}, output: many }] },
    }]);

    expect(out.evidence.length).toBeLessThanOrEqual(MAX_TOOL_EVIDENCE_CHARS + 64);
    expect(out.evidence).toContain('(truncated)');
    // The corpus is untouched — every leaf is still verifiable.
    expect(out.numbers).toHaveLength(5000);
    expect(out.numbers).toContain(4999 * 7.5);
  });

  it('does not truncate evidence that fits under the cap', () => {
    const out = collectToolNumbers([{
      type: 'AgenticTurn',
      meta: { results: [{ tool: 'quote', input: { symbol: 'AAPL' }, output: { volume: 28229375 } }] },
    }]);
    expect(out.evidence).not.toContain('(truncated)');
  });
});

describe('#274 schemaHasNumericLeaf — DEC-014 groundability', () => {
  it('finds a numeric property at any depth', () => {
    expect(schemaHasNumericLeaf({
      type: 'object',
      properties: { rows: { type: 'array', items: { type: 'object', properties: { v: { type: 'number' } } } } },
    })).toBe(true);
  });

  it('is false for a prose-only schema — web_search exactly', () => {
    expect(schemaHasNumericLeaf({
      type: 'object',
      properties: { results: { type: 'array', items: { type: 'object', properties: {
        title: { type: 'string' }, url: { type: 'string' }, snippet: { type: 'string' },
      } } } },
    })).toBe(false);
  });

  it('handles integer, unions and combinators', () => {
    expect(schemaHasNumericLeaf({ type: 'integer' })).toBe(true);
    expect(schemaHasNumericLeaf({ type: ['string', 'number'] })).toBe(true);
    expect(schemaHasNumericLeaf({ anyOf: [{ type: 'string' }, { type: 'integer' }] })).toBe(true);
    expect(schemaHasNumericLeaf({ oneOf: [{ type: 'string' }] })).toBe(false);
    expect(schemaHasNumericLeaf({ allOf: [{ type: 'object', properties: { n: { type: 'number' } } }] })).toBe(true);
  });

  it('degrades rather than throwing on junk input', () => {
    expect(schemaHasNumericLeaf(undefined)).toBe(false);
    expect(schemaHasNumericLeaf(null)).toBe(false);
    expect(schemaHasNumericLeaf('nonsense')).toBe(false);
  });
});
// SEC-F5: a pathologically deep tool result must degrade, not kill the run.
describe('#274 collectToolNumbers — deep recursion (SEC-F5)', () => {
  const deep = (n: number): any => {
    let node: any = { volume: 42 };
    for (let i = 0; i < n; i++) node = { nested: node };
    return node;
  };

  it('does not throw on a 20 000-deep result', () => {
    expect(() => collectToolNumbers([{
      type: 'AgenticTurn',
      meta: { results: [{ tool: 'quote', input: {}, output: deep(20000) }] },
    }])).not.toThrow();
  });

  it('still collects numbers found inside the depth cap', () => {
    const out = collectToolNumbers([{
      type: 'AgenticTurn',
      meta: { results: [{ tool: 'quote', input: {}, output: { volume: 42 } }] },
    }]);
    expect(out.numbers).toContain(42);
  });
});
