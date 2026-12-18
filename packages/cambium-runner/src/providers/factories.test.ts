import { describe, it, expect, vi, afterEach } from 'vitest';
import { openaiCompatible, anthropicCompatible } from './factories.js';
import { ProviderConnectionError } from './types.js';
import { AnthropicStreamError } from './anthropic.js';

// RED-393 phase 2: Tier-1 authoring factories. These stub `fetch` to assert
// the request the factory builds and how it normalizes the response — the
// behavior the runner dispatchers used to inline per-provider.

type Captured = { url: string; init: RequestInit };

function stubFetch(response: any, status = 200): () => Captured {
  let captured: Captured | undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    captured = { url, init };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => response,
      text: async () => (typeof response === 'string' ? response : JSON.stringify(response)),
    } as any;
  });
  return () => captured!;
}

function body(captured: Captured): any {
  return JSON.parse(captured.init.body as string);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openaiCompatible — effort forwarding (#317)', () => {
  const resp = () => stubFetch({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  const p = () => openaiCompatible({ name: 'omlx', baseUrl: 'https://gw.example.com/' });

  it('forwards effort as reasoning_effort on the single-shot body', async () => {
    const get = resp();
    await p().generateText({ model: 'glm', system: 's', prompt: 'u', effort: 'high' });
    expect(body(get()).reasoning_effort).toBe('high');
  });

  it('omits reasoning_effort when no effort declared (byte-stable bodies)', async () => {
    const get = resp();
    await p().generateText({ model: 'glm', system: 's', prompt: 'u' });
    expect(body(get()).reasoning_effort).toBeUndefined();
  });

  it('clamps xhigh/max to the wire ceiling of high', async () => {
    let get = resp();
    await p().generateText({ model: 'glm', system: 's', prompt: 'u', effort: 'xhigh' });
    expect(body(get()).reasoning_effort).toBe('high');
    get = resp();
    await p().generateText({ model: 'glm', system: 's', prompt: 'u', effort: 'max' });
    expect(body(get()).reasoning_effort).toBe('high');
  });

  it('forwards effort on the agentic (tools) body too', async () => {
    const get = resp();
    await p().generateWithTools({
      model: 'glm',
      system: 's',
      messages: [{ role: 'user', content: 'u' }],
      tools: [],
      effort: 'medium',
    } as any);
    expect(body(get()).reasoning_effort).toBe('medium');
  });
});

describe('openaiCompatible', () => {
  it('builds a /v1/chat/completions request with bearer auth and identity model name', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
    const p = openaiCompatible({
      name: 'gw',
      baseUrl: 'https://gw.example.com/',
      auth: () => 'sek',
    });
    const res = await p.generateText({ model: 'gpt-4o', system: 's', prompt: 'u' });
    const c = get();
    expect(c.url).toBe('https://gw.example.com/v1/chat/completions');
    expect((c.init.headers as any).authorization).toBe('Bearer sek');
    const b = body(c);
    expect(b.model).toBe('gpt-4o');
    expect(b.messages).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
    ]);
    expect(res).toEqual({ text: 'hi', usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });

  it('omits the Authorization header when auth returns undefined', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://localhost:8080', auth: () => undefined });
    await p.generateText({ model: 'm', system: 's', prompt: 'u' });
    expect((get().init.headers as any).authorization).toBeUndefined();
  });

  it('applies a modelName transform to the wire id only', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    const p = openaiCompatible({
      name: 'azure',
      baseUrl: 'https://az',
      modelName: { 'gpt-4o': 'prod-deploy' },
    });
    await p.generateText({ model: 'gpt-4o', system: 's', prompt: 'u' });
    expect(body(get()).model).toBe('prod-deploy');
  });

  it('thinkingSuppression injects /no_think and chat_template_kwargs only when disable_thinking', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    const p = openaiCompatible({ name: 'omlx', baseUrl: 'http://x', thinkingSuppression: true });
    await p.generateText({ model: 'qwen3', system: 'S', prompt: 'P', modelOptions: { disable_thinking: true } });
    const b = body(get());
    expect(b.messages[0].content).toBe('/no_think\nS');
    expect(b.messages[1].content).toBe('P\n/no_think');
    expect(b.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('does not inject /no_think when thinkingSuppression is off', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://x' });
    await p.generateText({ model: 'm', system: 'S', prompt: 'P', modelOptions: { disable_thinking: true } });
    const b = body(get());
    expect(b.messages[0].content).toBe('S');
    expect(b.chat_template_kwargs).toBeUndefined();
  });

  it('gates structured_outputs / response_format on their callbacks + a jsonSchema', async () => {
    const get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    const p = openaiCompatible({
      name: 'omlx',
      baseUrl: 'http://x',
      structuredOutputs: () => true,
      responseFormat: () => false,
    });
    const schema = { $id: 'Foo', type: 'object' };
    await p.generateText({ model: 'm', system: 's', prompt: 'u', jsonSchema: schema });
    const b = body(get());
    expect(b.extra_body).toEqual({ structured_outputs: { json: schema } });
    expect(b.response_format).toBeUndefined();
  });

  it('falls back to reasoning_content when content is empty (and enabled)', async () => {
    const get = stubFetch({ choices: [{ message: { content: '', reasoning_content: 'the answer' } }] });
    const p = openaiCompatible({ name: 'omlx', baseUrl: 'http://x', reasoningContentFallback: true });
    const res = await p.generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('the answer');
    get();
  });

  it('surfaces upstream error body by default, with credential-shaped content redacted', async () => {
    stubFetch('{"error":"auth failed","x-api-key":"sk-ant-api03-faketoken1234"}', 401);
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://x', errorLabel: 'gw' });
    const err: Error = await p.generateText({ model: 'm', system: 's', prompt: 'u' }).catch((e) => e);
    expect(err.message).toMatch(/gw error: HTTP 401 —/);
    expect(err.message).not.toContain('sk-ant-api03-faketoken1234');
    expect(err.message).toContain('[REDACTED]');
  });

  it('surfaces benign error body (e.g. billing) unredacted', async () => {
    stubFetch('Your credit balance is too low to access the API.', 400);
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://x', errorLabel: 'gw' });
    const err: Error = await p.generateText({ model: 'm', system: 's', prompt: 'u' }).catch((e) => e);
    expect(err.message).toContain('Your credit balance is too low');
  });

  it('generateWithTools sets tool_choice none when no tools, and returns raw tool_calls', async () => {
    const get = stubFetch({
      choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] } }],
    });
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://x' });
    const res = await p.generateWithTools({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    expect(body(get()).tool_choice).toBe('none');
    expect(res.message.tool_calls?.[0].id).toBe('c1');
  });
});

describe('anthropicCompatible', () => {
  it('builds a /v1/messages request with x-api-key + anthropic-version', async () => {
    const get = stubFetch({ content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 4, output_tokens: 6 } });
    const p = anthropicCompatible({
      name: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: () => 'k',
    });
    const res = await p.generateText({ model: 'claude-x', system: 's', prompt: 'u' });
    const c = get();
    expect(c.url).toBe('https://api.anthropic.com/v1/messages');
    expect((c.init.headers as any)['x-api-key']).toBe('k');
    expect((c.init.headers as any)['anthropic-version']).toBe('2023-06-01');
    expect(res.text).toBe('hello');
    expect(res.usage?.prompt_tokens).toBe(4);
  });

  it('throws the configured missing-key message when apiKey returns undefined', async () => {
    stubFetch({ content: [] });
    const p = anthropicCompatible({
      name: 'anthropic',
      baseUrl: 'https://x',
      apiKey: () => undefined,
      missingKeyMessage: 'need a key',
    });
    await expect(p.generateText({ model: 'm', system: 's', prompt: 'u' })).rejects.toThrow('need a key');
  });

  it('surfaces upstream error body, with credential-shaped content redacted (Anthropic path)', async () => {
    stubFetch('{"error":{"type":"authentication_error"},"x-api-key":"sk-ant-api03-fakeXXXXXXXX"}', 401);
    const p = anthropicCompatible({ name: 'anthropic', baseUrl: 'https://x', apiKey: () => 'k', errorLabel: 'Anthropic' });
    const err: Error = await p.generateText({ model: 'm', system: 's', prompt: 'u' }).catch((e) => e);
    expect(err.message).toMatch(/Anthropic error: HTTP 401 —/);
    expect(err.message).not.toContain('sk-ant-api03-fakeXXXXXXXX');
    expect(err.message).toContain('[REDACTED]');
  });

  it('surfaces benign error body (Anthropic path) unredacted', async () => {
    stubFetch('{"error":{"message":"Your credit balance is too low to access the API."}}', 400);
    const p = anthropicCompatible({ name: 'anthropic', baseUrl: 'https://x', apiKey: () => 'k', errorLabel: 'Anthropic' });
    const err: Error = await p.generateText({ model: 'm', system: 's', prompt: 'u' }).catch((e) => e);
    expect(err.message).toContain('Your credit balance is too low');
  });
});

// --- #353: SSE streaming for long-prompt prefill ---------------------------
//
// A buffered (non-streaming) OpenAI-compatible response withholds headers
// until the whole completion exists; undici kills it at 300s. PR #351's
// 58,088-token analyze prompt needed ~528s of prefill and died at 300.8s.
// These tests pin the streaming consumer: delta assembly, keep-alive
// skipping, usage-from-final-chunk, the buffered-JSON fallback for servers
// that ignore `stream:`, mid-stream failure classification, and the byte-
// stable non-streaming body.

/** Stub fetch whose response body is `chunks` streamed as a ReadableStream.
 *  Every chunk is fed in 7-byte slices, so line boundaries and (where the
 *  text is long enough) mid-codepoint splits land inside stream chunks —
 *  the consumer must reassemble. An `Error` entry errors the stream at that
 *  point, simulating a mid-stream connection death. */
function stubStreamFetch(chunks: (string | Error)[]): () => Captured {
  let captured: Captured | undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    captured = { url, init };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) {
          if (c instanceof Error) {
            controller.error(c);
            return;
          }
          const bytes = encoder.encode(c);
          for (let i = 0; i < bytes.length; i += 7) {
            controller.enqueue(bytes.slice(i, i + 7));
          }
        }
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      body: stream,
      json: async () => {
        throw new Error('stub: json() must not be called when a body stream exists');
      },
      text: async () => '',
    } as any;
  });
  return () => captured!;
}

/** Like `stubStreamFetch`, but delivers `prefixChunks` first and errors on a
 *  LATER tick — so the consumer actually processes (and emits deltas from)
 *  the pre-death bytes, like a real connection death mid-response. The
 *  start()-based stub above errors the stream at construction, which
 *  discards queued chunks — fine for error-class assertions, wrong for
 *  already-delivered-delta assertions (#345's zero-delta rule depends on
 *  deltas surviving mid-stream death). */
function stubStreamThenError(prefixChunks: string[], err: Error): () => Captured {
  let captured: Captured | undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    captured = { url, init };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const c of prefixChunks) {
          const bytes = encoder.encode(c);
          for (let i = 0; i < bytes.length; i += 7) {
            controller.enqueue(bytes.slice(i, i + 7));
          }
        }
        // Let the consumer drain + process the queued bytes (microtasks)
        // before the error lands (macrotask).
        await new Promise((r) => setTimeout(r, 0));
        controller.error(err);
      },
    });
    return {
      ok: true,
      status: 200,
      body: stream,
      json: async () => {
        throw new Error('stub: json() must not be called when a body stream exists');
      },
      text: async () => '',
    } as any;
  });
  return () => captured!;
}

const SSE_FULL = [
  ': keep-alive\n\n',
  'data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"content":"lo, "}}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}\n\n',
  'data: [DONE]\n\n',
].join('');

describe('openaiCompatible — SSE streaming (#353)', () => {
  const sseP = (extra: Record<string, unknown> = {}) =>
    openaiCompatible({ name: 'gw', baseUrl: 'http://x', streaming: true, ...extra });

  it('assembles deltas, skips `:` keep-alives, reads usage from the final chunk', async () => {
    const get = stubStreamFetch([SSE_FULL]);
    const res = await sseP().generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('Hello, ');
    expect(res.usage).toEqual({ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 });
    expect(res.stopReason).toBe('stop');
    expect(body(get()).stream).toBe(true);
  });

  it('handles CRLF line endings', async () => {
    stubStreamFetch([SSE_FULL.replace(/\n/g, '\r\n')]);
    const res = await sseP().generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('Hello, ');
    expect(res.stopReason).toBe('stop');
  });

  it('a server that ignores stream: and returns buffered JSON still works', async () => {
    const json = JSON.stringify({
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    // Split across two chunks — the drain path must reassemble before parsing.
    stubStreamFetch([json.slice(0, 20), json.slice(20)]);
    const res = await sseP().generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('hi');
    expect(res.usage?.total_tokens).toBe(2);
  });

  it('reasoning_content fallback works over SSE', async () => {
    stubStreamFetch([
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"the "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"answer"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const res = await sseP({ reasoningContentFallback: true }).generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('the answer');
  });

  it('mid-stream failure surfaces as ProviderConnectionError', async () => {
    stubStreamFetch([
      'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
      new Error('socket hang up'),
    ]);
    const err: Error = await sseP().generateText({ model: 'm', system: 's', prompt: 'u' }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderConnectionError);
    expect(err.message).toMatch(/gw connection failed: socket hang up/);
  });

  it('stream:true only appears in the body when the knob is on', async () => {
    let get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    await openaiCompatible({ name: 'gw', baseUrl: 'http://x' }).generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBeUndefined(); // default off → byte-stable body
    get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    await openaiCompatible({ name: 'gw', baseUrl: 'http://x', streaming: () => false })
      .generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBeUndefined();
    get = stubStreamFetch([SSE_FULL]);
    await sseP().generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBe(true);
  });

  it('the agentic (tools) path never streams, even when generateText would (#353 scope pin)', async () => {
    const get = stubFetch({
      choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] } }],
    });
    const p = openaiCompatible({ name: 'gw', baseUrl: 'http://x', streaming: true });
    const res = await p.generateWithTools({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] });
    expect(body(get()).stream).toBeUndefined();
    expect(res.message.tool_calls?.[0].id).toBe('c1');
  });

  it('consumes a real SSE response over HTTP — headers up front, keep-alive through a stall', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      res.write('data: {"choices":[{"index":0,"delta":{"content":"str"}}]}\n\n');
      // Stall "prefill" behind a keep-alive, then finish the answer.
      setTimeout(() => {
        res.write(': still prefilling\n\n');
        res.write('data: {"choices":[{"index":0,"delta":{"content":"eam"},"finish_reason":"stop"}]}\n\n');
        res.write('data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 150);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    try {
      const p = openaiCompatible({ name: 'gw', baseUrl: `http://127.0.0.1:${port}`, streaming: true });
      const res = await p.generateText({ model: 'm', system: 's', prompt: 'u' });
      expect(res.text).toBe('stream');
      expect(res.usage?.total_tokens).toBe(4);
      expect(res.stopReason).toBe('stop');
    } finally {
      server.close();
    }
  });
});

describe('omlx built-in — streaming gate (#353)', () => {
  const savedStream = process.env.CAMBIUM_OMLX_STREAMING;
  const savedBase = process.env.CAMBIUM_OMLX_BASEURL;
  afterEach(() => {
    if (savedStream === undefined) delete process.env.CAMBIUM_OMLX_STREAMING;
    else process.env.CAMBIUM_OMLX_STREAMING = savedStream;
    if (savedBase === undefined) delete process.env.CAMBIUM_OMLX_BASEURL;
    else process.env.CAMBIUM_OMLX_BASEURL = savedBase;
  });

  it('requests stream:true by default and honors CAMBIUM_OMLX_STREAMING=0', async () => {
    const { omlxProvider } = await import('./builtins.js');
    process.env.CAMBIUM_OMLX_BASEURL = 'http://localhost:8080';
    delete process.env.CAMBIUM_OMLX_STREAMING;
    let get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    await omlxProvider.generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBe(true);

    process.env.CAMBIUM_OMLX_STREAMING = '0';
    get = stubFetch({ choices: [{ message: { content: 'x' } }] });
    await omlxProvider.generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBeUndefined();
  });
});


// --- #345 (part 1): per-model delta callbacks ------------------------------
//
// `generateTextStream` is the streaming counterpart of `generateText`: same
// opts, same `Promise<GenerateResult>` contract, plus an `onDelta` callback.
// The invariant under test throughout: when the call resolves normally, the
// emitted deltas delivered `result.text` exactly once, in order — across SSE
// deltas, or as a single emission on the buffered/reasoning-fallback paths.
// Mid-stream failure keeps the already-delivered deltas (irrevocable) and
// surfaces the typed error — which is why the dispatcher's fallback is gated
// on zero deltas (see stream-dispatch.test.ts).

describe('openaiCompatible — generateTextStream (#345)', () => {
  it('emits content deltas in arrival order; joined deltas === result.text; forces SSE with the knob off', async () => {
    const get = stubStreamFetch([SSE_FULL]);
    const deltas: string[] = [];
    const res = await openaiCompatible({ name: 'gw', baseUrl: 'http://x' })
      .generateTextStream!({ model: 'm', system: 's', prompt: 'u' }, (d) => deltas.push(d));
    expect(deltas).toEqual(['Hel', 'lo, ']);
    expect(deltas.join('')).toBe(res.text);
    expect(res.text).toBe('Hello, ');
    expect(res.usage).toEqual({ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 });
    expect(res.stopReason).toBe('stop');
    // The streaming Fn does not depend on the server-side knob — default
    // factory (streaming off) still puts stream:true on the wire.
    expect(body(get()).stream).toBe(true);
  });

  it('a server that ignores stream: and returns buffered JSON → single emission', async () => {
    const json = JSON.stringify({
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    stubStreamFetch([json.slice(0, 20), json.slice(20)]);
    const deltas: string[] = [];
    const res = await openaiCompatible({ name: 'gw', baseUrl: 'http://x' })
      .generateTextStream!({ model: 'm', system: 's', prompt: 'u' }, (d) => deltas.push(d));
    expect(deltas).toEqual(['hi']);
    expect(deltas.join('')).toBe(res.text);
    expect(res.text).toBe('hi');
  });

  it('the reasoning-fallback rescue emits the answer exactly once (not per reasoning delta)', async () => {
    stubStreamFetch([
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"the "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"answer"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const deltas: string[] = [];
    const res = await openaiCompatible({ name: 'gw', baseUrl: 'http://x', reasoningContentFallback: true })
      .generateTextStream!({ model: 'm', system: 's', prompt: 'u' }, (d) => deltas.push(d));
    expect(deltas).toEqual(['the answer']);
    expect(deltas.join('')).toBe(res.text);
    expect(res.text).toBe('the answer');
  });

  it('mid-stream death after deltas: partial deltas delivered, typed connection error', async () => {
    stubStreamThenError(
      ['data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'],
      new Error('socket hang up'),
    );
    const deltas: string[] = [];
    const err: Error = await openaiCompatible({ name: 'gw', baseUrl: 'http://x' })
      .generateTextStream!({ model: 'm', system: 's', prompt: 'u' }, (d) => deltas.push(d))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderConnectionError);
    // The caller saw the partial stream — irrevocable, which is exactly why
    // the dispatcher never retries a candidate after it emitted.
    expect(deltas).toEqual(['partial']);
  });

  it('a corrupt buffered body classifies identically on the batch and streaming paths (symmetry pin)', async () => {
    // #357 review (suggestion 2): the same server corruption must not
    // classify differently between batch and streaming. The openai factory's
    // answer: BOTH classify corrupt bodies as ProviderConnectionError — the
    // batch !streaming branch's res.json() runs inside runChatCompletion's
    // same try, so transient-on-both is the consistent (pre-existing, #353)
    // behavior; a different backend may serve a healthy body. The anthropic
    // factory is consistent the other way — pinned in its own describe below.
    stubStreamFetch(['{"choices": [this is not json']);
    const err: Error = await openaiCompatible({ name: 'gw', baseUrl: 'http://x' })
      .generateTextStream!({ model: 'm', system: 's', prompt: 'u' }, () => {})
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderConnectionError);

    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token o in JSON at position 12');
      },
      text: async () => '',
    } as any));
    const batchErr: Error = await openaiCompatible({ name: 'gw', baseUrl: 'http://x' })
      .generateText({ model: 'm', system: 's', prompt: 'u' })
      .catch((e) => e);
    expect(batchErr).toBeInstanceOf(ProviderConnectionError);
  });

  it('batch generateText behavior is unchanged by the refactor (#353 pins)', async () => {
    stubStreamFetch([SSE_FULL]);
    const res = await openaiCompatible({ name: 'gw', baseUrl: 'http://x', streaming: true })
      .generateText({ model: 'm', system: 's', prompt: 'u' });
    expect(res.text).toBe('Hello, ');
    expect(res.stopReason).toBe('stop');
  });
});

// Anthropic SSE fixture — the exact wire vocabulary: `event:` lines plus
// typed `data:` payloads. `thinking_delta` must NEVER be emitted: the batch
// normalizer ignores thinking blocks ("don't leak them into user-visible
// content"), and reasoning capture is #346's job.
const ANTHROPIC_SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

describe('anthropicCompatible — generateTextStream (#345)', () => {
  const anthropicP = () =>
    anthropicCompatible({ name: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: () => 'k' });

  it('emits text_delta blocks in order; thinking_delta never emitted; shared normalizer semantics', async () => {
    const get = stubStreamFetch([ANTHROPIC_SSE]);
    const deltas: string[] = [];
    const res = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(deltas.join('')).toBe(res.text);
    expect(res.text).toBe('Hello');
    expect(res.stopReason).toBe('stop'); // end_turn → stop, same mapping as batch
    // Assembled usage runs through normalizeAnthropicMessagesResponse —
    // input_tokens→prompt, final output_tokens→completion (7 replaced the
    // message_start baseline of 1).
    expect(res.usage).toEqual({ prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 });
    expect(body(get()).stream).toBe(true);
  });

  it('server ignores stream: → buffered JSON → single emission, same normalization', async () => {
    stubStreamFetch([
      JSON.stringify({
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 2, output_tokens: 3 },
        stop_reason: 'end_turn',
      }),
    ]);
    const deltas: string[] = [];
    const res = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual(['hi']);
    expect(res.text).toBe('hi');
    expect(res.usage).toEqual({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
    expect(res.stopReason).toBe('stop');
  });

  it('an `error` event is AnthropicStreamError — deterministic, NOT connection-classified', async () => {
    stubStreamFetch([
      'event: error\n' +
        'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    ]);
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      () => {},
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AnthropicStreamError);
    expect(err).not.toBeInstanceOf(ProviderConnectionError);
    expect(err.message).toMatch(/overloaded_error: Overloaded/);
  });

  it('an `error` event in an unterminated tail still rejects — no silently-short resolve', async () => {
    // #357 review: the tail handler's parse tolerance must not swallow the
    // error EVENT — a bare catch around handleEvent resolved with partial
    // content when the error line lacked its trailing newline.
    stubStreamFetch([
      'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    ]);
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      () => {},
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AnthropicStreamError);
    expect(err.message).toMatch(/overloaded_error/);
  });

  it('a multi-line error event without a trailing newline still rejects — the data: line rides the tail', async () => {
    // #357 review round 2, exact shape cited: `event: error\ndata: {...}`
    // with no trailing newline. The line loop consumed the terminated
    // event: line (skipped there — not a data: line), so the tail IS the
    // data line → parsed outside the tolerance try → throws. A tail can
    // never hold both fields (no \n survives the loop); a tail starting
    // `event:` means the payload line never arrived — nothing parseable.
    stubStreamFetch([
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    ]);
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      () => {},
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AnthropicStreamError);
    expect(err.message).toMatch(/overloaded_error/);
  });

  it('a corrupt buffered body is a deterministic format error — not connection-classified', async () => {
    // #357 review (suggestion 2): corrupt wire data is a contract violation
    // (deterministic), not a transient connection death — matching the batch
    // path, whose bare res.json() surfaces an untyped SyntaxError.
    stubStreamFetch(['{"content": [this is not json']);
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      () => {},
    ).catch((e) => e);
    expect(err).not.toBeInstanceOf(ProviderConnectionError);
    expect(err.message).toMatch(/unparseable buffered JSON body/);
  });

  it('a 200-with-HTML body is a deterministic format error — not a silent empty resolve', async () => {
    // #357 review round 4 nit: the mode sniff mirrors the openai consumer's
    // predicate — a body opening with neither `:`/`data:`/`event:` nor JSON
    // shape is buffered JSON, so an HTML error page (misconfigured proxy,
    // captive portal) fails JSON.parse → ProviderStreamFormatError, matching
    // the batch path's untyped SyntaxError. Before the fix it classified as
    // SSE, matched no data: lines, and resolved with EMPTY content.
    stubStreamFetch(['<html><body><h1>502 Bad Gateway</h1></body></html>']);
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      () => {},
    ).catch((e) => e);
    expect(err).not.toBeInstanceOf(ProviderConnectionError);
    expect(err.message).toMatch(/unparseable buffered JSON body/);
  });

  it('parity pin: the batch path surfaces the same corruption untyped (deterministic)', async () => {
    // The anchor for the symmetry above — anthropic batch classify is
    // pre-existing behavior; streaming must match it, not the reverse.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token o in JSON at position 12');
      },
      text: async () => '',
    } as any));
    const batchErr: Error = await anthropicP().generateText({ model: 'claude-x', system: 's', prompt: 'u' })
      .catch((e) => e);
    expect(batchErr).toBeInstanceOf(SyntaxError);
    expect(batchErr).not.toBeInstanceOf(ProviderConnectionError);
  });

  it('mid-stream socket death → ProviderConnectionError (transient), deltas already delivered', async () => {
    stubStreamThenError(
      ['data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"par"}}\n\n'],
      new Error('socket hang up'),
    );
    const deltas: string[] = [];
    const err: Error = await anthropicP().generateTextStream!(
      { model: 'claude-x', system: 's', prompt: 'u' },
      (d) => deltas.push(d),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderConnectionError);
    expect(deltas).toEqual(['par']);
  });

  it('batch generateText does not set stream (byte-stable body)', async () => {
    const get = stubFetch({ content: [{ type: 'text', text: 'hi' }] });
    await anthropicP().generateText({ model: 'claude-x', system: 's', prompt: 'u' });
    expect(body(get()).stream).toBeUndefined();
  });
});
