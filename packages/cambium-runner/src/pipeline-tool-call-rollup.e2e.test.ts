import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipelineFromIr } from './pipeline.js';

// An agentic gen keeps its tool calls inside its AgenticTurn rows, so a
// rollup that counts only `ToolCall` steps reports 0 for it. That hides the
// calls from the trace and from the pipeline's `budget tool_calls:` cap.
//
// The canned provider asks for the operands in CANNED_CALLS, one call per turn,
// then answers. The calls go through the real agentic loop.

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMPILE_RB = resolve(__dirname, '../../..', 'ruby/cambium/compile.rb');
const CALLS_PER_GEN = 3;
const DISTINCT = [[0, 1], [1, 1], [2, 1]];
const WITH_DUPLICATE = [[0, 1], [1, 1], [0, 1], [2, 1]];

const CONTRACTS = `
export const Doc = { $id: 'Doc', type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
export const Out = { $id: 'Out', type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
`;

const GEN = `
class Prober < GenModel
  model "canned:x"
  mode :agentic
  uses :calculator
  budget per_run: { max_calls: MAX_CALLS }
  returns Out

  def run(doc)
    generate "probe" do
      returns Out
    end
  end
end
`;

const GENFILE = `
[package]
name = "rollup"
version = "0.0.0"

[types]
contracts = ["contracts.ts"]
`;

const providerFor = (calls: number[][]) => `
const CANNED_CALLS = ${JSON.stringify(calls)};
const answer = JSON.stringify({ answer: 'done' });
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
export default {
  name: 'canned',
  supportsDocuments: false,
  async generateText() { return { text: answer, usage }; },
  async generateWithTools({ messages }) {
    const done = messages.filter((m) => m.role === 'tool').length;
    if (done >= CANNED_CALLS.length) return { message: { content: answer }, usage };
    return {
      message: {
        content: null,
        tool_calls: [{
          id: 'c' + done,
          type: 'function',
          function: { name: 'calculator', arguments: JSON.stringify({ operation: 'sum', operands: CANNED_CALLS[done] }) },
        }],
      },
      usage,
    };
  },
};
`;

const STEP = `step :probe, gen: Prober, method: :run, with: { doc: bind(:input).doc }`;
const FAN_OUT = `fan_out :probes, collect_into: :results do
    branch :a, agent: Prober, method: :run
    branch :b, agent: Prober, method: :run
  end`;

let ws: string;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'cambium-rollup-'));
  for (const dir of ['app/gens', 'app/pipelines', 'app/providers']) mkdirSync(join(ws, dir), { recursive: true });
  writeFileSync(join(ws, 'Genfile.toml'), GENFILE);
  writeFileSync(join(ws, 'contracts.ts'), CONTRACTS);
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

async function runPipeline(operators: string, { budget = '', calls = DISTINCT, maxCalls = 10 } = {}) {
  writeFileSync(join(ws, 'app/gens/prober.cmb.rb'), GEN.replace('MAX_CALLS', String(maxCalls)));
  writeFileSync(join(ws, 'app/providers/canned.ts'), providerFor(calls));
  const file = join(ws, 'app/pipelines/p.pipeline.rb');
  writeFileSync(file, `
class P < Pipeline
  input :doc, schema: Doc
  ${budget}
  ${operators}
  def run(doc); end
end
`);
  const r = spawnSync('ruby', [COMPILE_RB, file, '--method', 'run', '--arg', '-'], {
    encoding: 'utf8',
    input: JSON.stringify({ text: 'x' }),
  });
  if (r.status !== 0) throw new Error(`compile failed: ${r.stderr}`);
  return runPipelineFromIr({
    ir: JSON.parse(r.stdout),
    cwd: ws,
    traceOut: join(ws, 'trace.json'),
    outputOut: join(ws, 'output.json'),
  } as any);
}

describe('pipeline tool-call rollup for agentic gens', () => {
  it('a step reports the calls that its agentic loop made', async () => {
    const { trace } = (await runPipeline(STEP)) as any;
    const step = trace.operators[0];
    const loop = step.trace.steps.find((s: any) => s.type === 'AgenticGenerate');

    expect(loop.meta.total_tool_calls).toBe(CALLS_PER_GEN);
    expect(step.meta.tool_calls).toBe(CALLS_PER_GEN);
    expect(trace.meta.total_tool_calls).toBe(CALLS_PER_GEN);
  });

  it('a fan-out adds the calls of every agentic branch', async () => {
    const { trace } = (await runPipeline(FAN_OUT)) as any;
    expect(trace.meta.total_tool_calls).toBe(2 * CALLS_PER_GEN);
  });

  it('the pipeline tool_calls cap sees agentic calls', async () => {
    const { ok, trace } = (await runPipeline(STEP, { budget: `budget tool_calls: ${CALLS_PER_GEN - 1}` })) as any;
    expect(ok).toBe(false);
    expect(trace.meta.total_tool_calls).toBe(CALLS_PER_GEN);
  });

  it('a duplicate call runs no tool, so it does not use up the cap', async () => {
    const { ok, trace } = (await runPipeline(STEP, {
      calls: WITH_DUPLICATE,
      budget: `budget tool_calls: ${CALLS_PER_GEN}`,
    })) as any;
    const loop = trace.operators[0].trace.steps.find((s: any) => s.type === 'AgenticGenerate');

    expect(loop.meta.total_tool_calls).toBe(WITH_DUPLICATE.length);
    expect(trace.meta.total_tool_calls).toBe(CALLS_PER_GEN);
    expect(ok).toBe(true);
  });

  it('a call that the gen budget refused does not count', async () => {
    const { trace } = (await runPipeline(STEP, { maxCalls: CALLS_PER_GEN - 1 })) as any;
    expect(trace.meta.total_tool_calls).toBe(CALLS_PER_GEN - 1);
  });
});
