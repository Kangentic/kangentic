/**
 * The owner's design guide changes on top of the default (#1510): how they layer, how an edited text
 * becomes changes, and how a full copy saved by an earlier release becomes changes.
 *
 * What a user loses if these go: a rule they learned vanishing with an app update, a default update
 * they never get, or an agent's new rule overwritten by a Save in Settings.
 *
 * Tier: Unit.
 */
import { describe, expect, it } from 'vitest';
import {
  applyGuideChanges,
  guideChangesFromText,
  guideDiff,
  mergeGuideEdit,
  settledGuideChanges,
  storedGuideChanges,
  withGuideRule,
  withoutGuideChange,
} from '../../src/shared/artifacts/design-guide-changes';
import { DEFAULT_DESIGN_GUIDE, DEFAULT_DESIGN_GUIDE_RULES, type DesignGuideRule } from '../../src/shared/artifacts/design-guide';
import { changesInSavedGuide, migrateLegacyDesignGuide } from '../../src/main/config/legacy-design-guide';
import { SHIPPED_DESIGN_GUIDES } from '../../src/main/config/shipped-design-guides';
import type { ArtifactsConfig, DesignGuideChange } from '../../src/shared/types';

const RULES: readonly DesignGuideRule[] = [
  { key: 'boards', text: 'Put one decision on each board.' },
  { key: 'codes', text: 'Give every option a code the owner can answer with.' },
  { key: 'wells', text: 'Write two short sentences under each heading.' },
];
const EARLIER = '2026-12-01T10:00:00.000Z';
const NOW = '2026-12-21T10:00:00.000Z';
const REWORDED = 'Write one short sentence under each heading.';
const ADDED = 'Recommended option goes first after Current.';

const paragraphs = (...texts: string[]): string => texts.join('\n\n');
const change = (id: string, text: string | null, after: string | null, at: string | null = EARLIER): DesignGuideChange => ({ id, at, text, after });

describe('changes on top of the default', () => {
  it('replaces, drops and adds rules in place', () => {
    const changes = [change('boards', null, null), change('wells', REWORDED, 'codes'), change('added-1', ADDED, 'codes')];
    expect(applyGuideChanges(RULES, changes)).toBe(paragraphs(RULES[1].text, ADDED, REWORDED));
    expect(applyGuideChanges(RULES, [])).toBe(paragraphs(...RULES.map((rule) => rule.text)));
  });

  it('keeps the owner\'s wording when a new default rewords the same rule, and takes its other changes', () => {
    const next = [RULES[0], { key: 'codes', text: 'Codes are A1, A2.' }, { key: 'wells', text: 'Write three sentences.' }];
    expect(applyGuideChanges(next, [change('wells', REWORDED, 'codes')])).toBe(paragraphs(RULES[0].text, 'Codes are A1, A2.', REWORDED));
  });

  it('keeps a rewording of a rule the new default removed, and forgets a drop of it', () => {
    const next = RULES.slice(0, 2);
    expect(applyGuideChanges(next, [change('wells', REWORDED, 'codes')])).toBe(paragraphs(RULES[0].text, RULES[1].text, REWORDED));
    expect(settledGuideChanges(next, [change('wells', null, 'codes')])).toEqual([]);
  });

  it('puts an added rule last when the rule it followed is gone', () => {
    expect(applyGuideChanges(RULES, [change('added-1', ADDED, 'gone')])).toBe(paragraphs(...RULES.map((rule) => rule.text), ADDED));
  });

  it('stops listing a change once the default says the same, whether it was reworded or added', () => {
    const next = [RULES[0], RULES[1], { key: 'wells', text: REWORDED }, { key: 'order', text: ADDED }];
    const changes = [change('wells', REWORDED, 'codes'), change('added-1', ADDED, 'wells')];
    expect(settledGuideChanges(next, changes)).toEqual([]);
    expect(applyGuideChanges(next, changes)).toBe(paragraphs(...next.map((rule) => rule.text)));
  });

  it('lists each change with the rule ahead of it, in guide order', () => {
    const changes = [change('added-1', ADDED, 'boards'), change('wells', REWORDED, 'codes', null), change('boards', null, null)];
    expect(guideDiff(RULES, changes)).toEqual([
      { id: 'boards', at: EARLIER, context: null, removed: RULES[0].text, added: null },
      { id: 'added-1', at: EARLIER, context: null, removed: null, added: ADDED },
      { id: 'wells', at: null, context: RULES[1].text, removed: RULES[2].text, added: REWORDED },
    ]);
  });

  it('leaves out a stored entry a hand edit broke', () => {
    const good = change('wells', REWORDED, 'codes');
    expect(storedGuideChanges({ designGuideChanges: [good, { id: 4 }, null] } as unknown as ArtifactsConfig)).toEqual([good]);
    expect(storedGuideChanges({ designGuideChanges: 'text' } as unknown as ArtifactsConfig)).toEqual([]);
  });
});

describe('a guide edited as one text', () => {
  it('lists one change per edited paragraph, and leaves the age of the ones it did not touch', () => {
    const previous = [change('wells', REWORDED, 'codes')];
    const text = paragraphs(RULES[0].text, 'Give every option a short code the owner can answer with.', REWORDED, ADDED);
    const changes = guideChangesFromText(RULES, text, previous, NOW);
    expect(changes).toEqual([
      change('codes', 'Give every option a short code the owner can answer with.', 'boards', NOW),
      change('wells', REWORDED, 'codes', EARLIER),
      change('added-1', ADDED, 'wells', NOW),
    ]);
    expect(applyGuideChanges(RULES, changes)).toBe(text);
  });

  it('reads a paragraph taken out as a drop, and the default typed back as no change', () => {
    const dropped = guideChangesFromText(RULES, paragraphs(RULES[0].text, RULES[2].text), [], NOW);
    expect(dropped).toEqual([change('codes', null, 'boards', NOW)]);
    expect(guideChangesFromText(RULES, paragraphs(...RULES.map((rule) => rule.text)), dropped, NOW)).toEqual([]);
  });

  it('is the default when blank, and reads Windows line endings', () => {
    expect(guideChangesFromText(RULES, ' \n ', [change('wells', REWORDED, 'codes')], NOW)).toEqual([]);
    expect(guideChangesFromText(RULES, RULES.map((rule) => rule.text).join('\r\n\r\n'), [], NOW)).toEqual([]);
  });

  it('keeps a rule an agent added while the dialog was open', () => {
    const opened = applyGuideChanges(RULES, []);
    const current = applyGuideChanges(RULES, withGuideRule(RULES, [], null, ADDED, NOW));
    const edited = paragraphs(RULES[0].text, RULES[1].text, REWORDED);
    expect(mergeGuideEdit(current, opened, edited)).toBe(paragraphs(RULES[0].text, RULES[1].text, REWORDED, ADDED));
  });
});

describe('one change at a time', () => {
  it('adds at the end, replaces and drops, and takes each back', () => {
    const added = withGuideRule(RULES, [], null, ADDED, NOW);
    expect(added).toEqual([change('added-1', ADDED, 'wells', NOW)]);
    const both = withGuideRule(RULES, added, 'wells', REWORDED, NOW);
    expect(applyGuideChanges(RULES, both)).toBe(paragraphs(RULES[0].text, RULES[1].text, REWORDED, ADDED));
    expect(withoutGuideChange(RULES, both, 'wells')).toEqual(added);
    // A rule the owner added goes for good, with no drop left behind.
    expect(withGuideRule(RULES, added, 'added-1', null, NOW)).toEqual([]);
  });
});

describe('a guide an earlier release saved as one full copy', () => {
  const LEARNED = 'Never draw a phone frame around a screen.';

  it.each(SHIPPED_DESIGN_GUIDES.map((rules, index) => ({ rules, index })))('keeps only what the owner changed of shipped guide $index', ({ rules }) => {
    const copy = paragraphs(...rules.map((rule) => rule.text), LEARNED);
    const changes = changesInSavedGuide(copy);
    expect(changes).toEqual([expect.objectContaining({ text: LEARNED, at: null })]);
    const guide = applyGuideChanges(DEFAULT_DESIGN_GUIDE_RULES, changes);
    expect(guide).toContain(LEARNED);
    // Every rule the default gained since is there.
    for (const rule of DEFAULT_DESIGN_GUIDE_RULES) expect(guide).toContain(rule.text);
  });

  it('is no change for an unedited copy, and the old key goes', () => {
    const artifacts: Record<string, unknown> = { designGuide: paragraphs(...SHIPPED_DESIGN_GUIDES[0].map((rule) => rule.text)), onDone: 'keep' };
    expect(migrateLegacyDesignGuide(artifacts)).toBe(true);
    expect(artifacts).toEqual({ onDone: 'keep' });
    expect(migrateLegacyDesignGuide(artifacts)).toBe(false);
  });

  it.each([['null', null], ['a string', 'text'], ['an object', { id: 'x' }]])('still becomes changes beside a changes entry that is %s', (_label, broken) => {
    const artifacts: Record<string, unknown> = { designGuide: `${DEFAULT_DESIGN_GUIDE}\n\n${LEARNED}`, designGuideChanges: broken };
    expect(migrateLegacyDesignGuide(artifacts)).toBe(true);
    expect(artifacts).toEqual({ designGuideChanges: [expect.objectContaining({ text: LEARNED })] });
  });

  it.each([['blank', '  \n '], ['not text', 42]])('removes a copy that is %s and leaves no changes', (_label, copy) => {
    const artifacts: Record<string, unknown> = { designGuide: copy, onDone: 'keep' };
    expect(migrateLegacyDesignGuide(artifacts)).toBe(true);
    expect(artifacts).toEqual({ onDone: 'keep' });
  });

  it('never replaces changes already stored', () => {
    const stored = [change('added-1', ADDED, 'purpose')];
    const artifacts: Record<string, unknown> = { designGuide: `${DEFAULT_DESIGN_GUIDE}\n\n${LEARNED}`, designGuideChanges: stored };
    migrateLegacyDesignGuide(artifacts);
    expect(artifacts).toEqual({ designGuideChanges: stored });
  });
});
