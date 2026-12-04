import { describe, it, expect } from 'vitest';
import { choosePrPillForm, type PrPillFitInput } from '../../src/renderer/lib/pr-pill-fit';

/**
 * The card's PR pill shows its state word only when the whole word fits and
 * its icon only when that fits (#1330). A wrong boundary either clips the word
 * or hides a state that had room.
 */
const BASE: PrPillFitInput = {
  availableWidth: 200,
  wordFormWidth: 120,
  iconFormWidth: 78,
  hasStateIcon: true,
  hasWord: true,
  allowWord: true,
};

describe('choosePrPillForm', () => {
  it('shows the word when the whole word form fits', () => {
    expect(choosePrPillForm({ ...BASE, availableWidth: 120 })).toBe('word');
  });

  it('falls back to the icon a pixel short of the word', () => {
    expect(choosePrPillForm({ ...BASE, availableWidth: 119 })).toBe('icon');
  });

  it('falls back to the number alone a pixel short of the icon', () => {
    expect(choosePrPillForm({ ...BASE, availableWidth: 78 })).toBe('icon');
    expect(choosePrPillForm({ ...BASE, availableWidth: 77 })).toBe('bare');
  });

  it('never shows the word beside an artifact, however much room there is', () => {
    expect(choosePrPillForm({ ...BASE, availableWidth: 1000, allowWord: false })).toBe('icon');
  });

  it('shows the word with no icon for a state that has none (open, draft, merged, closed)', () => {
    const noIcon = { ...BASE, hasStateIcon: false, wordFormWidth: 100, iconFormWidth: 60 };
    expect(choosePrPillForm({ ...noIcon, availableWidth: 100 })).toBe('word');
    expect(choosePrPillForm({ ...noIcon, availableWidth: 99 })).toBe('bare');
  });

  it('shows the number alone for a PR whose state was never tracked', () => {
    expect(choosePrPillForm({ ...BASE, hasStateIcon: false, hasWord: false })).toBe('bare');
  });
});
