/**
 * Which running agent the Artifacts view's messages go to (#1370): the task's Design agent when
 * one runs, the task's own agent only when Settings names no Design agent. And what the view and
 * the Artifacts button say of it (#1509, #1526).
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_DRAWER_DEFAULT_HEIGHT,
  AGENT_DRAWER_MIN_HEIGHT,
  agentDrawerHeight,
} from '../../src/renderer/components/artifacts/view/ArtifactAgentDrawer';
import {
  designerMark,
  designerStateOf,
  selectArtifactAgentSession,
  type ArtifactAgentSession,
} from '../../src/renderer/components/artifacts/artifact-agent-state';
import { selectDesignAgentSession } from '../../src/renderer/stores/session-store/design-agent-session';
import type { ActivityReason, Session } from '../../src/shared/types';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1', taskId: 't1', projectId: 'p1', pid: 1, status: 'running', shell: 'bash', cwd: '/tmp',
    startedAt: '2026-12-01T00:00:00.000Z', exitCode: null, resuming: false, transient: false, ...overrides,
  };
}

describe('selectDesignAgentSession', () => {
  it('finds the live Design agent of this task in this project only', () => {
    const design = session({ id: 'design', designAgentFor: 't1' });
    expect(selectDesignAgentSession([session(), design], 'p1', 't1')?.id).toBe('design');
    expect(selectDesignAgentSession([design], 'p2', 't1')).toBeNull();
    expect(selectDesignAgentSession([design], 'p1', 't2')).toBeNull();
    expect(selectDesignAgentSession([session({ id: 'gone', designAgentFor: 't1', status: 'exited' })], 'p1', 't1')).toBeNull();
    expect(selectDesignAgentSession([session({ id: 'waiting', designAgentFor: 't1', status: 'queued' })], 'p1', 't1')?.id).toBe('waiting');
  });
});

describe('selectArtifactAgentSession', () => {
  const own = session({ id: 'own' });
  const design = session({ id: 'design', designAgentFor: 't1' });

  it('prefers the Design agent when one runs', () => {
    expect(selectArtifactAgentSession([own, design], 'p1', 't1', 'claude')?.id).toBe('design');
    expect(selectArtifactAgentSession([own, design], 'p1', 't1', null)?.id).toBe('design');
  });

  it('answers the task\'s own running agent only when Settings names no Design agent', () => {
    expect(selectArtifactAgentSession([own], 'p1', 't1', null)?.id).toBe('own');
    expect(selectArtifactAgentSession([own], 'p1', 't1', 'claude')).toBeNull();
  });

  it('never answers a task agent that is not running, or one of another project', () => {
    expect(selectArtifactAgentSession([session({ status: 'suspended' })], 'p1', 't1', null)).toBeNull();
    expect(selectArtifactAgentSession([session({ status: 'queued' })], 'p1', 't1', null)).toBeNull();
    expect(selectArtifactAgentSession([own], 'p2', 't1', null)).toBeNull();
  });
});

describe('designerStateOf', () => {
  const design = session({ id: 'design', designAgentFor: 't1', hasUserInput: true });
  const stateOf = (overrides: Partial<ArtifactAgentSession>) => designerStateOf({
    session: design, activity: 'idle', messageOnItsWay: false, waitsOnPerson: false, ...overrides,
  });

  it('says nothing with no agent, and nothing of the task\'s own agent', () => {
    expect(stateOf({ session: null, activity: undefined })).toBeNull();
    expect(stateOf({ session: session({ id: 'own' }), activity: 'thinking' })).toBeNull();
    expect(stateOf({ session: session({ id: 'own' }), activity: 'permission', waitsOnPerson: true })).toBeNull();
  });

  it('works while it thinks, asks at a prompt, and waits once its turn ended', () => {
    expect(stateOf({ activity: 'thinking' })).toBe('working');
    expect(stateOf({ activity: 'idle' })).toBe('waiting');
    expect(stateOf({ activity: 'permission', waitsOnPerson: true })).toBe('asking');
  });

  it('waits when nobody has messaged it yet', () => {
    expect(stateOf({ session: { ...design, hasUserInput: false } })).toBe('waiting');
  });

  it('works while a message is on its way, unless it waits on a person first', () => {
    expect(stateOf({ messageOnItsWay: true })).toBe('working');
    expect(stateOf({ messageOnItsWay: true, activity: 'permission', waitsOnPerson: true })).toBe('asking');
  });

  it('asks when its start met a sign-in, though its activity still reads as working', () => {
    expect(stateOf({ activity: 'thinking', waitsOnPerson: true })).toBe('asking');
  });

  it('says nothing of a queued one until a message is on its way to it', () => {
    const queued = { ...design, status: 'queued' as const };
    expect(stateOf({ session: queued, activity: undefined })).toBeNull();
    expect(stateOf({ session: queued, activity: undefined, messageOnItsWay: true })).toBe('working');
  });
});

describe('designerMark', () => {
  const thinking: ActivityReason = { kind: 'turn-active' };
  const idle: ActivityReason = { kind: 'idle', since: 1 };
  const question: ActivityReason = { kind: 'permission', since: 1, waitKind: 'question' };
  const approval: ActivityReason = { kind: 'permission', since: 1, waitKind: 'approval' };

  it('works on the ring, with no reason to give while a message is still on its way', () => {
    expect(designerMark('working', 'thinking', thinking)).toEqual({ mark: 'agent-working', toneClass: 'text-active', reason: thinking });
    expect(designerMark('working', 'idle', idle)).toEqual({ mark: 'agent-working', toneClass: 'text-active', reason: undefined });
  });

  it('tells a question, an approval and a finished turn apart', () => {
    expect(designerMark('asking', 'permission', question)).toEqual({ mark: 'agent-question', toneClass: 'text-attention', reason: question });
    expect(designerMark('asking', 'permission', approval)).toEqual({ mark: 'agent-approval', toneClass: 'text-attention', reason: approval });
    expect(designerMark('waiting', 'idle', idle)).toEqual({ mark: 'agent-idle', toneClass: 'text-attention', reason: idle });
  });

  it('asks at a start that met a sign-in, whatever its activity reads as', () => {
    expect(designerMark('asking', 'thinking', thinking)).toEqual({ mark: 'agent-question', toneClass: 'text-attention', reason: undefined });
    expect(designerMark('asking', undefined, undefined).mark).toBe('agent-question');
  });
});

describe('agentDrawerHeight', () => {
  it('defaults an unset or non-numeric height, and never goes under the minimum', () => {
    expect(agentDrawerHeight(undefined)).toBe(AGENT_DRAWER_DEFAULT_HEIGHT);
    expect(agentDrawerHeight(null)).toBe(AGENT_DRAWER_DEFAULT_HEIGHT);
    expect(agentDrawerHeight(Number.NaN)).toBe(AGENT_DRAWER_DEFAULT_HEIGHT);
    expect(agentDrawerHeight(Number.POSITIVE_INFINITY)).toBe(AGENT_DRAWER_DEFAULT_HEIGHT);
    expect(agentDrawerHeight(10)).toBe(AGENT_DRAWER_MIN_HEIGHT);
    expect(agentDrawerHeight(333.4)).toBe(333);
  });
});
