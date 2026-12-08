import { describe, it, expect } from 'vitest';
import { runGen } from './runner.js';
import { mechanicalTypoRenames, mechanicalTypeCoercions, isRepairFragment, mergeFragment } from './mechanical-repair.js';

// The live failure shape (AAPL run_20261104_150117_f20c11): the model wrote
// `technicalals` for required `technicals`; AJV reported both halves.
const extraErr = (path: string, key: string) => ({
  keyword: 'additionalProperties', instancePath: path, params: { additionalProperty: key },
});
const missingErr = (path: string, key: string) => ({
  keyword: 'required', instancePath: path, params: { missingProperty: key },
});

describe('mechanicalTypoRenames', () => {
  it("renames a near-miss key onto the required property it's missing (technicalals → technicals)", () => {
    const parsed = { ticker: 'AAPL', technicalals: { rsi: 55 } };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [missingErr('', 'technicals'), extraErr('', 'technicalals')],
    );
    expect(renames).toEqual([{ path: '', from: 'technicalals', to: 'technicals', distance: 2 }]);
    expect(output.technicals).toEqual({ rsi: 55 });
    expect('technicalals' in output).toBe(false);
    expect(output.ticker).toBe('AAPL');
    // input not mutated
    expect('technicalals' in parsed).toBe(true);
  });

  it('renames at nested instancePaths', () => {
    const parsed = { news_sentment: { overall: 'bullish' } };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [missingErr('', 'news_sentiment'), extraErr('', 'news_sentment')],
    );
    expect(renames).toHaveLength(1);
    expect(output.news_sentiment).toEqual({ overall: 'bullish' });
  });

  it('leaves far-miss extra keys alone — that is a semantic repair, not a typo', () => {
    const parsed = { guidance_outlook: 'strong' };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [missingErr('', 'technicals'), extraErr('', 'guidance_outlook')],
    );
    expect(renames).toHaveLength(0);
    expect(output).toBe(parsed);
  });

  it('does nothing when the missing property has no extra near-miss partner', () => {
    const parsed = { ticker: 'AAPL' };
    const { output, renames } = mechanicalTypoRenames(parsed, [missingErr('', 'technicals')]);
    expect(renames).toHaveLength(0);
    expect(output).toBe(parsed);
  });

  it('does not rename when the declared property is already present', () => {
    const parsed = { technicals: { rsi: 1 }, technicalals: { rsi: 2 } };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [extraErr('', 'technicalals')],
    );
    expect(renames).toHaveLength(0);
    expect(output.technicals).toEqual({ rsi: 1 });
  });

  it('skips short keys where edit distance is too blunt an instrument', () => {
    const parsed = { ab: 1 };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [missingErr('', 'abc'), extraErr('', 'ab')],
    );
    expect(renames).toHaveLength(0);
  });

  it('pairs greedily by nearest distance when several extras could match', () => {
    const parsed = { technicalals: 1, valuation_matrics: 2 };
    const { output, renames } = mechanicalTypoRenames(
      parsed,
      [
        missingErr('', 'technicals'), extraErr('', 'technicalals'),
        missingErr('', 'valuation_metrics'), extraErr('', 'valuation_matrics'),
      ],
    );
    expect(renames.map(r => `${r.from}→${r.to}`)).toEqual([
      'technicalals→technicals',
      'valuation_matrics→valuation_metrics',
    ]);
    expect(output.technicals).toBe(1);
    expect(output.valuation_metrics).toBe(2);
  });
});

describe('runner: mechanical repair before LLM repair', () => {
  const SCHEMA = {
    $id: 'Mech',
    type: 'object',
    required: ['technicals'],
    additionalProperties: false,
    properties: { technicals: { type: 'object', required: ['rsi'], additionalProperties: false, properties: { rsi: { type: 'number' } } } },
  };

  it('renames the typo key, re-validates clean, and never calls the repair model', async () => {
    const provider: any = {
      name: 'mechprov',
      supportsDocuments: false,
      async generateText() { throw new Error('repair model must not be called'); },
      async generateWithTools() { throw new Error('generate must not be called'); },
    };
    const ir: any = {
      version: '0.2',
      entry: { class: 'MechTest', method: 'run', source: 'mech.cmb.rb' },
      model: { id: 'mechprov:m1', temperature: 0.1, max_tokens: 512 },
      system: 'test system',
      mode: 'single' as const,
      policies: { tools_allowed: [], correctors: [], constraints: {}, grounding: null, security: {}, budget: {} },
      returnSchema: SCHEMA,
      context: { document: 'test document' },
      enrichments: [],
      signals: [],
      steps: [{ id: 'g1', type: 'Generate' as const, prompt: 'quote', with: { context: 'test document' }, returns: null }],
    };
    const result = await runGen({
      ir,
      schemas: {},
      _testProviders: new Map([['mechprov', provider]]),
      resumeCandidate: { technicalals: { rsi: 55 } },
    } as any);

    expect(result.ok).toBe(true);
    const mech = result.trace.steps.find((s: any) => s.type === 'MechanicalRepair');
    expect(mech?.meta.renames).toEqual([{ path: '', from: 'technicalals', to: 'technicals', distance: 2 }]);
    expect(result.trace.steps.some((s: any) => s.type === 'ValidateAfterMechanicalRepair' && s.ok)).toBe(true);
    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(false);
    expect(result.output).toEqual({ technicals: { rsi: 55 } });
  });
});

describe('mechanicalTypeCoercions', () => {
  it('coerces stringified numbers/booleans under type errors', () => {
    const doc = { price: '37.83', shares: '1200', flag: 'true', name: 'MP' };
    const errors = [
      { keyword: 'type', instancePath: '/price', params: { type: 'number' } },
      { keyword: 'type', instancePath: '/shares', params: { type: 'integer' } },
      { keyword: 'type', instancePath: '/flag', params: { type: 'boolean' } },
    ];
    const r = mechanicalTypeCoercions(doc, errors);
    expect(r.output).toEqual({ price: 37.83, shares: 1200, flag: true, name: 'MP' });
    expect(r.coercions.map(c => c.path)).toEqual(['/price', '/shares', '/flag']);
    expect(doc.price).toBe('37.83'); // input not mutated
  });
  it('leaves junk strings, non-integers under integer, and root paths alone', () => {
    const doc = { a: '37,830', b: '', c: 'N/A', d: '2.5', e: 'maybe' };
    const errors = [
      { keyword: 'type', instancePath: '/a', params: { type: 'number' } },
      { keyword: 'type', instancePath: '/b', params: { type: 'number' } },
      { keyword: 'type', instancePath: '/c', params: { type: 'number' } },
      { keyword: 'type', instancePath: '/d', params: { type: 'integer' } },
      { keyword: 'type', instancePath: '/e', params: { type: 'boolean' } },
      { keyword: 'type', instancePath: '', params: { type: 'object' } },
    ];
    const r = mechanicalTypeCoercions(doc, errors);
    expect(r.coercions).toEqual([]);
    expect(r.output).toBe(doc);
  });
  it('coerces nested paths', () => {
    const doc = { technicals: { rsi: '55' } };
    const r = mechanicalTypeCoercions(doc, [{ keyword: 'type', instancePath: '/technicals/rsi', params: { type: 'number' } }]);
    expect(r.output.technicals.rsi).toBe(55);
  });
});

describe('isRepairFragment + mergeFragment', () => {
  const schema = { required: ['ticker', 'direction'] };
  it('detects a fragment that drops required keys the candidate had', () => {
    expect(isRepairFragment({ ticker: 'MP', direction: 'positive' }, { direction: 'up' }, schema)).toBe(true);
  });
  it('does not fire on a whole document or non-objects', () => {
    expect(isRepairFragment({ ticker: 'MP', direction: 'x' }, { ticker: 'MP', direction: 'up' }, schema)).toBe(false);
    expect(isRepairFragment({ ticker: 'MP' }, null, schema)).toBe(false);
    expect(isRepairFragment({ ticker: 'MP' }, ['x'], schema)).toBe(false);
  });
  it('overlays the fragment: objects merge, arrays and scalars replace, base untouched', () => {
    const base = { ticker: 'MP', one_off_items: [{ direction: 'positive' }], nested: { a: 1, b: 2 } };
    const frag = { one_off_items: [{ direction: 'up' }], nested: { b: 3 } };
    const merged = mergeFragment(base, frag);
    expect(merged).toEqual({ ticker: 'MP', one_off_items: [{ direction: 'up' }], nested: { a: 1, b: 3 } });
    expect(base.nested.b).toBe(2);
  });
});

describe('runner: repair-fragment merge and mechanical coercion', () => {
  const SCHEMA = {
    $id: 'Frag',
    type: 'object',
    required: ['ticker', 'direction'],
    additionalProperties: false,
    properties: {
      ticker: { type: 'string' },
      direction: { type: 'string', enum: ['up', 'down'] },
      price: { type: 'number' },
    },
  };
  const irBase = (providerName: string) => ({
    version: '0.2',
    entry: { class: 'FragTest', method: 'run', source: 'frag.cmb.rb' },
    model: { id: `${providerName}:m1`, temperature: 0.1, max_tokens: 512 },
    system: 'test system',
    mode: 'single' as const,
    policies: { tools_allowed: [], correctors: [], constraints: {}, grounding: null, security: {}, budget: {} },
    returnSchema: SCHEMA,
    context: { document: 'test document' },
    enrichments: [],
    signals: [],
    steps: [{ id: 'g1', type: 'Generate' as const, prompt: 'quote', with: { context: 'test document' }, returns: null }],
  });

  it('merges a repair fragment onto the pre-repair candidate instead of swapping', async () => {
    const provider: any = {
      name: 'fragprov',
      supportsDocuments: false,
      async generateText() { return { text: '{"direction":"up"}', meta: {} }; },
      async generateWithTools() { throw new Error('generate must not be called'); },
    };
    const result = await runGen({
      ir: irBase('fragprov') as any,
      schemas: {},
      _testProviders: new Map([['fragprov', provider]]),
      resumeCandidate: { ticker: 'MP', direction: 'positive' },
    } as any);
    expect(result.ok).toBe(true);
    expect(result.trace.steps.some((s: any) => s.type === 'RepairFragmentMerge')).toBe(true);
    expect(result.output).toEqual({ ticker: 'MP', direction: 'up' });
  });

  it('coerces stringified numbers mechanically without an LLM repair call', async () => {
    const provider: any = {
      name: 'coerceprov',
      supportsDocuments: false,
      async generateText() { throw new Error('repair model must not be called'); },
      async generateWithTools() { throw new Error('generate must not be called'); },
    };
    const result = await runGen({
      ir: irBase('coerceprov') as any,
      schemas: {},
      _testProviders: new Map([['coerceprov', provider]]),
      resumeCandidate: { ticker: 'MP', direction: 'up', price: '37.83' },
    } as any);
    expect(result.ok).toBe(true);
    const mech = result.trace.steps.find((s: any) => s.type === 'MechanicalRepair');
    expect(mech?.meta.coercions).toEqual([{ path: '/price', from: '37.83', to: 37.83, type: 'number' }]);
    expect(result.trace.steps.some((s: any) => s.type === 'Repair')).toBe(false);
    expect(result.output).toEqual({ ticker: 'MP', direction: 'up', price: 37.83 });
  });
});
