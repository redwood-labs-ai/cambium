/**
 * A budget violation that fires AFTER the model already produced its final
 * output must not discard that output. Three zach-stocks container runs
 * (2026-11-04) wrote complete 11-13k-char analyses as `null` because the
 * duration budget (1001s/900s, 928s/900s) blew in the agentic traceSteps
 * walk — after "Final output received", before the validate loop ever ran.
 *
 * The budget gate exists to stop SPENDING, not to destroy finished work:
 * the run still fails (ok:false, failureKind 'budget', exit 1), but a
 * candidate that validates against the contract with NO further model calls
 * is preserved. The rescue is validation-gated: a candidate that fails the
 * contract is still discarded — preserving it would launder a broken
 * artifact into the output volume.
 */
import { describe, it, expect } from 'vitest';
import { runGen } from './runner.js';
import type { CambiumProvider } from './providers/types.js';

const FINAL_JSON = JSON.stringify({ ticker: 'AAPL', price: 331.9 });

function providerWithUsage(content: string): CambiumProvider {
  return {
    name: 'rescueprov',
    supportsDocuments: false,
    async generateText() {
      throw new Error('not configured');
    },
    async generateWithTools() {
      // One turn, no tool calls: the content IS the final output. The usage
      // figures blow the token budget when the traceSteps walk bills them —
      // exactly the position the real duration violations fired from.
      return {
        message: { content, tool_calls: undefined },
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      };
    },
  };
}

function ir(budget: any, schema: any): any {
  return {
    version: '0.2',
    entry: { class: 'RescueTest', method: 'run', source: 'rescue.cmb.rb' },
    model: { id: 'rescueprov:m1', temperature: 0.1, max_tokens: 512 },
    system: 'test system',
    mode: 'agentic' as const,
    policies: {
      tools_allowed: [],
      correctors: [],
      constraints: {},
      grounding: null,
      security: {},
      budget,
    },
    returnSchema: schema,
    context: { document: 'test document' },
    enrichments: [],
    signals: [],
    triggers: [],
    steps: [{ id: 'g1', type: 'Generate' as const, prompt: 'quote', with: { context: 'test document' }, returns: null }],
  };
}

const VALID_SCHEMA = {
  $id: 'Quote',
  type: 'object',
  required: ['ticker', 'price'],
  properties: { ticker: { type: 'string' }, price: { type: 'number' } },
  additionalProperties: false,
};

// Same contract, ticker typed number — FINAL_JSON's string ticker fails it.
const INVALID_SCHEMA = {
  $id: 'Quote',
  type: 'object',
  required: ['ticker', 'price'],
  properties: { ticker: { type: 'number' }, price: { type: 'number' } },
  additionalProperties: false,
};

describe('budget rescue — post-output violations preserve validated work', () => {
  it('preserves a contract-valid final output when the budget blows after the output was received', async () => {
    const result = await runGen({
      ir: ir({ max_tokens: 1 }, VALID_SCHEMA),
      schemas: {},
      _testProviders: new Map([['rescueprov', providerWithUsage(FINAL_JSON)]]),
    });

    // The run still fails — rescue is preservation, not a pass.
    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe('budget');
    expect(result.errorMessage).toMatch(/output preserved/);

    // ...but the finished work survives.
    expect(result.output).toEqual({ ticker: 'AAPL', price: 331.9 });

    const rescue = result.trace.steps.find((s: any) => s.type === 'ValidateRescuedAfterBudget');
    expect(rescue?.ok).toBe(true);
    expect((result.trace.final as any).output_preserved).toBe(true);
  });

  it('still discards a candidate that fails the contract — rescue is validation-gated', async () => {
    const result = await runGen({
      ir: ir({ max_tokens: 1 }, INVALID_SCHEMA),
      schemas: {},
      _testProviders: new Map([['rescueprov', providerWithUsage(FINAL_JSON)]]),
    });

    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe('budget');
    expect(result.output).toBe(null);
    expect(result.errorMessage).not.toMatch(/output preserved/);

    const rescue = result.trace.steps.find((s: any) => s.type === 'ValidateRescuedAfterBudget');
    expect(rescue?.ok).toBe(false);
    expect((result.trace.final as any).output_preserved).toBe(false);
  });
});
