/**
 * The usage dashboard's Background card and history table display rules
 * (src/renderer/components/stats/background-display.ts). The one that matters
 * most: a figure the agent did not report is null, so the card draws a dash,
 * never $0.00 and never an estimate.
 */
import { describe, it, expect } from 'vitest';
import {
  backgroundCallsTitle,
  backgroundJobTitle,
  backgroundMetricText,
  backgroundModelLabel,
  backgroundModelLine,
  formatAverageCallTime,
  formatCallCount,
  legendColumns,
  rankBackgroundJobs,
} from '../../src/renderer/components/stats/background-display';
import type { BackgroundCallJob, BackgroundCallTotals, BackgroundJobUsage } from '../../src/shared/types';

function totals(overrides: Partial<BackgroundCallTotals> = {}): BackgroundCallTotals {
  return {
    calls: 4,
    failedCalls: 0,
    reportedCalls: 4,
    inputTokens: 8000,
    cacheCreationInputTokens: 400,
    cacheReadInputTokens: 4000,
    outputTokens: 180,
    costUsd: 0.0125,
    durationMs: 7600,
    ...overrides,
  };
}

describe('backgroundMetricText', () => {
  it('shows cost, or fresh input plus output, by the selected metric', () => {
    expect(backgroundMetricText(totals(), 'cost')).toBe('$0.01');
    expect(backgroundMetricText(totals(), 'tokens')).toBe('8.2k');
  });

  it('is null, not zero, when no call reported the figure', () => {
    const unreported = totals({ reportedCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null });
    expect(backgroundMetricText(unreported, 'cost')).toBeNull();
    expect(backgroundMetricText(unreported, 'tokens')).toBeNull();
  });
});

describe('model labels', () => {
  it('names the model, merging a context-window twin, or the agent default when there is none', () => {
    expect(backgroundModelLabel({ agent: 'claude', modelId: 'claude-haiku-5-5', calls: 1 })).toBe('Haiku 5.5');
    expect(backgroundModelLabel({ agent: 'codex', modelId: null, calls: 1 })).toBe('Codex default');
  });

  it('lists every model once, most calls first', () => {
    expect(backgroundModelLine([
      { agent: 'claude', modelId: 'claude-sonnet-5-5', calls: 9 },
      { agent: 'claude', modelId: 'claude-haiku-5-5', calls: 6 },
      { agent: 'claude', modelId: 'claude-sonnet-5-5[1m]', calls: 1 },
    ])).toBe('Sonnet 5.5, Haiku 5.5');
  });
});

describe('counts and times', () => {
  it('says "call" for one and separates thousands', () => {
    expect(formatCallCount(1)).toBe('1 call');
    expect(formatCallCount(1234)).toBe(`${(1234).toLocaleString()} calls`);
  });

  it('keeps tenths of a second under a minute, where checks live', () => {
    expect(formatAverageCallTime(7600, 4)).toBe('1.9s');
    expect(formatAverageCallTime(150_000, 1)).toBe('2m 30s');
    expect(formatAverageCallTime(0, 0)).toBe('-');
  });
});

describe('backgroundCallsTitle', () => {
  it('names the agent that reported nothing instead of suffixing the value', () => {
    const title = backgroundCallsTitle(
      totals({ reportedCalls: 0, inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costUsd: null }),
      [{ agent: 'codex', modelId: null, calls: 4 }],
    );
    expect(title).toContain('Codex reported no usage for these calls');
    expect(title).not.toContain('fresh input');
  });

  it('carries the four token types, failures, partial reporting and the average time', () => {
    const title = backgroundCallsTitle(totals({ failedCalls: 1, reportedCalls: 3 }), []);
    expect(title).toContain('1 failed or timed out (still paid for)');
    expect(title).toContain('Usage reported for 3 of them.');
    expect(title).toContain('8k fresh input, 180 output, 400 cache write, 4k cache read.');
    expect(title).toContain('Average 1.9s per call.');
  });
});

describe('backgroundJobTitle', () => {
  it('names the job and its models before the calls text, since the card shows only the value', () => {
    const title = backgroundJobTitle('Task summaries', totals(), [{ agent: 'claude', modelId: 'claude-sonnet-5-5', calls: 4 }]);
    expect(title.startsWith('Task summaries, Sonnet 5.5. 4 calls.')).toBe(true);
  });

  it('names only the job when no model is known', () => {
    expect(backgroundJobTitle('Terminal names', totals(), []).startsWith('Terminal names. 4 calls.')).toBe(true);
  });
});

function job(name: BackgroundCallJob, overrides: Partial<BackgroundCallTotals> = {}): BackgroundJobUsage {
  return { job: name, models: [], ...totals(overrides) };
}

describe('rankBackgroundJobs', () => {
  const unreported = { reportedCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null };
  const byJob = [
    job('condition_check', { costUsd: 0.07, inputTokens: 44000, outputTokens: 900, calls: 21 }),
    job('workflow_step', { costUsd: 0.01, inputTokens: 8000, outputTokens: 180 }),
    job('task_summary', { costUsd: 0.15, inputTokens: 32000, outputTokens: 3000 }),
    job('task_title', { costUsd: 0.02, inputTokens: 2400, outputTokens: 48 }),
    job('terminal_name', { ...unreported, calls: 2 }),
    job('git_draft', { calls: 0, reportedCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }),
  ];

  it('leaves out jobs with no calls and ranks the rest largest first, unreported last', () => {
    expect(rankBackgroundJobs(byJob, 'cost').map((ranked) => ranked.usage.job))
      .toEqual(['task_summary', 'condition_check', 'task_title', 'workflow_step', 'terminal_name']);
  });

  it('re-ranks by the token metric, and carries each value with null for unreported', () => {
    const ranked = rankBackgroundJobs(byJob, 'tokens');
    expect(ranked.map((entry) => entry.usage.job))
      .toEqual(['condition_check', 'task_summary', 'workflow_step', 'task_title', 'terminal_name']);
    expect(ranked[0].value).toBe(44900);
    expect(ranked[ranked.length - 1].value).toBeNull();
  });

  it('breaks a tie by calls, then by the fixed job order', () => {
    const tied = [
      job('task_title', { costUsd: 0.05, calls: 3 }),
      job('workflow_step', { costUsd: 0.05, calls: 3 }),
      job('task_summary', { costUsd: 0.05, calls: 9 }),
    ];
    expect(rankBackgroundJobs(tied, 'cost').map((ranked) => ranked.usage.job))
      .toEqual(['task_summary', 'workflow_step', 'task_title']);
  });

  it('ranks a job that reported zero above one that reported nothing', () => {
    // The null job has more calls, so only the null-last rule can put it second.
    const ranked = rankBackgroundJobs([
      job('terminal_name', { ...unreported, calls: 9 }),
      job('condition_check', { costUsd: 0, calls: 1 }),
    ], 'cost');
    expect(ranked.map((entry) => entry.usage.job)).toEqual(['condition_check', 'terminal_name']);
    expect(ranked[0].value).toBe(0);
    expect(ranked[1].value).toBeNull();
  });

  it('breaks a tie between unreported jobs by calls, then by the fixed job order', () => {
    const ranked = rankBackgroundJobs([
      job('git_draft', { ...unreported, calls: 2 }),
      job('terminal_name', { ...unreported, calls: 2 }),
      job('workflow_step', { ...unreported, calls: 2 }),
      job('task_title', { ...unreported, calls: 5 }),
    ], 'tokens');
    expect(ranked.map((entry) => entry.usage.job))
      .toEqual(['task_title', 'workflow_step', 'terminal_name', 'git_draft']);
    expect(ranked.every((entry) => entry.value === null)).toBe(true);
  });

  it('treats a null cost as unreported in Cost even when calls reported tokens', () => {
    const ranked = rankBackgroundJobs([
      job('task_summary', { costUsd: null, reportedCalls: 4, inputTokens: 900000, calls: 20 }),
      job('task_title', { costUsd: 0.01, calls: 1 }),
    ], 'cost');
    expect(ranked.map((entry) => entry.usage.job)).toEqual(['task_title', 'task_summary']);
    expect(ranked[1].value).toBeNull();
    // The same job has a value, and leads, in Tokens.
    expect(rankBackgroundJobs([
      job('task_summary', { costUsd: null, reportedCalls: 4, inputTokens: 900000, calls: 20 }),
      job('task_title', { costUsd: 0.01, calls: 1 }),
    ], 'tokens')[0].usage.job).toBe('task_summary');
  });
});

describe('legendColumns', () => {
  it('keeps one line while every entry fits', () => {
    expect(legendColumns([140, 130, 150, 130], 650, 20)).toBeNull();
    expect(legendColumns([], 100, 20)).toBeNull();
  });

  it('splits into even columns so no entry sits alone on a row', () => {
    // Four entries that need 610px in 574: three would fit a line, which
    // strands the fourth, so it splits two and two.
    expect(legendColumns([150, 140, 150, 140], 574, 20)).toEqual({ columns: 2, rows: 2 });
    // Six entries that need 865px in 650: three and three.
    expect(legendColumns([130, 120, 135, 135, 120, 135], 650, 20)).toEqual({ columns: 3, rows: 2 });
    for (let count = 2; count <= 7; count += 1) {
      for (let available = 100; available <= 900; available += 37) {
        const step = legendColumns(Array.from({ length: count }, () => 140), available, 20);
        if (!step) continue;
        // Every entry has a cell, no column is empty, and no more columns
        // than fit side by side.
        expect(step.columns * step.rows).toBeGreaterThanOrEqual(count);
        expect((step.columns - 1) * step.rows).toBeLessThan(count);
        expect(step.columns * 140 + (step.columns - 1) * 20).toBeLessThanOrEqual(Math.max(available, 140));
      }
    }
  });

  it('falls back to one column when the widest entry fills the width', () => {
    expect(legendColumns([400, 100, 100], 380, 20)).toEqual({ columns: 1, rows: 3 });
  });
});
