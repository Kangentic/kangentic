/**
 * MobileBridgeService.notifyWorkflowTask and the task's Design agent (#1457). What a paired phone's
 * owner loses without it: a "needs you" push for a workflow step that waits on them while the Design
 * agent still draws, or a held push that never goes out once the design is there.
 */
import { describe, expect, it } from 'vitest';
import { MobileBridgeService } from '../../../src/main/mobile-bridge/mobile-bridge-service';
import type { MobileBridgeConfig } from '../../../src/shared/types';

interface ServiceInternals {
  pushNotifier: { notifyWorkflowTask: (input: Record<string, unknown>) => void } | null;
  ipcContext: unknown;
  designAgentHold: { hold: (sessionId: string, sendNotice: () => void) => boolean } | null;
}

function rig(holdAnswer: boolean) {
  const service = new MobileBridgeService({ enabled: true } as unknown as MobileBridgeConfig);
  const internals = service as unknown as ServiceInternals;
  const sent: Array<Record<string, unknown>> = [];
  const heldNotices: Array<() => void> = [];
  const holdCalls: string[] = [];
  internals.pushNotifier = { notifyWorkflowTask: (input) => { sent.push(input); } };
  // Any context that makes the task read fall back to an empty title: it throws, and the service catches it.
  internals.ipcContext = {};
  internals.designAgentHold = {
    hold: (sessionId, sendNotice) => {
      holdCalls.push(sessionId);
      if (holdAnswer) heldNotices.push(sendNotice);
      return holdAnswer;
    },
  };
  return { service, sent, heldNotices, holdCalls };
}

const notice = { projectId: 'project-1', taskId: 'task-1', detail: 'Waiting on you.' };

describe('a workflow task that needs the user', () => {
  it('is held while the task\'s Design agent works, and goes out once when the hold lets it', () => {
    const { service, sent, heldNotices, holdCalls } = rig(true);
    service.notifyWorkflowTask({ ...notice, waitingSessionId: 'session-1' });
    expect(holdCalls).toEqual(['session-1']);
    expect(sent).toEqual([]);

    heldNotices[0]();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ projectId: 'project-1', taskId: 'task-1', detail: 'Waiting on you.' });
    // The session is spent: the held copy is not asked about the hold again.
    expect(sent[0]).not.toHaveProperty('waitingSessionId');
    expect(holdCalls).toEqual(['session-1']);
  });

  it('goes out at once when the hold does not take it', () => {
    const { service, sent } = rig(false);
    service.notifyWorkflowTask({ ...notice, waitingSessionId: 'session-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('waitingSessionId');
  });

  it('goes out at once, with no question to the hold, when it names no waiting session', () => {
    const { service, sent, holdCalls } = rig(true);
    service.notifyWorkflowTask(notice);
    expect(holdCalls).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('sends nothing before the bridge has started', () => {
    const { service, sent } = rig(true);
    (service as unknown as ServiceInternals).pushNotifier = null;
    expect(() => service.notifyWorkflowTask({ ...notice, waitingSessionId: 'session-1' })).not.toThrow();
    expect(sent).toEqual([]);
  });
});
