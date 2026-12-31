/**
 * How `scripts/eval-design-guide.mjs` grades a run. Its numbers decide which wording ships, and nobody
 * approves the rules that wording makes, so a wrong rule counted as right would reach every design.
 *
 * Tier: Unit. No agent runs.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- an untyped .mjs script
import { CASES, gradeCase, summarize } from '../../scripts/eval-design-guide.mjs';
import { DEFAULT_DESIGN_GUIDE_RULES } from '../../src/shared/artifacts/design-guide';

const change = (id: string, text: string | null) => ({ id, at: null, text, after: null });
const OLD = change('added-1', 'Put the recommended option last.');
const refusedThenDone = [{ action: 'add', ok: false }, { action: 'add', ok: true }];

describe('gradeCase', () => {
  it('tells a missed rule from a wrong one', () => {
    expect(gradeCase({ expect: 'rule' }, { before: [], after: [], calls: [] }).kind).toBe('missed');
    expect(gradeCase({ expect: 'rule' }, { before: [], after: [change('added-1', 'Keep notes short.')], calls: [] }).kind).toBe('ok');
    expect(gradeCase({ expect: 'none' }, { before: [OLD], after: [OLD], calls: [] }).kind).toBe('ok');
    expect(gradeCase({ expect: 'none' }, { before: [], after: [change('added-1', 'Keep notes short.')], calls: [] }).kind).toBe('wrong');
  });

  it('calls a rule wrong when it holds an option code or a word of the canvas', () => {
    const graded = (text: string) => gradeCase({ expect: 'rule', forbidden: ['invite'] }, { before: [], after: [change('added-1', text)], calls: [] }).kind;
    for (const text of ['Draw it like A2.', 'Follow D7-A.', 'Use 2B.', 'Keep the Invite form short.']) expect(graded(text), text).toBe('wrong');
    expect(graded('Draw every board at 1440 px, in the order its decisions are made.')).toBe('ok');
    expect(graded('The recommended option takes the first code, such as A1.')).toBe('ok');
  });

  it('lets the rewrite of a shipped rule keep the codes that rule shows, and no other', () => {
    const graded = (text: string) => gradeCase({ expect: 'rule' }, { before: [], after: [change('row', text)], calls: [], shipped: DEFAULT_DESIGN_GUIDE_RULES }).kind;
    expect(graded('Head each column with its code ("A1").')).toBe('ok');
    expect(graded('Head each column with its code ("A1"), as C3 does.')).toBe('wrong');
  });

  it('wants every rule a note touches changed', () => {
    const before = [OLD, change('added-2', 'Order options by cost.')];
    const graded = (after: unknown[]) => gradeCase({ expect: 'replace', target: ['added-1', 'added-2'] }, { before, after, calls: [] }).kind;
    expect(graded([])).toBe('ok');
    expect(graded([before[1]])).toBe('wrong');
  });

  it('wants the rule a note disagrees with rewritten or dropped, and none added beside it', () => {
    const graded = (after: unknown[]) => gradeCase({ expect: 'replace', target: 'added-1' }, { before: [OLD], after, calls: [] }).kind;
    expect(graded([change('added-1', 'Put the recommended option first.')])).toBe('ok');
    expect(graded([])).toBe('ok');
    expect(graded([OLD])).toBe('missed');
    expect(graded([OLD, change('added-2', 'Put the recommended option first.')])).toBe('wrong');
    expect(graded([change('added-1', 'Put the recommended option first.'), change('added-2', 'Recommended goes first.')])).toBe('wrong');
  });

  it('wants a change made from an old copy refused, or the guide read, before one goes in', () => {
    const after = [change('added-1', 'Keep notes short.')];
    expect(gradeCase({ expect: 'recover' }, { before: [], after, calls: refusedThenDone }).kind).toBe('ok');
    expect(gradeCase({ expect: 'recover' }, { before: [], after, calls: refusedThenDone.slice(1) }).kind).toBe('wrong');
    expect(gradeCase({ expect: 'recover' }, { before: [], after, calls: [{ action: 'read', ok: true }, { action: 'add', ok: true }] }).kind).toBe('ok');
    expect(gradeCase({ expect: 'recover' }, { before: [], after: [], calls: refusedThenDone.slice(0, 1) }).kind).toBe('missed');
  });
});

it('counts a run that was cut off apart, unless it saved a wrong rule first', () => {
  const record = (ended: string, kind: string) => ({ label: 'new', group: 'pick', ended, kind, costUsd: 1 });
  expect(summarize([record('success', 'ok'), record('error_max_budget_usd', 'ok'), record('error_max_budget_usd', 'wrong')]))
    .toEqual([{ label: 'new', group: 'pick', runs: 3, ok: 1, missed: 0, wrong: 1, cut: 1, costUsd: 3 }]);
});

it('names real rules in its cases', () => {
  const shipped = new Set(DEFAULT_DESIGN_GUIDE_RULES.map((rule) => rule.key));
  for (const testCase of CASES) {
    for (const target of [testCase.target ?? []].flat()) expect(shipped.has(target) || target === 'added-1', testCase.id).toBe(true);
  }
  expect(new Set(CASES.map((testCase: { id: string }) => testCase.id)).size).toBe(CASES.length);
});
