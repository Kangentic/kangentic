/**
 * The Design agent's choice (Settings > Artifacts, #1370). The owner loses an agent that
 * quietly takes the wrong mode: a stored mode its agent does not offer would fail the launch,
 * and a background session that asks for permission waits unseen.
 */
import { describe, expect, it } from 'vitest';
import { DESIGN_AGENT_DEFAULT_PERMISSION, designAgentChoice, designAgentPermission } from '../../src/shared/artifacts/design-agent-choice';
import type { AgentPermissionEntry, ArtifactsConfig, PermissionMode } from '../../src/shared/types';

const offering = (...modes: PermissionMode[]): AgentPermissionEntry[] => modes.map((mode) => ({ mode }) as AgentPermissionEntry);

describe('designAgentChoice', () => {
  it('is no choice at all when Settings holds none, so the task\'s own agent designs', () => {
    const none = { agent: null, model: null, effort: null, permissionMode: null };
    expect(designAgentChoice(undefined)).toEqual(none);
    expect(designAgentChoice({})).toEqual(none);
    expect(designAgentChoice({ designAgent: {} } as ArtifactsConfig)).toEqual(none);
  });

  it('reads each field as Settings stored it', () => {
    const config = { designAgent: { agent: 'claude', model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' } } as ArtifactsConfig;
    expect(designAgentChoice(config)).toEqual({ agent: 'claude', model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' });
  });
});

describe('designAgentPermission', () => {
  it('is Bypass by default, which never asks', () => {
    expect(DESIGN_AGENT_DEFAULT_PERMISSION).toBe('bypassPermissions');
    expect(designAgentPermission(null, offering('default', 'bypassPermissions'), 'default')).toBe('bypassPermissions');
  });

  it('keeps the stored mode where the agent offers it', () => {
    expect(designAgentPermission('acceptEdits', offering('acceptEdits', 'bypassPermissions'), 'default')).toBe('acceptEdits');
  });

  it('falls back to Bypass when the stored mode is one the chosen agent does not offer', () => {
    expect(designAgentPermission('plan', offering('acceptEdits', 'bypassPermissions'), 'default')).toBe('bypassPermissions');
  });

  it('falls back to the agent\'s own mode when it offers no Bypass, stored mode or not', () => {
    expect(designAgentPermission(null, offering('default', 'acceptEdits'), 'default')).toBe('default');
    expect(designAgentPermission('plan', offering('default', 'acceptEdits'), 'acceptEdits')).toBe('acceptEdits');
  });
});
