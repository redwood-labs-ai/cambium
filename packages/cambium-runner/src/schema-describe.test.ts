import { describe, it, expect } from 'vitest'
import Ajv from 'ajv'
import { describeSchema, schemaPromptBlock, collectAdditionalProperties, additionalPropertiesState } from './schema-describe.js'
import { Type } from '@sinclair/typebox'

describe('describeSchema', () => {
  it('describes a flat object', () => {
    const schema = Type.Object({
      name: Type.String(),
      age: Type.Number(),
    }, { required: ['name'] })

    const desc = describeSchema(schema)
    expect(desc).toContain('name (string, required)')
    expect(desc).toContain('age (number, required)')
  })

  it('describes nested objects', () => {
    const schema = Type.Object({
      metrics: Type.Object({
        count: Type.Number(),
      }),
    })

    const desc = describeSchema(schema)
    expect(desc).toContain('metrics (object, required)')
    expect(desc).toContain('count (number, required)')
  })

  it('describes arrays with item types', () => {
    const schema = Type.Object({
      values: Type.Array(Type.Number()),
    })

    const desc = describeSchema(schema)
    expect(desc).toContain('values (array, required)')
    expect(desc).toContain('each item is a number')
  })

  it('describes arrays of objects with nested structure', () => {
    const schema = Type.Object({
      items: Type.Array(Type.Object({
        label: Type.String(),
      })),
    })

    const desc = describeSchema(schema)
    expect(desc).toContain('items (array, required)')
    expect(desc).toContain('each item:')
    expect(desc).toContain('label (string, required)')
  })

  it('marks optional fields', () => {
    const schema = Type.Object({
      required_field: Type.String(),
      optional_field: Type.Optional(Type.Number()),
    })

    const desc = describeSchema(schema)
    expect(desc).toContain('required_field (string, required)')
    expect(desc).toContain('optional_field')
    expect(desc).toContain('optional')
  })

  it('handles the AnalysisReport schema', async () => {
    const { AnalysisReport } = await import('../../cambium/src/contracts.ts')
    const desc = describeSchema(AnalysisReport)

    expect(desc).toContain('summary (string, required)')
    expect(desc).toContain('metrics (object, required)')
    expect(desc).toContain('latency_ms_samples (array, required)')
    expect(desc).toContain('key_facts (array, required)')
    expect(desc).toContain('fact (string, required)')
  })
})

describe('schemaPromptBlock', () => {
  it('wraps description with header', () => {
    const schema = Type.Object({ name: Type.String() }, { additionalProperties: false })
    const block = schemaPromptBlock(schema)

    expect(block).toContain('SCHEMA (output must match this structure exactly)')
    expect(block).toContain('name (string, required)')
  })

  it('says "No extra keys" when root is strict and all nested levels are strict', () => {
    const schema = Type.Object(
      {
        metrics: Type.Object({ count: Type.Number() }, { additionalProperties: false }),
      },
      { additionalProperties: false },
    )
    const block = schemaPromptBlock(schema)
    expect(block).toContain('No extra keys')
    expect(block).toContain('additionalProperties is false at every level')
  })

  // RED-211: schema authors can opt into open shape when the model should be
  // free to add unexpected useful fields. The prompt must tell the model the
  // truth — the previous footer hard-coded "extras forbidden" regardless.
  it('says extras allowed when root is open', () => {
    const schema = Type.Object({ name: Type.String() }, { additionalProperties: true })
    const block = schemaPromptBlock(schema)
    expect(block).toContain('Extra keys are allowed')
    expect(block).not.toContain('No extra keys')
  })

  it('enumerates open paths when only part of the schema is open', () => {
    const schema = Type.Object(
      {
        metadata: Type.Object({ tag: Type.String() }, { additionalProperties: true }),
        strict_part: Type.Object({ id: Type.String() }, { additionalProperties: false }),
      },
      { additionalProperties: false },
    )
    const block = schemaPromptBlock(schema)
    expect(block).toContain('Extra keys allowed at: /metadata')
    expect(block).toContain('All other object levels are strict')
  })

  it('treats unset additionalProperties as open (JSON Schema default)', () => {
    // A naked Type.Object with no options emits no additionalProperties key;
    // JSON Schema defaults to allowing extras, and the prompt should say so.
    const schema = Type.Object({ name: Type.String() })
    const block = schemaPromptBlock(schema)
    expect(block).not.toContain('No extra keys')
  })

  // AUD-230-003: a properties-less open map (Type.Record-style) BURIED
  // inside an otherwise-closed schema is invisible to the walker at any
  // depth, not just the root (AUD-230-001) — the SCHEMA block itself must
  // say "mixed", not "closed", or it lies about the nested field's contract.
  it('AUD-230-003: enumerates a nested properties-less open node instead of claiming "No extra keys"', () => {
    const schema = Type.Object(
      {
        foo: Type.String(),
        meta: Type.Record(Type.String(), Type.Unknown()),
      },
      { additionalProperties: false },
    )
    const block = schemaPromptBlock(schema)
    expect(block).not.toContain('No extra keys')
    expect(block).toContain('Extra keys allowed at: /meta')
  })
})

// RED-211: end-to-end check that AJV honours the opt-in, so an author
// setting additionalProperties: true actually lets extras through at
// validation time. This is the behaviour the ticket asks to "respect."
describe('open-schema validation (RED-211)', () => {
  it('accepts extra keys when schema opts in', () => {
    const schema = Type.Object(
      { name: Type.String() },
      { additionalProperties: true, $id: 'OpenRoot' },
    )
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validate = ajv.compile(schema)
    expect(validate({ name: 'Ada', discovered_field: 42 })).toBe(true)
  })

  it('rejects extra keys when schema is strict', () => {
    const schema = Type.Object(
      { name: Type.String() },
      { additionalProperties: false, $id: 'StrictRoot' },
    )
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validate = ajv.compile(schema)
    expect(validate({ name: 'Ada', discovered_field: 42 })).toBe(false)
  })
})

describe('collectAdditionalProperties', () => {
  it('records the state at every object level, including array items', () => {
    const schema = Type.Object(
      {
        items: Type.Array(
          Type.Object({ tag: Type.String() }, { additionalProperties: true }),
        ),
      },
      { additionalProperties: false },
    )
    const collected = collectAdditionalProperties(schema)
    const root = collected.find(c => c.path === '/')
    const itemLevel = collected.find(c => c.path === '/items[]')
    expect(root?.value).toBe(false)
    expect(itemLevel?.value).toBe(true)
  })

  // AUD-230-003: a properties-less object node (Type.Record-style
  // patternProperties dict, or a hand-written open map) was invisible to
  // this walker at every depth, not just the root (AUD-230-001) — it
  // declares no `properties` key, so the old code never pushed an entry
  // for it and it contributed nothing to the tree, closed or open.
  it('AUD-230-003: reports a nested properties-less open map at its path', () => {
    const schema = Type.Object(
      {
        foo: Type.String(),
        meta: Type.Record(Type.String(), Type.Unknown()),
      },
      { additionalProperties: false },
    )
    const collected = collectAdditionalProperties(schema)
    const root = collected.find(c => c.path === '/')
    const meta = collected.find(c => c.path === '/meta')
    expect(root?.value).toBe(false)
    expect(meta).toBeDefined()
    expect(meta?.value).not.toBe(false)
  })
})

// #347: the schema prompt must print the allowed values of enum/const
// fields. Until now a field with an enum printed as its type only, and the
// model met the vocabulary for the first time in an AJV error inside a
// repair prompt — Amazon Ergo (Bedrock): 11 enum fields, all 8 attempts in
// one run failing validation on enum values, 71 errors across two fields
// inside array items.
describe('schema prompt enum/const values (#347)', () => {
  it('top-level enum prints the allowed values (issue repro shape)', () => {
    const schema = {
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string', enum: ['feature_key', 'event_type', 'decision', 'label'] } },
    };
    expect(describeSchema(schema)).toContain(
      'kind (string, required, one of: feature_key, event_type, decision, label)',
    );
  });

  it('enum inside array items of objects — the shape that failed the run', () => {
    const schema = {
      type: 'object',
      required: ['signals'],
      properties: {
        signals: {
          type: 'array',
          items: {
            type: 'object',
            required: ['kind'],
            properties: { kind: { type: 'string', enum: ['a', 'b'] } },
          },
        },
      },
    };
    const desc = describeSchema(schema);
    expect(desc).toContain('signals (array, required): each item is an object (see below)');
    expect(desc).toContain('kind (string, required, one of: a, b)');
  });

  it('enum inside a nested object', () => {
    const schema = {
      type: 'object',
      properties: {
        meta: {
          type: 'object',
          required: ['stage'],
          properties: { stage: { type: 'string', enum: ['draft', 'final'] } },
        },
      },
    };
    expect(describeSchema(schema)).toContain('stage (string, required, one of: draft, final)');
  });

  it('nullable enum via anyOf with null prints the values', () => {
    const schema = {
      type: 'object',
      required: ['note'],
      properties: {
        note: { anyOf: [{ type: 'string', enum: ['ok', 'warn'] }, { type: 'null' }] },
      },
    };
    expect(describeSchema(schema)).toContain('one of: ok, warn');
  });

  it('const prints as the single allowed value', () => {
    const schema = {
      type: 'object',
      required: ['ticker'],
      properties: { ticker: { type: 'string', const: 'MU' } },
    };
    expect(describeSchema(schema)).toContain('ticker (string, required, one of: MU)');
  });

  it('TypeBox Literal union (anyOf of consts) merges into one list', () => {
    const schema = Type.Object(
      { v: Type.Union([Type.Literal('a'), Type.Literal('b')]) },
      { required: ['v'] },
    );
    const desc = describeSchema(schema);
    expect(desc).toContain('one of: a, b');
  });

  it('enum on scalar array items prints on the item line', () => {
    const schema = {
      type: 'object',
      required: ['tags'],
      properties: { tags: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } } },
    };
    expect(describeSchema(schema)).toContain('tags (array, required): each item is a string, one of: x, y');
  });

  it('long enum lists are cut with a count', () => {
    const values = Array.from({ length: 25 }, (_, i) => `v${i}`);
    const schema = {
      type: 'object',
      properties: { k: { type: 'string', enum: values } },
    };
    const desc = describeSchema(schema);
    expect(desc).toContain('v19, and 5 more');
    expect(desc).not.toContain('v20,');
  });

  it('values holding spaces or commas are JSON-quoted', () => {
    const schema = {
      type: 'object',
      properties: { k: { type: 'string', enum: ['plain', 'two words', 'a,b'] } },
    };
    expect(describeSchema(schema)).toContain('one of: plain, "two words", "a,b"');
  });

  it('enum-free schemas render byte-identically to pre-#347', () => {
    const desc = describeSchema(Type.Object({ name: Type.String(), xs: Type.Array(Type.Boolean()) }))
    expect(desc).toBe('- name (string, required)\n- xs (array, required): each item is boolean')
  });
});

describe('additionalPropertiesState (AUD-230-003: nested properties-less open nodes)', () => {
  it('single nested Record inside an otherwise-closed schema classifies "mixed"', () => {
    const schema = Type.Object(
      {
        foo: Type.String(),
        meta: Type.Record(Type.String(), Type.Unknown()),
      },
      { additionalProperties: false },
    )
    expect(additionalPropertiesState(schema)).toEqual({ state: 'mixed', openPaths: ['/meta'] })
  })

  it('deep nesting: a Record buried several object levels down still classifies "mixed" at the right path', () => {
    const schema = Type.Object(
      {
        level1: Type.Object(
          {
            level2: Type.Object(
              {
                dict: Type.Record(Type.String(), Type.Unknown()),
              },
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    )
    expect(additionalPropertiesState(schema)).toEqual({
      state: 'mixed',
      openPaths: ['/level1/level2/dict'],
    })
  })

  it('array-of-objects containing a Record classifies "mixed" with an "[]" path segment', () => {
    const schema = Type.Object(
      {
        items: Type.Array(
          Type.Object(
            {
              tags: Type.Record(Type.String(), Type.Unknown()),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    )
    expect(additionalPropertiesState(schema)).toEqual({
      state: 'mixed',
      openPaths: ['/items[]/tags'],
    })
  })

  // Regression: ToolScaffoldResult (packages/cambium/src/contracts.ts,
  // RED-216, `returns`'d by the real tool_scaffold.cmb.rb gen) is the
  // in-tree schema AUD-230-003 was filed against. Its input_schema.properties
  // / output_schema.properties fields are Type.Record dictionaries nested
  // inside an otherwise fully-closed contract; the classifier must call it
  // 'mixed' and name both open paths, not 'closed'.
  it('AUD-230-003 regression: ToolScaffoldResult classifies "mixed" with both nested Record paths', async () => {
    const { ToolScaffoldResult } = await import('../../cambium/src/contracts.ts')
    expect(additionalPropertiesState(ToolScaffoldResult)).toEqual({
      state: 'mixed',
      openPaths: ['/input_schema/properties', '/output_schema/properties'],
    })
  })
})
