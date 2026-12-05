import { describe, expect, it, vi } from 'vitest';
import { resolveFreshAgentSessionId } from '../../src/main/agent/shared/fresh-agent-session-id';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { ResolvedExecutionTarget, SessionIdCreation } from '../../src/shared/types';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';

const created: SessionIdCreation = { agentSessionId: 'chat-created', outcome: 'ok' };
const input = { cliPath: '/bin/agent', workingDirectory: '/work', permissionMode: 'default' as const, prompt: 'go' };
// Only identity matters: the resolver forwards these objects untouched.
const executionTarget = { marker: 'target' } as unknown as ResolvedExecutionTarget;
const place = { marker: 'place' } as unknown as CliPlace;

function adapterWith(createSessionId: AgentAdapter['createSessionId']): Pick<AgentAdapter, 'supportsCallerSessionId' | 'createSessionId' | 'reportsLaunchSessionId'> {
  return { supportsCallerSessionId: false, createSessionId, reportsLaunchSessionId: () => false };
}

describe('resolveFreshAgentSessionId execution target', () => {
  it('passes a null place, the target and the launch when only a target is set', async () => {
    const createSessionId = vi.fn(async () => created);
    await resolveFreshAgentSessionId(adapterWith(createSessionId), { ...input, executionTarget });
    expect(createSessionId).toHaveBeenCalledWith('/bin/agent', '/work', null, executionTarget, { permissionMode: 'default', nonInteractive: undefined, prompt: 'go' });
  });

  it('passes the place and the target when both are set', async () => {
    const createSessionId = vi.fn(async () => created);
    await resolveFreshAgentSessionId(adapterWith(createSessionId), { ...input, place, executionTarget });
    expect(createSessionId).toHaveBeenCalledWith('/bin/agent', '/work', place, executionTarget, { permissionMode: 'default', nonInteractive: undefined, prompt: 'go' });
  });

  it('keeps the 3-arg form for a place with no target', async () => {
    const createSessionId = vi.fn(async () => created);
    await resolveFreshAgentSessionId(adapterWith(createSessionId), { ...input, place });
    expect(createSessionId).toHaveBeenCalledWith('/bin/agent', '/work', place);
  });

  it('keeps the 2-arg form with neither', async () => {
    const createSessionId = vi.fn(async () => created);
    await resolveFreshAgentSessionId(adapterWith(createSessionId), input);
    expect(createSessionId).toHaveBeenCalledWith('/bin/agent', '/work');
  });
});
