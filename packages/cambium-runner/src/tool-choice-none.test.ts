/**
 * A turn that may not call a tool keeps its tools listed, with
 * `toolChoice: 'none'`, so its request opens with the same tools block as a
 * turn that may call one and reads the same prompt cache.
 *
 * Anthropic builds the cache `tools` → `system` → `messages`. A forced-final
 * turn used to send `tools: []`: its very first block differed, so it missed
 * every level of the cache and wrote the whole prompt again. And a fan-out
 * branch that never calls a tool could not share a cache entry with a gen
 * that does (a critic step with read tools) at all.
 *
 * A tool_choice change does not invalidate the cache on Claude Opus 5.5.
 * Measured 2026-12-01 against the live API: a `none` request wrote 23,386
 * cached tokens, and an `auto` request with the same tools, system and
 * messages read all 23,386.
 *
 * Every assertion builds the real Anthropic request body through
 * `buildAnthropicMessagesRequest`, as `anthropicCompatible` does. No network.
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleAgenticGenerate, NO_TOOL_CALLS_NOTE } from './step-handlers.js';
import { buildAnthropicMessagesRequest } from './providers/anthropic.js';
import { makeGenerateWithTools } from './runner.js';
import { ProviderRegistry } from './providers/registry.js';
import { ToolRegistry } from './tools/registry.js';
import { parseBudget } from './budget.js';
import { prewarmFanOut } from './pipeline.js';

const BUILTINS = join(process.cwd(), 'packages/cambium-runner/src/builtin-tools');
const registry = new ToolRegistry();
await registry.loadFromDir(BUILTINS);
const TOOLS = registry.toOpenAIFormat(['read_file']);

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer'],
  properties: { answer: { type: 'string' } },
};

// Above the 4096-char cache floor, so the prefix gets its own breakpoint.
const LONG_DIFF = '+ const value = compute(input) // a changed line\n'.repeat(150);

function agenticIr(overrides: Record<string, any> = {}): any {
  return {
    mode: 'agentic',
    model: { id: 'anthropic:claude-opus-5-5', max_tokens: 900 },
    effort: 'high',
    system: 'You review code diffs.',
    context: { raw_diff: LONG_DIFF },
    policies: { grounding: { source: 'raw_diff' }, tools_allowed: ['read_file'] },
    ...overrides,
  };
}

/** Run the real agentic loop with a model that never calls a tool, and
 *  return the opts of every turn. */
async function captureTurns(maxToolCalls: number, prompt = 'Apply the lens.') {
  const turns: any[] = [];
  const model = async (opts: any) => {
    turns.push(opts);
    return { message: { content: '{"answer":"ok"}', tool_calls: undefined } };
  };
  await handleAgenticGenerate(
    { id: 'generate_1', prompt },
    agenticIr(),
    SCHEMA,
    TOOLS,
    registry,
    ['read_file'],
    model as any,
    (raw: string) => JSON.parse(raw),
    maxToolCalls,
    {},
    { documents: [], groundingTextByKey: {} } as any,
  );
  return turns;
}

/** The Anthropic body a captured turn becomes. */
function bodyOf(opts: any): any {
  return buildAnthropicMessagesRequest({
    model: 'claude-opus-5-5',
    messages: opts.messages,
    tools: opts.tools,
    max_tokens: opts.max_tokens,
    effort: opts.effort,
    cacheUserPrefix: opts.cachedPrefix,
    toolChoice: opts.toolChoice,
  });
}

/** The cached part of a body: the tools, the system text and the prefix
 *  block of the first user message. Everything after it may differ. */
function cachedPartOf(body: any) {
  return {
    tools: body.tools,
    system: body.system,
    prefix: body.messages[0].content[0],
  };
}

describe('Anthropic request: toolChoice none', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Go.' },
  ];

  it('sends the tools and tool_choice none', () => {
    const body = buildAnthropicMessagesRequest({ model: 'claude-opus-5-5', messages, tools: TOOLS, toolChoice: 'none' });
    expect(body.tools.map((t: any) => t.name)).toEqual(['read_file']);
    expect(body.tool_choice).toEqual({ type: 'none' });
  });

  it('sends no tool_choice by default', () => {
    const body = buildAnthropicMessagesRequest({ model: 'claude-opus-5-5', messages, tools: TOOLS });
    expect(body).not.toHaveProperty('tool_choice');
  });

  it('sends no tool_choice when there are no tools to forbid', () => {
    const body = buildAnthropicMessagesRequest({ model: 'claude-opus-5-5', messages, tools: [], toolChoice: 'none' });
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });
});

describe('runner: toolChoice reaches only a provider that supports it', () => {
  function recordingProvider(name: string, supportsToolChoiceNone: boolean) {
    const calls: any[] = [];
    const provider: any = {
      name,
      supportsDocuments: false,
      ...(supportsToolChoiceNone ? { supportsToolChoiceNone: true } : {}),
      generateText: async () => ({ text: '' }),
      generateWithTools: async (opts: any) => {
        calls.push(opts);
        return { message: { content: '{}' } };
      },
    };
    return { provider, calls };
  }

  async function dispatch(supportsToolChoiceNone: boolean) {
    const { provider, calls } = recordingProvider('p', supportsToolChoiceNone);
    const providers = new ProviderRegistry();
    providers.register(provider);
    const gen = makeGenerateWithTools(providers, []);
    await gen({ model: 'p:m', messages: [{ role: 'user', content: 'Go.' }], tools: TOOLS, toolChoice: 'none' });
    return calls[0];
  }

  it('a provider that supports it gets the tools and toolChoice none', async () => {
    const opts = await dispatch(true);
    expect(opts.tools).toEqual(TOOLS);
    expect(opts.toolChoice).toBe('none');
  });

  it('any other provider gets no tools and no toolChoice, the request it got before', async () => {
    const opts = await dispatch(false);
    expect(opts.tools).toEqual([]);
    expect(opts).not.toHaveProperty('toolChoice');
  });
});

describe('a gen with a tool budget of 0', () => {
  it('answers in one turn, with its tools listed and no call allowed', async () => {
    const turns = await captureTurns(0);
    expect(turns).toHaveLength(1);
    expect(turns[0].tools).toEqual(TOOLS);
    expect(turns[0].toolChoice).toBe('none');
  });

  it('is told, after the cache breakpoint, that no tool call will run', async () => {
    const [turn] = await captureTurns(0, 'Apply the lens.');
    const userText = turn.messages[1].content;
    expect(userText).toBe(`Apply the lens.\n\n${NO_TOOL_CALLS_NOTE}`);
    expect(turn.cachedPrefix).not.toContain(NO_TOOL_CALLS_NOTE);
  });

  it('a gen that may call its tools gets no such note', async () => {
    const [turn] = await captureTurns(40, 'Apply the lens.');
    expect(turn.messages[1].content).toBe('Apply the lens.');
  });

  it('its one trace step names the model that spent the usage, so cost readers can price it', async () => {
    const model = async () => ({
      message: { content: '{"answer":"ok"}', tool_calls: undefined },
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      modelUsed: 'anthropic:claude-opus-5-5',
    });
    const result = await handleAgenticGenerate(
      { id: 'generate_1', prompt: 'Go.' },
      agenticIr(),
      SCHEMA,
      TOOLS,
      registry,
      ['read_file'],
      model as any,
      (raw: string) => JSON.parse(raw),
      0,
      {},
      { documents: [], groundingTextByKey: {} } as any,
    );
    expect(result.traceSteps.map((s) => s.type)).toEqual(['AgenticFinal']);
    expect(result.traceSteps[0].meta?.model_used).toBe('anthropic:claude-opus-5-5');
    expect(result.traceSteps[0].meta?.usage).toBeDefined();
  });

  it('a tool call written as text runs no tool, and the gen gets one re-ask for its JSON', async () => {
    const turns: any[] = [];
    const replies = [
      '<tool_call>{"name":"read_file","arguments":{"path":"src/a.ts"}}</tool_call>',
      '{"answer":"ok"}',
    ];
    const model = async (opts: any) => {
      turns.push(opts);
      return { message: { content: replies[turns.length - 1], tool_calls: undefined } };
    };
    const result = await handleAgenticGenerate(
      { id: 'generate_1', prompt: 'Go.' },
      agenticIr(),
      SCHEMA,
      TOOLS,
      registry,
      ['read_file'],
      model as any,
      (raw: string) => JSON.parse(raw),
      0,
      {},
      { documents: [], groundingTextByKey: {} } as any,
    );

    expect(result.traceSteps.map((s) => s.type)).toEqual(['ReaskForJson', 'AgenticFinal']);
    expect(result.parsed).toEqual({ answer: 'ok' });
    expect(turns.every((t) => t.toolChoice === 'none')).toBe(true);
    expect(cachedPartOf(bodyOf(turns[1]))).toEqual(cachedPartOf(bodyOf(turns[0])));
  });

  it('the Ruby DSL accepts a budget of 0 and still rejects a negative one', () => {
    const runtime = join(process.cwd(), 'ruby/cambium/runtime');
    const script = [
      `require ${JSON.stringify(runtime)}`,
      'Class.new(Cambium::GenModel) { budget per_run: { max_calls: 0 } }',
      'begin; Class.new(Cambium::GenModel) { budget per_run: { max_calls: -1 } }; rescue ArgumentError => e; puts e.message; end',
    ].join('\n');
    const out = execFileSync('ruby', ['-e', script], { encoding: 'utf8' });
    expect(out).toContain('must be a non-negative Integer, got -1');
  });

  it('a budget of 0 parses; a negative budget does not', () => {
    expect(parseBudget({ budget: { per_run: { max_calls: 0 } } }).limits.max_tool_calls).toBe(0);
    expect(() => parseBudget({ budget: { per_run: { max_calls: -1 } } })).toThrow(/non-negative integer/);
  });
});

describe('the shared cache prefix', () => {
  it('a zero-budget gen and a gen that may call its tools send the same cached part', async () => {
    // A reviewer that may not call a tool and a critic that may: different
    // instructions, same tools, system text and document.
    const [reviewerTurn] = await captureTurns(0, 'Apply the ARCHITECTURE lens.');
    const [criticTurn] = await captureTurns(40, 'Apply the COMPLETENESS CRITIC lens.');

    expect(criticTurn).not.toHaveProperty('toolChoice');
    expect(cachedPartOf(bodyOf(reviewerTurn))).toEqual(cachedPartOf(bodyOf(criticTurn)));
  });

  it('a forced-final turn sends the same cached part as the first turn', async () => {
    // One tool call, then the budget forces the final turn.
    const turns: any[] = [];
    let turn = 0;
    const model = async (opts: any) => {
      turns.push(opts);
      turn += 1;
      if (turn === 1) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }],
          },
        };
      }
      return { message: { content: '{"answer":"ok"}', tool_calls: undefined } };
    };
    await handleAgenticGenerate(
      { id: 'generate_1', prompt: 'Go.' },
      agenticIr(),
      SCHEMA,
      TOOLS,
      registry,
      ['read_file'],
      model as any,
      (raw: string) => JSON.parse(raw),
      1,
      { policy: { filesystem: { roots: ['.'] } } } as any,
      { documents: [], groundingTextByKey: {} } as any,
    );

    expect(turns).toHaveLength(2);
    expect(turns[1].toolChoice).toBe('none');
    expect(cachedPartOf(bodyOf(turns[1]))).toEqual(cachedPartOf(bodyOf(turns[0])));
  });

  it('the fan-out warm-up sends the same cached part as the branch it warms', async () => {
    const warmups: any[] = [];
    const ctx: any = {
      contractsMod: {},
      generateText: async () => ({ text: '' }),
      generateWithTools: async (opts: any) => {
        warmups.push(opts);
        return { message: { content: '' } };
      },
      toolDefsFor: async (allowlist: string[]) => registry.toOpenAIFormat(allowlist),
    };
    const memo = new Map([
      ['A::review', { ...agenticIr(), context: {}, returnSchema: SCHEMA }],
      ['B::review', { ...agenticIr(), context: {}, returnSchema: SCHEMA }],
    ]);
    await prewarmFanOut(
      [{ id: 'a', agent: 'A', method: 'review' }, { id: 'b', agent: 'B', method: 'review' }] as any,
      memo,
      { raw_diff: LONG_DIFF },
      ctx,
    );
    const [branchTurn] = await captureTurns(0);

    expect(warmups).toHaveLength(1);
    expect(cachedPartOf(bodyOf(warmups[0]))).toEqual(cachedPartOf(bodyOf(branchTurn)));
  });
});
