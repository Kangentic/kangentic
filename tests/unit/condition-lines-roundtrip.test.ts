/**
 * The Condition list's two converters (#1303): `linesFromDraft` opens a saved
 * Condition as lines, `filterFromLines` and the Evaluation read them back. A
 * Without line that failed to round trip would save a row that runs for tasks
 * it was written to skip.
 */
import { describe, it, expect } from 'vitest';
import {
  filterFromLines,
  hasConditionLine,
  linesFromDraft,
} from '../../src/renderer/components/dialogs/board-manager/ConditionList';
import type { AutomationTaskFilter } from '../../src/shared/types';

const FULL_FILTER: AutomationTaskFilter = {
  priorities: { with: [2], without: [0, 1] },
  labels: { with: ['bug'], without: ['wip', 'blocked'] },
};

describe('linesFromDraft and filterFromLines', () => {
  it('opens a filter with With and Without lines of both kinds, plus an Evaluation, in canonical order', () => {
    const lines = linesFromDraft({ filter: FULL_FILTER, condition: 'The task is small' });

    expect(lines.entries.map((entry) => `${entry.kind}:${entry.mode}`)).toEqual([
      'priority:with',
      'priority:without',
      'labels:with',
      'labels:without',
      'evaluation:with',
    ]);
    expect(lines.priorities).toEqual({ with: [2], without: [0, 1] });
    expect(lines.labels).toEqual({ with: ['bug'], without: ['wip', 'blocked'] });
    expect(lines.evaluation).toBe('The task is small');
  });

  it('reads the same filter back out of the lines', () => {
    const lines = linesFromDraft({ filter: FULL_FILTER, condition: 'The task is small' });

    expect(filterFromLines(lines, true)).toEqual(FULL_FILTER);
    expect(hasConditionLine(lines, 'evaluation')).toBe(true);
  });

  it('opens a Without-only kind as one Without line, with no With line', () => {
    const lines = linesFromDraft({
      filter: { priorities: { with: [], without: [3] }, labels: { with: [], without: [] } },
      condition: null,
    });

    expect(lines.entries.map((entry) => `${entry.kind}:${entry.mode}`)).toEqual(['priority:without']);
    expect(hasConditionLine(lines, 'priority', 'with')).toBe(false);
    expect(hasConditionLine(lines, 'priority', 'without')).toBe(true);
    expect(filterFromLines(lines, true)).toEqual({
      priorities: { with: [], without: [3] },
      labels: { with: [], without: [] },
    });
  });

  it('has no lines for no Condition, and an Evaluation alone leaves the filter null', () => {
    expect(linesFromDraft({ filter: null, condition: null }).entries).toEqual([]);
    expect(filterFromLines(linesFromDraft({ filter: null, condition: null }), true)).toBeNull();

    const evaluationOnly = linesFromDraft({ filter: null, condition: 'Only on weekdays' });
    expect(evaluationOnly.entries.map((entry) => entry.kind)).toEqual(['evaluation']);
    expect(filterFromLines(evaluationOnly, true)).toBeNull();
  });

  it('drops the filter while the Condition is switched off', () => {
    const lines = linesFromDraft({ filter: FULL_FILTER, condition: null });
    expect(filterFromLines(lines, false)).toBeNull();
  });

  it('keeps a kind\'s list while a line is removed but writes only the lines that remain', () => {
    const lines = linesFromDraft({ filter: FULL_FILTER, condition: null });
    const withoutLabelsWithout = {
      ...lines,
      entries: lines.entries.filter((entry) => !(entry.kind === 'labels' && entry.mode === 'without')),
    };

    expect(filterFromLines(withoutLabelsWithout, true)).toEqual({
      priorities: { with: [2], without: [0, 1] },
      labels: { with: ['bug'], without: [] },
    });
  });
});
