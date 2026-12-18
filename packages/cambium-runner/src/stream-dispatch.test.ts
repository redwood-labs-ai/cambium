// #345 (part 1): the streaming dispatch seam — `makeGenerateTextStream`.
//
// Mirrors the runner-level seam discipline of cached-prefix.test.ts: capture
// what the dispatcher forwards, prove the gates run in the right order, and
// pin the streaming-specific rules:
//
//   1. The forwarding seam — every dispatch field reaches the provider,
//      including `effort` (#299's dropped-field failure mode; the shared
//      `GenerateTextDispatchOpts` type makes drift structural, these tests
//      make it observable).
//   2. Single-delta fallback — a provider without `generateTextStream` still
//      satisfies the contract through batch `generateText`, emitting the full
//      text as one delta.
//   3. The zero-delta rule — fallback is allowed only when NOTHING was
//      delivered and the failure is transient. A candidate that emitted
//      deltas is terminal on failure: retrying would interleave two answers
//      into one stream the caller cannot retract.
//   4. Gates run in the batch path's order — document gate before the mock
//      short-circuit, per-candidate document gate for fallbacks.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { makeGenerateTextStream } from './runner.js';
import { ProviderRegistry, defineProvider } from './providers/registry.js';
import { ProviderHttpError, ProviderConnectionError } from './providers/types.js';

afterEach(() => vi.unstubAllEnvs());

type Behavior = {
  throwBeforeEmit?: unknown;
  throwAfterEmit?: unknown;
  cacheAware?: boolean;
};

/** Capture provider: records the opts each path received; the streaming path
 *  emits `partial` in two deltas unless a behavior says otherwise. */
function captureProvider(name: string, behavior: Behavior = {}, withStreamMethod = true) {
  const calls: Array<{ via: 'batch' | 'stream'; opts: any }> = [];
  const base: any = {
    name,
    supportsDocuments: false,
    ...(behavior.cacheAware ? { supportsPromptCacheControl: true } : {}),
    async generateText(opts: any) {
      calls.push({ via: 'batch', opts });
      return { text: 'batch answer', stopReason: 'stop' };
    },
    async generateWithTools() {
      throw new Error('not used');
    },
  };
  if (withStreamMethod) {
    base.generateTextStream = async (opts: any, onDelta: (d: string) => void) => {
      calls.push({ via: 'stream', opts });
      if (behavior.throwBeforeEmit) throw behavior.throwBeforeEmit;
      onDelta('par');
      onDelta('tial');
      if (behavior.throwAfterEmit) throw behavior.throwAfterEmit;
      return { text: 'partial', stopReason: 'stop' };
    };
  }
  return { provider: defineProvider(base), calls };
}

function registryWith(...providers: any[]) {
  const reg = new ProviderRegistry();
  for (const p of providers) reg.register(p);
  return reg;
}

describe('makeGenerateTextStream — forwarding seam (#299 discipline)', () => {
  it('forwards every dispatch field to the provider', async () => {
    const { provider, calls } = captureProvider('gw');
    const fn = makeGenerateTextStream(registryWith(provider), []);
    const deltas: string[] = [];
    const res = await fn(
      {
        model: 'gw:the-model',
        system: 'sys',
        prompt: 'per-call',
        max_tokens: 777,
        temperature: 0.4,
        effort: 'high',
        jsonSchema: { $id: 'S', type: 'object' },
        modelOptions: { disable_thinking: true },
      },
      (d) => deltas.push(d),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].via).toBe('stream');
    expect(calls[0].opts).toMatchObject({
      model: 'the-model', // provider prefix stripped, name passed through
      system: 'sys',
      prompt: 'per-call',
      max_tokens: 777,
      temperature: 0.4,
      effort: 'high', // #299: the field that once went inert by omission
      jsonSchema: { $id: 'S', type: 'object' },
      modelOptions: { disable_thinking: true },
    });
    expect(deltas).toEqual(['par', 'tial']);
    expect(deltas.join('')).toBe(res.text); // the exactly-once invariant
    expect(res.modelUsed).toBe('gw:the-model');
  });

  it('cachedPrefix folding matches the batch path exactly (both provider kinds)', async () => {
    // cache-aware: the structured split survives dispatch
    const aware = captureProvider('aware', { cacheAware: true });
    const fnAware = makeGenerateTextStream(registryWith(aware.provider), []);
    await fnAware({ model: 'aware:m', system: 's', prompt: 'call', cachedPrefix: 'PREFIX' }, () => {});
    expect(aware.calls[0].opts.prompt).toBe('call');
    expect(aware.calls[0].opts.cachedPrefix).toBe('PREFIX');

    // cache-unaware: legacy `<prompt>\n\n<prefix>` flattening, no field
    const flat = captureProvider('flat');
    const fnFlat = makeGenerateTextStream(registryWith(flat.provider), []);
    await fnFlat({ model: 'flat:m', system: 's', prompt: 'call', cachedPrefix: 'PREFIX' }, () => {});
    expect(flat.calls[0].opts.prompt).toBe('call\n\nPREFIX');
    expect(flat.calls[0].opts.cachedPrefix).toBeUndefined();
  });
});

describe('makeGenerateTextStream — gates and mock', () => {
  it('document gate rejects before dispatch on a non-capable provider', async () => {
    const { provider, calls } = captureProvider('gw');
    const fn = makeGenerateTextStream(registryWith(provider), []);
    await expect(
      fn(
        { model: 'gw:m', system: 's', prompt: 'p', documents: [{ kind: 'pdf' }] } as any,
        () => {},
      ),
    ).rejects.toThrow(/does not support native document input/);
    expect(calls).toHaveLength(0);
  });

  it('mock short-circuit emits exactly one delta equal to the text', async () => {
    vi.stubEnv('CAMBIUM_ALLOW_MOCK', '1');
    // No provider registered — mock fires before provider lookup, same as batch.
    const fn = makeGenerateTextStream(new ProviderRegistry(), []);
    const deltas: string[] = [];
    const res = await fn({ model: 'flat:m', system: 'sys', prompt: 'p' }, (d) => deltas.push(d));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toBe(res.text);
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('unknown provider surfaces the registry error', async () => {
    const fn = makeGenerateTextStream(new ProviderRegistry(), []);
    await expect(fn({ model: 'nope:m', system: 's', prompt: 'p' }, () => {})).rejects.toThrow(
      /Unknown model provider "nope"/,
    );
  });
});

describe('makeGenerateTextStream — single-delta fallback', () => {
  it('a provider without generateTextStream emits its full text as one delta', async () => {
    const { provider, calls } = captureProvider('gw', {}, false);
    const fn = makeGenerateTextStream(registryWith(provider), []);
    const deltas: string[] = [];
    const res = await fn({ model: 'gw:m', system: 's', prompt: 'p' }, (d) => deltas.push(d));
    expect(calls[0].via).toBe('batch');
    expect(deltas).toEqual(['batch answer']);
    expect(res.text).toBe('batch answer');
    expect(res.modelUsed).toBe('gw:m');
  });

  it('an empty batch text emits nothing (no empty-string delta)', async () => {
    const reg = new ProviderRegistry();
    reg.register(
      defineProvider({
        name: 'quiet',
        supportsDocuments: false,
        async generateText() {
          return { text: '' };
        },
        async generateWithTools() {
          throw new Error('not used');
        },
      }),
    );
    const fn = makeGenerateTextStream(reg, []);
    const deltas: string[] = [];
    const res = await fn({ model: 'quiet:m', system: 's', prompt: 'p' }, (d) => deltas.push(d));
    expect(deltas).toEqual([]);
    expect(res.text).toBe('');
  });
});

describe('makeGenerateTextStream — the zero-delta rule', () => {
  it('a pre-stream transient failure falls back; only the fallback\u0027s deltas reach the caller', async () => {
    const bad = captureProvider('bad', { throwBeforeEmit: new ProviderConnectionError('down') });
    const good = captureProvider('good');
    const trace: any[] = [];
    const fn = makeGenerateTextStream(registryWith(bad.provider, good.provider), trace);
    const deltas: string[] = [];
    const res = await fn(
      { model: 'bad:m', system: 's', prompt: 'p', fallbacks: ['good:m'] },
      (d) => deltas.push(d),
    );
    expect(res.modelUsed).toBe('good:m');
    expect(res.text).toBe('partial');
    expect(deltas).toEqual(['par', 'tial']); // no contamination from the failed candidate
    expect(trace.map((s) => s.type)).toContain('ModelFallback');
    const fb = trace.find((s) => s.type === 'ModelFallback');
    expect(fb.meta.attempted).toBe('bad:m');
    expect(fb.meta.fallback_to).toBe('good:m');
    expect(fb.meta.error_class).toBe('transient');
  });

  it('a candidate that already emitted is terminal — no interleaved retry', async () => {
    const bad = captureProvider('bad', { throwAfterEmit: new ProviderHttpError(500, 'boom mid-stream') });
    const good = captureProvider('good');
    const fn = makeGenerateTextStream(registryWith(bad.provider, good.provider), []);
    const deltas: string[] = [];
    const err: Error = await fn(
      { model: 'bad:m', system: 's', prompt: 'p', fallbacks: ['good:m'] },
      (d) => deltas.push(d),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/boom mid-stream/);
    expect(good.calls).toHaveLength(0); // the fallback never ran
    expect(deltas).toEqual(['par', 'tial']); // caller saw the partial stream + the error
  });

  it('a deterministic error never falls back, even with zero deltas', async () => {
    const bad = captureProvider('bad', { throwBeforeEmit: new ProviderHttpError(400, 'bad request') });
    const good = captureProvider('good');
    const fn = makeGenerateTextStream(registryWith(bad.provider, good.provider), []);
    const err: Error = await fn(
      { model: 'bad:m', system: 's', prompt: 'p', fallbacks: ['good:m'] },
      () => {},
    ).catch((e) => e);
    expect(err.message).toMatch(/bad request/);
    expect(good.calls).toHaveLength(0);
  });
});