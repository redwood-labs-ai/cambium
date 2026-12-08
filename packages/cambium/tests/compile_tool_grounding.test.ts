/**
 * #274: compile-time gating of `grounded_in_tools`, and the IR shape.
 *
 * Raised by the Cambium CI self-review of PR #333: the mode gating is called
 * out in `C - IR` but no committed test covered it. It was verified by hand
 * with scratch gens during the build, which is exactly the kind of claim that
 * does not survive the next change.
 *
 * Mirrors `compile_correctors_max_attempts.test.ts` — same pattern of shelling
 * out to `ruby compile.rb` with a temp gen, which is the established way to pin
 * DSL/compiler behavior in-tree (the Ruby surface has no spec suite of its own).
 */
import { describe, it, expect } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const FIXTURE = 'packages/cambium/examples/fixtures/incident.txt'

function compile(gen: string): { ir: any | null; stderr: string } {
  const repoRoot = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'cambium-274-'))
  const genPath = join(dir, 'g.cmb.rb')
  writeFileSync(genPath, gen.trim())
  try {
    const stdout = execSync(
      `ruby ${repoRoot}/ruby/cambium/compile.rb ${genPath} --method analyze --arg ${repoRoot}/${FIXTURE}`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], cwd: dir },
    )
    return { ir: JSON.parse(stdout), stderr: '' }
  } catch (e: any) {
    return { ir: null, stderr: String(e.stderr ?? '') + String(e.message ?? '') }
  }
}

const GEN = (body: string) => `
class G < GenModel
  model "omlx:stub"
  system "inline"
  returns AnalysisReport
  ${body}

  def analyze(input)
    generate "go" do
      with context: input
      returns AnalysisReport
    end
  end
end
`

describe('grounded_in_tools — IR shape (#274)', () => {
  it('emits policies.tool_grounding on an agentic gen', () => {
    const { ir, stderr } = compile(GEN('mode :agentic\ngrounded_in_tools fields: [:volume, :price]'))
    expect(stderr).toBe('')
    expect(ir?.policies?.tool_grounding).toEqual({ fields: ['volume', 'price'] })
  })

  it('omits the key entirely when the primitive is undeclared (byte-identical compiles)', () => {
    const { ir } = compile(GEN('mode :agentic'))
    // Absent, not null and not empty — COMPATIBILITY.md §2's absent-when-unset.
    expect(ir?.policies).not.toHaveProperty('tool_grounding')
  })

  it('sits beside grounding and does not disturb it', () => {
    const { ir } = compile(
      GEN('mode :agentic\ngrounded_in :doc, require_citations: false\ngrounded_in_tools fields: [:volume]'),
    )
    expect(ir?.policies?.grounding).toBeDefined()
    expect(ir?.policies?.tool_grounding).toEqual({ fields: ['volume'] })
  })
})

describe('grounded_in_tools — mode gating (#274)', () => {
  // The documented CompileError. Without this the gate is a claim in `C - IR`
  // rather than a tested behavior.
  it('raises CompileError with no mode declared', () => {
    const { ir, stderr } = compile(GEN('grounded_in_tools fields: [:volume]'))
    expect(ir).toBeNull()
    expect(stderr).toContain('grounded_in_tools')
    expect(stderr).toMatch(/agentic/)
    // The CI self-review of #333 asked for the error to point at the doc.
    // A compile error is the last thing the author sees, and this primitive's
    // semantics (numeric leaves only; the fail-closed skip/fail split) are not
    // guessable from the message alone.
    expect(stderr).toContain('P - grounded_in.md')
  })

  it('raises CompileError under mode :decision', () => {
    const { ir, stderr } = compile(GEN('mode :decision\ngrounded_in_tools fields: [:volume]'))
    expect(ir).toBeNull()
    expect(stderr).toContain('grounded_in_tools')
  })

  it('raises CompileError under mode :retro', () => {
    const { ir, stderr } = compile(GEN('mode :retro\ngrounded_in_tools fields: [:volume]'))
    expect(ir).toBeNull()
    expect(stderr).toContain('grounded_in_tools')
  })
})

describe('grounded_in_tools — argument guards (#274, DEC-003)', () => {
  // `fields:` is mandatory: derived and computed fields are not tool-sourced, so
  // an optional allowlist makes every derived numeric fail by construction.
  it('rejects an empty fields: array', () => {
    const { ir, stderr } = compile(GEN('mode :agentic\ngrounded_in_tools fields: []'))
    expect(ir).toBeNull()
    expect(stderr).toMatch(/fields/i)
  })

  it('rejects non-Symbol fields', () => {
    const { ir, stderr } = compile(GEN('mode :agentic\ngrounded_in_tools fields: ["volume"]'))
    expect(ir).toBeNull()
    expect(stderr).toMatch(/fields/i)
  })
})