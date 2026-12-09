/**
 * The committed icon name list main checks a saved prompt's icon against. It
 * must equal what the installed lucide-react draws, or an agent is refused an
 * icon the menu could show (or allowed one it falls back from). After a
 * lucide-react upgrade, run `node scripts/generate-icon-names.mjs`.
 */
import { describe, expect, it } from 'vitest';
import { iconNames } from 'lucide-react/dynamic';
import committed from '../../src/main/board-prompts/icon-names.json';
import { closestIconNames, isKnownIconName } from '../../src/main/board-prompts/prompt-icons';

describe('icon-names.json', () => {
  it('lists exactly the icons the installed lucide-react draws (run scripts/generate-icon-names.mjs)', () => {
    expect(committed).toEqual([...iconNames].sort());
  });

  it('knows the icons the prompts ship with', () => {
    expect(isKnownIconName('message-square-text')).toBe(true);
    expect(isKnownIconName('workflow')).toBe(true);
    expect(isKnownIconName('feather')).toBe(true);
    expect(isKnownIconName('Rocket')).toBe(false);
  });
});

describe('closestIconNames', () => {
  it('ranks a name that contains the query first', () => {
    expect(closestIconNames('rocket')[0]).toBe('rocket');
  });

  it('reads spaces and underscores as dashes', () => {
    expect(closestIconNames('notebook pen')[0]).toBe('notebook-pen');
    expect(closestIconNames('git_pull_request')[0]).toBe('git-pull-request');
  });

  it('suggests near spellings for a typo', () => {
    expect(closestIconNames('rocketship')).toContain('rocket');
    expect(closestIconNames('rocketship')).toHaveLength(5);
  });
});
