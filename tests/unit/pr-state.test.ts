import { describe, it, expect } from 'vitest';
import { Ban, CircleCheck, CircleX, Clock } from 'lucide-react';
import { prStatePresentation, prPillPresentation, prCardPresentation, prMergeReadinessTooltip } from '../../src/renderer/lib/pr-state';
import { PR_MERGE_READINESS_VALUES } from '../../src/shared/types';
import type { PRMergeReadiness, PRState } from '../../src/shared/types';

describe('prStatePresentation', () => {
  describe('named states - label strings', () => {
    it('open state returns label "open"', () => {
      const result = prStatePresentation('open');
      expect(result.label).toBe('open');
    });

    it('draft state returns label "draft"', () => {
      const result = prStatePresentation('draft');
      expect(result.label).toBe('draft');
    });

    it('merged state returns label "merged"', () => {
      const result = prStatePresentation('merged');
      expect(result.label).toBe('merged');
    });

    it('closed state returns label "closed"', () => {
      const result = prStatePresentation('closed');
      expect(result.label).toBe('closed');
    });
  });

  describe('named states - badgeClass hue tokens', () => {
    it('open state badgeClass includes emerald (green hue)', () => {
      const result = prStatePresentation('open');
      expect(result.badgeClass).toContain('emerald');
      expect(result.badgeClass.length).toBeGreaterThan(0);
    });

    it('draft state badgeClass includes fg-muted (gray/muted hue)', () => {
      const result = prStatePresentation('draft');
      expect(result.badgeClass).toContain('fg-muted');
      expect(result.badgeClass.length).toBeGreaterThan(0);
    });

    it('merged state badgeClass includes purple', () => {
      const result = prStatePresentation('merged');
      expect(result.badgeClass).toContain('purple');
      expect(result.badgeClass.length).toBeGreaterThan(0);
    });

    it('closed state badgeClass is the neutral grey, never the red of a PR that needs fixing', () => {
      const result = prStatePresentation('closed');
      expect(result.badgeClass).toContain('fg-muted');
      expect(result.badgeClass).not.toContain('red');
    });
  });

  describe('named states - exact return values', () => {
    it('open returns the exact expected object', () => {
      expect(prStatePresentation('open')).toEqual({
        label: 'open',
        badgeClass: 'bg-emerald-400/10 text-emerald-400 ring-1 ring-emerald-400/20',
      });
    });

    it('draft returns the exact expected object', () => {
      expect(prStatePresentation('draft')).toEqual({
        label: 'draft',
        badgeClass: 'bg-surface-hover/50 text-fg-muted ring-1 ring-fg-muted/20',
      });
    });

    it('merged returns the exact expected object', () => {
      expect(prStatePresentation('merged')).toEqual({
        label: 'merged',
        badgeClass: 'bg-purple-400/10 text-purple-400 ring-1 ring-purple-400/20',
      });
    });

    it('closed returns the exact expected object', () => {
      expect(prStatePresentation('closed')).toEqual({
        label: 'closed',
        badgeClass: 'bg-surface-hover/50 text-fg-muted ring-1 ring-fg-muted/20',
      });
    });
  });

  describe('null / undefined / unknown - no-badge contract', () => {
    it('null returns empty label and empty badgeClass', () => {
      expect(prStatePresentation(null)).toEqual({ label: '', badgeClass: '' });
    });

    it('undefined returns empty label and empty badgeClass', () => {
      expect(prStatePresentation(undefined)).toEqual({ label: '', badgeClass: '' });
    });

    it('an arbitrary out-of-union string returns empty label and empty badgeClass', () => {
      // Cast to satisfy the type checker while exercising the default branch.
      expect(prStatePresentation('unknown-state' as PRState)).toEqual({ label: '', badgeClass: '' });
    });
  });

  describe('return shape invariants across all named states', () => {
    const allNamedStates: PRState[] = ['open', 'draft', 'merged', 'closed'];

    for (const state of allNamedStates) {
      it(`${state} result has exactly the keys "label" and "badgeClass"`, () => {
        const result = prStatePresentation(state);
        const resultKeys = Object.keys(result).sort();
        expect(resultKeys).toEqual(['badgeClass', 'label']);
      });
    }

    it('every named state returns a non-empty label and non-empty badgeClass', () => {
      for (const state of allNamedStates) {
        const result = prStatePresentation(state);
        expect(result.label.length, `label for "${state}" should be non-empty`).toBeGreaterThan(0);
        expect(result.badgeClass.length, `badgeClass for "${state}" should be non-empty`).toBeGreaterThan(0);
      }
    });
  });
});

/**
 * Merge readiness folds into the OPEN chip and nowhere else. The decisions
 * pinned here: `ready` keeps the open hue (one hue per card, and the promise
 * is the same green), `failing` and `conflicts` are red (an agent can fix
 * both; closed is grey so it cannot be mistaken for them), `blocked` is amber,
 * an undetermined or pending verdict keeps plain `open`, and a stale verdict on
 * a non-open PR is ignored outright.
 */
describe('prStatePresentation with merge readiness', () => {
  // Derived from the runtime list, not retyped, so a value added to
  // `PRMergeReadiness` reaches the loops below without anyone remembering to
  // extend a literal. Those loops assert shape and the ignore-on-non-open rule,
  // which a `default:` fallthrough satisfies, so they exercise a new value
  // rather than judge it; the last test in this block is what judges it.
  const EVERY_READINESS: Array<PRMergeReadiness | null | undefined> = [
    ...PR_MERGE_READINESS_VALUES, null, undefined,
  ];

  it('open + ready keeps the open hue and relabels the chip', () => {
    expect(prStatePresentation('open', 'ready')).toEqual({
      label: 'ready',
      badgeClass: 'bg-emerald-400/10 text-emerald-400 ring-1 ring-emerald-400/20',
    });
    expect(prStatePresentation('open', 'ready').badgeClass).toBe(prStatePresentation('open').badgeClass);
  });

  it('open + blocked is amber', () => {
    expect(prStatePresentation('open', 'blocked')).toEqual({
      label: 'blocked',
      badgeClass: 'bg-amber-400/10 text-amber-400 ring-1 ring-amber-400/20',
    });
  });

  it.each([['failing', 'checks failing'], ['conflicting', 'conflicts']] as Array<[PRMergeReadiness, string]>)(
    'open + %s is red, the hue closed no longer uses',
    (readiness, label) => {
      expect(prStatePresentation('open', readiness)).toEqual({
        label,
        badgeClass: 'bg-red-400/10 text-red-400 ring-1 ring-red-400/20',
      });
      expect(prStatePresentation('closed').badgeClass).not.toBe(prStatePresentation('open', readiness).badgeClass);
    },
  );

  it.each(['queued', 'running'] as PRMergeReadiness[])(
    'open + %s is sky, distinct from every pass / fail hue and from draft grey',
    (readiness) => {
      const result = prStatePresentation('open', readiness);
      expect(result).toEqual({ label: readiness, badgeClass: 'bg-sky-400/10 text-sky-400 ring-1 ring-sky-400/20' });
      for (const hue of ['emerald', 'amber', 'orange', 'red', 'purple', 'fg-muted']) {
        expect(result.badgeClass, hue).not.toContain(hue);
      }
    },
  );

  it.each([['unknown'], [null], [undefined]] as Array<[PRMergeReadiness | null | undefined]>)(
    'open + %s is byte-identical to the one-argument open chip',
    (readiness) => {
      expect(prStatePresentation('open', readiness)).toEqual(prStatePresentation('open'));
    },
  );

  it.each(['draft', 'merged', 'closed'] as PRState[])('%s ignores every readiness value', (state) => {
    for (const readiness of EVERY_READINESS) {
      expect(prStatePresentation(state, readiness), `${state} + ${String(readiness)}`).toEqual(prStatePresentation(state));
    }
  });

  it('an unlinked state renders no badge whatever the readiness says', () => {
    for (const readiness of EVERY_READINESS) {
      expect(prStatePresentation(null, readiness)).toEqual({ label: '', badgeClass: '' });
      expect(prStatePresentation(undefined, readiness)).toEqual({ label: '', badgeClass: '' });
    }
  });

  it('keeps the exact label + badgeClass key shape for every open verdict', () => {
    for (const readiness of EVERY_READINESS) {
      expect(Object.keys(prStatePresentation('open', readiness)).sort()).toEqual(['badgeClass', 'label']);
    }
  });

  /**
   * The guard for a widened union, and the reason the list above is derived.
   * Both switches in `pr-state.ts` end in `default:`, so a value added to
   * `PRMergeReadiness` and not handled there compiles clean, renders as the
   * plain `open` chip, and carries no tooltip - a chip word that never lights
   * up, with nothing mechanical to notice. Every verdict the union declares
   * must therefore look different from bare `open` and name itself in a
   * tooltip. `unknown` is the one deliberate pass-through: the platform was
   * asked and has no verdict, which IS the plain open chip.
   */
  it('gives every declared verdict but `unknown` its own chip and tooltip', () => {
    const plainOpen = prStatePresentation('open');
    for (const readiness of PR_MERGE_READINESS_VALUES) {
      if (readiness === 'unknown') continue;
      expect(prStatePresentation('open', readiness), `chip for ${readiness}`).not.toEqual(plainOpen);
      expect(prMergeReadinessTooltip('open', readiness), `tooltip for ${readiness}`).toBeTruthy();
    }
  });
});

describe('prMergeReadinessTooltip', () => {
  it.each(['ready', 'failing', 'blocked', 'conflicting', 'queued', 'running'] as PRMergeReadiness[])(
    'names the caveat for an open PR judged %s',
    (readiness) => {
      const tooltip = prMergeReadinessTooltip('open', readiness);
      expect(tooltip).toContain('last PR refresh');
    },
  );

  it('tells queued and running apart', () => {
    expect(prMergeReadinessTooltip('open', 'queued')).toContain('queued');
    expect(prMergeReadinessTooltip('open', 'running')).toContain('running');
    expect(prMergeReadinessTooltip('open', 'queued')).not.toBe(prMergeReadinessTooltip('open', 'running'));
  });

  it('says nothing while the verdict is pending or unjudged', () => {
    expect(prMergeReadinessTooltip('open', 'unknown')).toBeUndefined();
    expect(prMergeReadinessTooltip('open', null)).toBeUndefined();
    expect(prMergeReadinessTooltip('open', undefined)).toBeUndefined();
  });

  it('says nothing for a non-open PR even with a stale verdict', () => {
    for (const state of ['draft', 'merged', 'closed', null, undefined] as Array<PRState | null | undefined>) {
      expect(prMergeReadinessTooltip(state, 'ready'), String(state)).toBeUndefined();
    }
  });
});

/**
 * The compact pill carries no state word, so its glyph and tint must tell
 * every state apart on their own: two states may share a glyph only if their
 * tint differs, and vice versa. Only checks in flight pulse.
 */
describe('prPillPresentation', () => {
  const OPEN_VERDICTS = PR_MERGE_READINESS_VALUES.filter((readiness) => readiness !== 'unknown');

  it('gives every open verdict and every other state its own glyph and tint pair', () => {
    const looks = new Map<string, string>();
    const cases: Array<[string, PRState, PRMergeReadiness | null]> = [
      ...OPEN_VERDICTS.map((readiness): [string, PRState, PRMergeReadiness] => [`open/${readiness}`, 'open', readiness]),
      ['draft', 'draft', null],
      ['merged', 'merged', null],
      ['closed', 'closed', null],
    ];
    const glyphIds = new Map<object, number>();
    for (const [name, state, readiness] of cases) {
      const { glyph, toneClass } = prPillPresentation(state, readiness);
      if (!glyphIds.has(glyph)) glyphIds.set(glyph, glyphIds.size);
      looks.set(name, `${glyphIds.get(glyph)}|${toneClass}`);
    }
    // ready and queued/running pairs are the deliberate shares: ready is the
    // open green, and queued and running are one "not done yet" look.
    expect(looks.get('open/queued')).toBe(looks.get('open/running'));
    const distinct = new Set(
      [...looks.entries()].filter(([name]) => name !== 'open/running').map(([, look]) => look),
    );
    expect(distinct.size).toBe(looks.size - 1);
  });

  it('pulses only while checks are queued or running', () => {
    for (const readiness of PR_MERGE_READINESS_VALUES) {
      expect(prPillPresentation('open', readiness).pulse, readiness).toBe(readiness === 'queued' || readiness === 'running');
    }
    for (const state of ['draft', 'merged', 'closed'] as PRState[]) {
      expect(prPillPresentation(state, 'running').pulse, state).toBe(false);
    }
  });

  it('draws the conflict glyph only for a conflict, and the neutral pill for an unknown state', () => {
    expect(prPillPresentation('open', 'conflicting').glyph).not.toBe(prPillPresentation('open', 'failing').glyph);
    expect(prPillPresentation('open', 'failing').toneClass).toBe(prPillPresentation('open', 'conflicting').toneClass);
    expect(prPillPresentation(null).toneClass).toBe(prPillPresentation('closed').toneClass);
  });
});

/**
 * The board card's pill (#1330) says the state with an icon after the number
 * and a word when it fits. Without the word, the only states that may look
 * alike are the two pairs the design chose to share: a failed check and a
 * conflict (red X, an agent can fix both) and queued and running (one still
 * clock). The word tells every state apart.
 */
describe('prCardPresentation', () => {
  const OPEN_VERDICTS = PR_MERGE_READINESS_VALUES.filter((readiness) => readiness !== 'unknown');
  const CASES: Array<[string, PRState, PRMergeReadiness | null]> = [
    ...OPEN_VERDICTS.map((readiness): [string, PRState, PRMergeReadiness] => [`open/${readiness}`, 'open', readiness]),
    ['open', 'open', null],
    ['draft', 'draft', null],
    ['merged', 'merged', null],
    ['closed', 'closed', null],
  ];

  it('gives every state its own word, one word each', () => {
    const words = CASES.map(([, state, readiness]) => prCardPresentation(state, readiness).word);
    for (const word of words) expect(word).toMatch(/^\S+$/);
    expect(new Set(words).size).toBe(words.length);
  });

  it('without the word, shares a look only between failing and conflicts, and queued and running', () => {
    const iconIds = new Map<object | null, number>();
    const looks = new Map<string, string>();
    for (const [name, state, readiness] of CASES) {
      const { glyph, toneClass, stateIcon } = prCardPresentation(state, readiness);
      for (const icon of [glyph, stateIcon]) if (!iconIds.has(icon)) iconIds.set(icon, iconIds.size);
      looks.set(name, `${iconIds.get(glyph)}|${iconIds.get(stateIcon)}|${toneClass}`);
    }
    expect(looks.get('open/conflicting')).toBe(looks.get('open/failing'));
    expect(looks.get('open/running')).toBe(looks.get('open/queued'));
    const distinct = new Set([...looks.entries()]
      .filter(([name]) => name !== 'open/conflicting' && name !== 'open/running')
      .map(([, look]) => look));
    expect(distinct.size).toBe(looks.size - 2);
  });

  it('keeps the PR glyph for a conflict, where the Monitor pill swaps it', () => {
    expect(prCardPresentation('open', 'conflicting').glyph).toBe(prCardPresentation('open', 'failing').glyph);
    expect(prPillPresentation('open', 'conflicting').glyph).not.toBe(prCardPresentation('open', 'conflicting').glyph);
  });

  it('puts no icon after the number where the lead glyph says the state, or with no verdict', () => {
    for (const state of ['draft', 'merged', 'closed'] as PRState[]) {
      expect(prCardPresentation(state, 'failing').stateIcon, state).toBeNull();
    }
    expect(prCardPresentation('open', 'unknown').stateIcon).toBeNull();
    expect(prCardPresentation('open', null).stateIcon).toBeNull();
  });

  it.each([
    ['open + ready', 'open', 'ready', CircleCheck, 'Ready'],
    ['open + failing', 'open', 'failing', CircleX, 'Checks'],
    ['open + conflicting', 'open', 'conflicting', CircleX, 'Conflicts'],
    ['open + blocked', 'open', 'blocked', Ban, 'Blocked'],
    ['open + queued', 'open', 'queued', Clock, 'Queued'],
    ['open + running', 'open', 'running', Clock, 'Running'],
    ['open + unknown', 'open', 'unknown', null, 'Open'],
    ['open + no verdict', 'open', null, null, 'Open'],
    ['draft', 'draft', null, null, 'Draft'],
    ['merged', 'merged', null, null, 'Merged'],
    ['closed', 'closed', null, null, 'Closed'],
    ['no state', null, null, null, ''],
  ] as Array<[string, PRState | null, PRMergeReadiness | null, unknown, string]>)(
    'maps %s to its state icon and English word',
    (_name, state, readiness, expectedIcon, expectedWord) => {
      const presentation = prCardPresentation(state, readiness);
      expect(presentation.stateIcon).toBe(expectedIcon);
      expect(presentation.word).toBe(expectedWord);
    },
  );

  it('draws a PR whose state was never tracked as the plain neutral pill with no word', () => {
    const untracked = prCardPresentation(null);
    expect(untracked.word).toBe('');
    expect(untracked.stateIcon).toBeNull();
    expect(untracked.toneClass).toBe(prCardPresentation('closed').toneClass);
  });
});
