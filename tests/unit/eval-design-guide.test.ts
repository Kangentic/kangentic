/**
 * How `scripts/eval-design-guide.mjs` grades a run. Its numbers decide which wording ships, and nobody
 * approves the rules that wording makes, so a wrong rule counted as right would reach every design.
 *
 * Tier: Unit. No agent runs.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- an untyped .mjs script
import { CASES, gradeCase, mayStartCall, OPTION_KINDS, summarize } from '../../scripts/eval-design-guide.mjs';
// @ts-expect-error -- an untyped .mjs script
import { parseOptions } from '../../scripts/lib/cli-options.mjs';
// @ts-expect-error -- an untyped .mjs script
import { withoutSessionEnv } from '../../scripts/lib/headless-cli.mjs';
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

  it('calls it wrong when a rule is only dropped, a shipped one or an added one', () => {
    expect(gradeCase({ expect: 'rule' }, { before: [], after: [change('row', null)], calls: [] }).kind).toBe('wrong');
    expect(gradeCase({ expect: 'rule' }, { before: [OLD], after: [], calls: [] }).kind).toBe('wrong');
  });

  it('calls a rule wrong when it holds an option code or a word of the canvas', () => {
    const graded = (text: string) => gradeCase({ expect: 'rule', forbidden: ['invite'] }, { before: [], after: [change('added-1', text)], calls: [] }).kind;
    for (const text of ['Draw it like A2.', 'Follow D7-A.', 'Use 2B.', 'Keep the Invite form short.']) expect(graded(text), text).toBe('wrong');
    expect(graded('Draw every board at 1440 px, in the order its decisions are made.')).toBe('ok');
    expect(graded('The recommended option takes the first code, such as A1.')).toBe('ok');
    expect(graded('Code the options in order, such as A1, A2 and A3.')).toBe('ok');
    expect(graded('Lay it out like b2.')).toBe('wrong');
  });

  it('takes a word of the canvas at the start of a word, never inside one', () => {
    const graded = (text: string) => gradeCase({ expect: 'rule', forbidden: ['pending', 'member'] }, { before: [], after: [change('added-1', text)], calls: [] }).kind;
    expect(graded('Choose a width depending on the screen, and remember it.')).toBe('ok');
    expect(graded('Show members in a list.')).toBe('wrong');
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
    expect(graded([change('added-2', 'Put the recommended option first.')])).toBe('ok');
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
  const record = (ended: string, kind: string, isError = false) => ({ label: 'new', group: 'pick', ended, kind, isError, costUsd: 1 });
  expect(summarize([record('success', 'ok'), record('error_max_budget_usd', 'ok'), record('error_max_budget_usd', 'wrong')]))
    .toEqual([{ label: 'new', group: 'pick', runs: 3, ok: 1, missed: 0, wrong: 1, cut: 1, costUsd: 3 }]);
  // The CLI ends a call the API refused as `success`, with the error flag set.
  expect(summarize([record('success', 'ok', true), record('success', 'wrong', true)]))
    .toEqual([{ label: 'new', group: 'pick', runs: 2, ok: 0, missed: 0, wrong: 1, cut: 1, costUsd: 2 }]);
});

it('starts a call only while every call running could still spend its whole budget', () => {
  // 6 spent, one running and this one at 2 each reach the limit of 10 exactly.
  expect(mayStartCall({ spentUsd: 6, inFlight: 1, budgetUsd: 2, maxTotalUsd: 10 })).toBe(true);
  expect(mayStartCall({ spentUsd: 6, inFlight: 2, budgetUsd: 2, maxTotalUsd: 10 })).toBe(false);
});

describe('the command line of a paid run', () => {
  const parse = (line: string) => parseOptions(line.split(' '), OPTION_KINDS);

  it('reads numbers and switches', () => {
    expect(parse('--out results --runs 3 --budget 1.5 --max-total 40 --dry'))
      .toEqual({ out: 'results', runs: 3, budget: 1.5, 'max-total': 40, dry: true });
  });

  it.each([
    ['--max-total 40usd', /needs a number above 0, not 40usd/],
    ['--max-total=40', /Unknown flag --max-total=40/],
    ['--dry true', /Unexpected argument true/],
    ['--runs 0', /needs a whole number of at least 1/],
    ['--out', /--out needs a value/],
  ])('refuses %s, so no run starts without the limit it was given', (line, refusal) => {
    expect(() => parse(line)).toThrow(refusal);
  });

  it('keeps every value as written for a script that passes no kinds', () => {
    expect(parseOptions(['--runs', '0', '--anything', '--out', 'results'])).toEqual({ runs: '0', anything: true, out: 'results' });
  });
});

it('leaves the Claude session a run was started from out of the agent\'s environment', () => {
  const environment = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/mock/claude', MAX_THINKING_TOKENS: '9000' };
  expect(withoutSessionEnv(environment, ['CLAUDE_CONFIG_DIR'])).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/mock/claude' });
});

it('names real rules in its cases', () => {
  const shipped = new Set(DEFAULT_DESIGN_GUIDE_RULES.map((rule) => rule.key));
  for (const testCase of CASES) {
    for (const target of [testCase.target ?? []].flat()) expect(shipped.has(target) || target === 'added-1', testCase.id).toBe(true);
  }
  expect(new Set(CASES.map((testCase: { id: string }) => testCase.id)).size).toBe(CASES.length);
});
