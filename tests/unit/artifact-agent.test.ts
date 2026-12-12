/**
 * Which agent takes the Artifacts view's notes (#1370 [49]). If this goes wrong,
 * the view offers a field whose notes nobody reads, or hides it from an agent
 * that would.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/renderer/stores/config-store', () => ({ useConfigStore: vi.fn() }));
vi.mock('../../src/renderer/stores/project-store', () => ({ useProjectStore: vi.fn() }));
vi.mock('../../src/renderer/stores/session-store', () => ({ useSessionStore: vi.fn() }));

import { resolveArtifactAgent, type ArtifactAgentInput } from '../../src/renderer/components/artifacts/view/artifact-agent';

const NO_SESSION: ArtifactAgentInput = { designAgent: null, taskAgent: 'claude', sessionStatus: null, spawning: false, hydrated: true };

describe('resolveArtifactAgent', () => {
  it('takes the Design agent over the task\'s own, with or without a session', () => {
    expect(resolveArtifactAgent({ ...NO_SESSION, designAgent: 'codex' })).toMatchObject({ available: true, designAgent: 'codex' });
    expect(resolveArtifactAgent({ ...NO_SESSION, designAgent: 'codex', sessionStatus: 'running' })).toMatchObject({ available: true, designAgent: 'codex' });
  });

  it.each(['running', 'queued', 'suspended'] as const)('counts the task\'s own %s agent', (sessionStatus) => {
    expect(resolveArtifactAgent({ ...NO_SESSION, sessionStatus })).toMatchObject({ available: true, designAgent: null, taskAgent: 'claude' });
  });

  it('counts an agent that is still starting', () => {
    expect(resolveArtifactAgent({ ...NO_SESSION, spawning: true }).available).toBe(true);
  });

  it('has no agent when the task never started one, or its agent ended', () => {
    expect(resolveArtifactAgent(NO_SESSION).available).toBe(false);
    expect(resolveArtifactAgent({ ...NO_SESSION, sessionStatus: 'exited' }).available).toBe(false);
  });

  it('waits for the session list before it says there is none', () => {
    expect(resolveArtifactAgent({ ...NO_SESSION, hydrated: false }).available).toBe(true);
  });
});
