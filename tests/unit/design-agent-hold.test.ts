/**
 * DesignAgentHold, with the real DesktopNotifier on it (#1457). What a user loses without these:
 * a notice that calls them over while the Design agent still draws, or no notice at all once the
 * design is there to review.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignAgentHold, type DesignAgentHoldSessions } from '../../src/main/notifications/design-agent-hold';
import { DesktopNotifier, type DesktopNotifierOptions } from '../../src/main/notifications/desktop-notifier';
import { DEFAULT_CONFIG, type ActivityState, type Session } from '../../src/shared/types';

class FakeSessions extends EventEmitter {
  rows: Session[] = [
    { id: 'own', taskId: 'task-1', projectId: 'project-1', status: 'running', transient: false } as Session,
    { id: 'design', taskId: 'made-up', projectId: 'project-1', status: 'running', transient: true, designAgentFor: 'task-1' } as Session,
  ];
  activity: Record<string, ActivityState> = { own: 'thinking', design: 'thinking' };

  listSessions = (): Session[] => this.rows;
  getSession = (sessionId: string): Session | undefined => this.rows.find((row) => row.id === sessionId);
  getActivityCache = (): Record<string, ActivityState> => this.activity;

  turn(sessionId: string, activity: ActivityState): void {
    this.activity[sessionId] = activity;
    this.emit('activity', sessionId, activity, { kind: activity === 'permission' ? 'permission' : 'idle', since: 1 });
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('a task\'s idle notice and its Design agent', () => {
  let sessions: FakeSessions;
  let hold: DesignAgentHold;
  let notifier: DesktopNotifier;
  let showNotification: ReturnType<typeof vi.fn>;
  let focused: boolean;
  let workflowStep: boolean;

  beforeEach(() => {
    sessions = new FakeSessions();
    focused = false;
    workflowStep = false;
    showNotification = vi.fn();
    hold = new DesignAgentHold(sessions as unknown as DesignAgentHoldSessions);
    notifier = new DesktopNotifier({
      sessionManager: sessions as unknown as DesktopNotifierOptions['sessionManager'],
      getNotificationConfig: () => DEFAULT_CONFIG.notifications,
      getActiveProjectId: () => 'project-1',
      isWindowFocused: () => focused,
      flashFrame: vi.fn(),
      resolveTaskTitle: () => 'Draw the thing',
      resolveProjectName: () => 'My Project',
      resolveWorkflowTitle: () => undefined,
      isWorkflowStepTask: () => workflowStep,
      designAgentHold: hold,
      showNotification,
    });
    notifier.start();
  });

  afterEach(() => {
    notifier.dispose();
  });

  it('waits for the Design agent to stop, then goes out once', async () => {
    sessions.turn('own', 'idle');
    await settle();
    expect(showNotification).not.toHaveBeenCalled();

    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0]).toMatchObject({ body: 'Draw the thing - My Project', taskId: 'task-1' });

    sessions.turn('design', 'thinking');
    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it('goes out when the Design agent exits, and leaves no listener behind', async () => {
    const listeners = sessions.listenerCount('exit');
    sessions.turn('own', 'idle');
    expect(sessions.listenerCount('exit')).toBe(listeners + 1);
    sessions.rows = sessions.rows.slice(0, 1);
    sessions.emit('exit', 'design', 0, true);
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(sessions.listenerCount('exit')).toBe(listeners);
  });

  it('is dropped when the task\'s agent went back to work or was paused', async () => {
    sessions.turn('own', 'idle');
    sessions.turn('own', 'thinking');
    sessions.turn('design', 'idle');
    await settle();

    sessions.turn('design', 'thinking');
    sessions.turn('own', 'idle');
    sessions.rows[0] = { ...sessions.rows[0], status: 'suspended' };
    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('asks the focus gate when it goes out, not when it was held', async () => {
    focused = true;
    sessions.turn('own', 'idle');
    focused = false;
    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it('never holds a permission prompt', () => {
    sessions.turn('own', 'permission');
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it('holds a workflow task\'s wait on the user, and never its stall', async () => {
    sessions.activity.own = 'idle';
    const notice = { projectId: 'project-1', taskId: 'task-1', sessionId: 'own', reason: 'needs a pick' };
    notifier.notifyWorkflowTask({ ...notice, kind: 'waiting' });
    expect(showNotification).not.toHaveBeenCalled();
    notifier.notifyWorkflowTask({ ...notice, kind: 'stalled' });
    expect(showNotification).toHaveBeenCalledTimes(1);

    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it('keeps a workflow task\'s wait over the plain idle held before or after it', async () => {
    workflowStep = true;
    sessions.turn('own', 'idle');
    notifier.notifyWorkflowTask({ projectId: 'project-1', taskId: 'task-1', sessionId: 'own', reason: 'needs a pick', kind: 'waiting' });
    sessions.emit('activity', 'own', 'idle', { kind: 'idle', since: 2 });
    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0].body).toContain('needs a pick');
  });

  it('is dropped once the task\'s agent asks something, which notified by itself', async () => {
    sessions.turn('own', 'idle');
    sessions.turn('own', 'permission');
    expect(showNotification).toHaveBeenCalledTimes(1);
    const sendHeld = vi.fn();
    hold.hold('own', sendHeld);
    sessions.turn('design', 'idle');
    await settle();
    expect(sendHeld).not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it('still sends the others, and lets go, when one throws', async () => {
    const listeners = sessions.listenerCount('exit');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sessions.rows.push({ id: 'second', taskId: 'task-1', projectId: 'project-1', status: 'running', transient: false } as Session);
    Object.assign(sessions.activity, { own: 'idle', second: 'idle' });
    const sendSecond = vi.fn();
    hold.hold('own', () => { throw new Error('no toast server'); });
    hold.hold('second', sendSecond);
    sessions.turn('design', 'idle');
    await settle();
    expect(sendSecond).toHaveBeenCalledTimes(1);
    expect(sessions.listenerCount('exit')).toBe(listeners);
    consoleError.mockRestore();
  });

  it('lets go of the sessions when its notifier is disposed', async () => {
    const listeners = sessions.listenerCount('exit');
    sessions.turn('own', 'idle');
    notifier.dispose();
    expect(sessions.listenerCount('exit')).toBe(listeners - 1);
    sessions.turn('design', 'idle');
    await settle();
    expect(showNotification).not.toHaveBeenCalled();
  });
});
