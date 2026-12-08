import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Budget, parseBudget, trackBudgetFromTraceStep, _resetLegacyBudgetWarningForTests } from './budget.js'

describe('Budget', () => {
  it('passes when within limits', () => {
    const b = new Budget({ max_tokens: 1000 });
    b.addTokens(500);
    expect(b.check()).toBeNull();
  })

  it('fails when tokens exceeded', () => {
    const b = new Budget({ max_tokens: 1000 });
    b.addTokens(1001);
    const v = b.check();
    expect(v).not.toBeNull();
    expect(v!.limit).toBe('max_tokens');
    expect(v!.message).toContain('1001');
  })

  it('fails when tool calls exceeded', () => {
    const b = new Budget({ max_tool_calls: 3 });
    b.addToolCall();
    b.addToolCall();
    b.addToolCall();
    expect(b.check()).toBeNull();
    b.addToolCall();
    const v = b.check();
    expect(v).not.toBeNull();
    expect(v!.limit).toBe('max_tool_calls');
  })

  it('tracks tokens cumulatively', () => {
    const b = new Budget({ max_tokens: 100 });
    b.addTokens(30);
    b.addTokens(40);
    b.addTokens(20);
    expect(b.check()).toBeNull();
    expect(b.tokensUsed).toBe(90);
    b.addTokens(20);
    expect(b.check()).not.toBeNull();
  })

  it('produces a summary', () => {
    const b = new Budget({ max_tokens: 5000, max_tool_calls: 10 });
    b.addTokens(1234);
    b.addToolCall();
    const s = b.summary();
    expect(s.tokens.used).toBe(1234);
    expect(s.tokens.max).toBe(5000);
    expect(s.tool_calls.used).toBe(1);
  })

  it('passes with no limits set', () => {
    const b = new Budget({});
    b.addTokens(999999);
    b.addToolCall();
    expect(b.check()).toBeNull();
  })
})

describe('parseBudget (legacy constraints.budget shape)', () => {
  it('parses max_tokens from constraints.budget', () => {
    const b = parseBudget({ constraints: { budget: { max_tokens: 5000 } } });
    expect(b.limits.max_tokens).toBe(5000);
  })

  it('parses max_duration with minutes', () => {
    const b = parseBudget({ constraints: { budget: { max_duration: '5m' } } });
    expect(b.limits.max_duration_ms).toBe(300_000);
  })

  it('parses max_duration with seconds', () => {
    const b = parseBudget({ constraints: { budget: { max_duration: '30s' } } });
    expect(b.limits.max_duration_ms).toBe(30_000);
  })

  it('parses max_duration with hours', () => {
    const b = parseBudget({ constraints: { budget: { max_duration: '1h' } } });
    expect(b.limits.max_duration_ms).toBe(3600_000);
  })

  it('parses max_tool_calls from legacy constraints', () => {
    const b = parseBudget({ constraints: { budget: { max_tool_calls: 4 } } });
    expect(b.limits.max_tool_calls).toBe(4);
  })

  it('returns unlimited budget when no constraints', () => {
    const b = parseBudget({});
    expect(b.limits.max_tokens).toBeUndefined();
    expect(b.limits.max_tool_calls).toBeUndefined();
    expect(b.limits.max_duration_ms).toBeUndefined();
  })
})

describe('parseBudget (new policies.budget shape)', () => {
  it('parses per_run.max_calls into max_tool_calls', () => {
    const b = parseBudget({ budget: { per_run: { max_calls: 100 } } });
    expect(b.limits.max_tool_calls).toBe(100);
  })

  it('parses per_tool limits', () => {
    const b = parseBudget({
      budget: {
        per_tool: {
          tavily: { max_calls: 5 },
          linear: { max_calls: 20 },
        },
      },
    });
    expect(b.perTool.tavily).toEqual({ max_calls: 5 });
    expect(b.perTool.linear).toEqual({ max_calls: 20 });
  })

  it('per_run.max_tool_calls alias also works', () => {
    const b = parseBudget({ budget: { per_run: { max_tool_calls: 50 } } });
    expect(b.limits.max_tool_calls).toBe(50);
  })

  it('parses per_run.max_tokens', () => {
    const b = parseBudget({ budget: { per_run: { max_tokens: 5000 } } });
    expect(b.limits.max_tokens).toBe(5000);
  })

  it('parses per_run.max_duration with minutes', () => {
    const b = parseBudget({ budget: { per_run: { max_duration: '5m' } } });
    expect(b.limits.max_duration_ms).toBe(300_000);
  })

  it('parses per_run.max_duration with seconds', () => {
    const b = parseBudget({ budget: { per_run: { max_duration: '30s' } } });
    expect(b.limits.max_duration_ms).toBe(30_000);
  })

  it('parses per_run.max_duration with hours', () => {
    const b = parseBudget({ budget: { per_run: { max_duration: '1h' } } });
    expect(b.limits.max_duration_ms).toBe(3_600_000);
  })

  it('per_run.max_duration wins over legacy max_duration when both present', () => {
    const b = parseBudget({
      budget: { per_run: { max_duration: '2m' } },
      constraints: { budget: { max_duration: '1h' } },
    });
    expect(b.limits.max_duration_ms).toBe(120_000);
  })

  it('parses all three per_run metrics together', () => {
    const b = parseBudget({ budget: { per_run: { max_tokens: 5000, max_duration: '5m', max_calls: 10 } } });
    expect(b.limits.max_tokens).toBe(5000);
    expect(b.limits.max_duration_ms).toBe(300_000);
    expect(b.limits.max_tool_calls).toBe(10);
  })
})

describe('Budget per-tool gating', () => {
  it('checkBeforeCall blocks the call that would exceed max_calls', () => {
    const b = new Budget({}, { tavily: { max_calls: 2 } });
    b.addToolCall('tavily');
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('tavily')).not.toBeNull();
  })

  it('checkBeforeCall allows calls up to the limit', () => {
    const b = new Budget({}, { tavily: { max_calls: 3 } });
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('tavily')).toBeNull();
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('tavily')).toBeNull();
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('tavily')).not.toBeNull();
  })

  it('per-tool violation names the tool and metric', () => {
    const b = new Budget({}, { tavily: { max_calls: 1 } });
    b.addToolCall('tavily');
    const v = b.checkBeforeCall('tavily');
    expect(v?.tool).toBe('tavily');
    expect(v?.limit).toBe('max_calls');
    expect(v?.message).toContain('tavily');
  })

  it('does not cross-contaminate between tools', () => {
    const b = new Budget({}, { tavily: { max_calls: 1 }, linear: { max_calls: 5 } });
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('linear')).toBeNull();
    expect(b.checkBeforeCall('tavily')).not.toBeNull();
  })

  it('per-run max_tool_calls still gates across all tools', () => {
    const b = new Budget({ max_tool_calls: 2 }, { tavily: { max_calls: 10 } });
    b.addToolCall('tavily');
    b.addToolCall('tavily');
    expect(b.checkBeforeCall('tavily')?.limit).toBe('max_tool_calls');
  })

  it('summary includes per-tool usage', () => {
    const b = new Budget({}, { tavily: { max_calls: 5 } });
    b.addToolCall('tavily');
    const s = b.summary();
    expect(s.per_tool.tavily.calls).toEqual({ used: 1, max: 5 });
  })
})

describe('trackBudgetFromTraceStep', () => {
  it('attributes ToolCall steps to the named tool', () => {
    const b = new Budget({}, { tavily: { max_calls: 2 } });
    trackBudgetFromTraceStep(b, { type: 'ToolCall', ok: true, meta: { tool: 'tavily' } });
    expect(b.getToolUsage('tavily').calls).toBe(1);
  })

  it('does not re-charge AgenticTurn tool_calls the loop already charged', () => {
    const b = new Budget({}, { tavily: { max_calls: 5 }, linear: { max_calls: 5 } });
    trackBudgetFromTraceStep(b, {
      type: 'AgenticTurn',
      meta: { tool_calls: [{ tool: 'tavily' }, { function: { name: 'linear' } }] },
    });
    expect(b.getToolUsage('tavily').calls).toBe(0);
    expect(b.getToolUsage('linear').calls).toBe(0);
    expect(b.toolCallsUsed).toBe(0);
  })
})

describe('parseBudget — fail-closed on malformed values', () => {
  it('throws on malformed per_run.max_duration', () => {
    expect(() => parseBudget({ budget: { per_run: { max_duration: '5 minutes' } } }))
      .toThrow('[cambium] invalid budget per_run.max_duration "5 minutes"');
  })

  it('throws on malformed legacy max_duration', () => {
    expect(() => parseBudget({ constraints: { budget: { max_duration: 'five minutes' } } }))
      .toThrow('[cambium] invalid budget max_duration "five minutes"');
  })

  it('throws on NaN max_tokens in per_run', () => {
    expect(() => parseBudget({ budget: { per_run: { max_tokens: 'lots' } } }))
      .toThrow('[cambium] invalid budget per_run.max_tokens');
  })

  it('throws on zero max_tokens in per_run', () => {
    expect(() => parseBudget({ budget: { per_run: { max_tokens: 0 } } }))
      .toThrow('[cambium] invalid budget per_run.max_tokens');
  })

  it('throws on negative max_calls in per_run', () => {
    expect(() => parseBudget({ budget: { per_run: { max_calls: -1 } } }))
      .toThrow('[cambium] invalid budget per_run.max_calls');
  })

  it('throws on non-integer max_calls in per_run', () => {
    expect(() => parseBudget({ budget: { per_run: { max_calls: 1.5 } } }))
      .toThrow('[cambium] invalid budget per_run.max_calls');
  })

  it('throws on NaN max_tool_calls in legacy shape', () => {
    expect(() => parseBudget({ constraints: { budget: { max_tool_calls: 'many' } } }))
      .toThrow('[cambium] invalid budget max_tool_calls');
  })

  it('throws on zero max_tool_calls in legacy shape', () => {
    expect(() => parseBudget({ constraints: { budget: { max_tool_calls: 0 } } }))
      .toThrow('[cambium] invalid budget max_tool_calls');
  })

  it('throws on malformed legacy constraints.budget.max_tokens (string)', () => {
    expect(() => parseBudget({ constraints: { budget: { max_tokens: 'lots' } } }))
      .toThrow('[cambium] invalid budget max_tokens');
  })

  it('per_tool max_calls 0 is VALID and means "disabled"', () => {
    const b = parseBudget({ budget: { per_tool: { search: { max_calls: 0 } } } })
    expect(b.perTool['search'].max_calls).toBe(0)
  })

  it('throws on NaN per_tool max_calls', () => {
    expect(() => parseBudget({ budget: { per_tool: { search: { max_calls: 'zero' } } } }))
      .toThrow('[cambium] invalid budget per_tool.search.max_calls');
  })

  it('throws on negative per_tool max_calls', () => {
    expect(() => parseBudget({ budget: { per_tool: { search: { max_calls: -5 } } } }))
      .toThrow('[cambium] invalid budget per_tool.search.max_calls');
  })

  it('does not throw on absent metrics (empty budget is valid)', () => {
    expect(() => parseBudget({})).not.toThrow();
    expect(() => parseBudget({ budget: { per_run: {} } })).not.toThrow();
    expect(() => parseBudget({ budget: {} })).not.toThrow();
  })

  it('valid well-formed values still parse correctly', () => {
    const b = parseBudget({ budget: { per_run: { max_calls: 10, max_tokens: 5000, max_duration: '5m' } } });
    expect(b.limits.max_tool_calls).toBe(10);
    expect(b.limits.max_tokens).toBe(5000);
    expect(b.limits.max_duration_ms).toBe(300_000);
  })
})

describe('parseBudget — deprecation warning', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetLegacyBudgetWarningForTests();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('emits a deprecation warning on first use of constraints.budget', () => {
    parseBudget({ constraints: { budget: { max_tool_calls: 5 } } });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain('[cambium]');
    expect(errorSpy.mock.calls[0][0]).toContain('constraints.budget');
    expect(errorSpy.mock.calls[0][0]).toContain('Cambium 1.0');
  });

  it('emits the warning only once across multiple calls (dedup)', () => {
    parseBudget({ constraints: { budget: { max_tool_calls: 5 } } });
    parseBudget({ constraints: { budget: { max_tokens: 1000 } } });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('does not emit a warning for the new policies.budget shape', () => {
    parseBudget({ budget: { per_run: { max_calls: 100 } } });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('legacy parse result is byte-for-byte unchanged after adding the warning', () => {
    const b = parseBudget({ constraints: { budget: { max_tool_calls: 4, max_tokens: 500 } } });
    expect(b.limits.max_tool_calls).toBe(4);
    expect(b.limits.max_tokens).toBe(500);
  });
})
