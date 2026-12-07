/**
 * `getPermissionLabel` names a stored permission mode for a column, a task row and the usage tab.
 *
 * An agent's list can lose a mode after a column saved it: Codex offers "Approve for me" only where
 * the installed CLI's help lists the flag, so a downgrade or another machine drops it. Without the
 * general name the column would show the raw id `auto`.
 */
import { describe, expect, it } from 'vitest';
import { getPermissionLabel, type AgentPermissionEntry } from '../../src/shared/types';

const AGENT_LIST: AgentPermissionEntry[] = [
  { mode: 'default', label: 'Ask for approval' },
  { mode: 'acceptEdits', label: 'Workspace Write, Never Ask' },
];

describe('getPermissionLabel', () => {
  it('uses the agent\'s own name for a mode its list holds', () => {
    expect(getPermissionLabel(AGENT_LIST, 'default')).toBe('Ask for approval');
  });

  it('reads a known mode the agent\'s list lacks by its general name, not its id', () => {
    const label = getPermissionLabel(AGENT_LIST, 'auto');
    expect(label).not.toBe('auto');
    expect(label).toMatch(/^Auto/);
  });

  it('reads a mode nothing knows back as itself', () => {
    expect(getPermissionLabel(AGENT_LIST, 'retired-mode')).toBe('retired-mode');
  });
});
