/**
 * The passkey guard: while an agent controls a Browser surface, its passkey
 * (WebAuthn) requests go to a CDP virtual authenticator instead of the OS, and a
 * page nobody but the person uses has no debugger attached (decision 58).
 *
 * A sign-in page asks for a passkey as it LOADS, and in Electron
 * that request opened Windows' "Choose a passkey" dialog at once, on an agent's
 * surface with nobody to answer it. Measured on Electron 45 on Windows with a
 * live `<webview>` (decision 47): unarmed, the dialog's process
 * (`CredentialUIBroker.exe`) came up 2s after load; armed at construction it
 * never appeared, across a cross-origin navigation too, and after the
 * authenticator was removed a new request reached Windows again.
 *
 * What a user loses if these go: the dialog comes back on unattended runs
 * (an arm that drifts after the first load, or from `attachDebugger` into the
 * dev bridge), or their own passkey sign-in in a pane stops reaching Windows
 * Hello (a release that never disarms). A debugger left on a person's page is
 * something a bot check on it can see.
 *
 * Tier: Unit. The debugger is a spy and the guard runs against the REAL cdp.ts.
 * Whether Chromium honours the arm is Windows-only and lives in
 * `scripts/probe-passkey-dialog.js`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WebContents } from 'electron';

const hoisted = vi.hoisted(() => ({
  driving: new Set<number>(),
  reports: [] as { error: unknown; tags: unknown }[],
}));

vi.mock('electron', () => ({}));
vi.mock('../../src/main/browser/agent-input-signal', () => ({
  isAgentDriving: (guestId: number) => hoisted.driving.has(guestId),
}));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({
    report: (error: unknown, options?: { tags?: unknown }) => {
      hoisted.reports.push({ error, tags: options?.tags });
      return true;
    },
  }),
}));

import {
  attachDebugger,
  detachDebugger,
  ensureVirtualAuthenticator,
  getConsoleEntries,
  getNetworkEntries,
  getThrottleState,
  hasVirtualAuthenticator,
  isDebuggerAttached,
  removeVirtualAuthenticator,
  setCpuThrottlingRate,
  setDialogResponse,
  VIRTUAL_AUTHENTICATOR_OPTIONS,
} from '../../src/main/browser/cdp/cdp';
import {
  armAttachedGuest,
  armGuest,
  bindGuestOwner,
  forgetAgentControl,
  isGuestUnderAgentControl,
  isUnderAgentControl,
  letGoOfPersonsPage,
  markAgentControl,
  releaseAgentControl,
  resetPasskeyGuardForTests,
  takeDetachNotice,
} from '../../src/main/browser/passkey-guard';
import { resetGuestDriveQueuesForTests, withGuestDriveLock } from '../../src/main/browser/guest-drive-queue';
import { forgetViewportOverride, rememberViewportOverride } from '../../src/main/browser/viewport-override-store';
import { rememberThrottleOwner, webContentsIdsWithThrottleForSession } from '../../src/main/browser/throttle-store';
import { browserPartitionForOwner } from '../../src/shared/browser/browser-partition';
import { commandTerminalBrowserOwner, designAgentBrowserOwner } from '../../src/shared/browser/browser-owner';
import { guestOwnerPreference, takeGuestOwner, type BrowserGuestOwner } from '../../src/shared/browser/browser-guest-owner';

interface SentCommand {
  method: string;
  params: Record<string, unknown> | undefined;
}

let nextGuestId = 100;

/**
 * A guest whose debugger records every command. `failing` rejects those
 * methods. `held` leaves those methods pending until `release` settles the
 * oldest one, so a test can act while an install is in flight. `attachFails`
 * makes `debugger.attach` throw. `owner` binds it as the pane of that owner, as
 * `web-contents-created` does.
 */
function fakeGuest(options: { owner?: BrowserGuestOwner; failing?: string[]; held?: string[]; attachFails?: boolean } = {}) {
  const sent: SentCommand[] = [];
  const listeners: Record<string, ((...args: never[]) => void)[]> = {};
  const pending: Record<string, { resolve: () => void; reject: (error: Error) => void }[]> = {};
  let destroyed = false;
  const id = (nextGuestId += 1);
  const attach = vi.fn(() => {
    if (options.attachFails) throw new Error('attach refused');
  });
  const detach = vi.fn(() => {
    // A copy, since a handler may remove itself while the list is walked.
    for (const handler of [...(listeners.detach ?? [])]) {
      (handler as unknown as (event: unknown, reason: string) => void)({}, 'target closed');
    }
  });
  const guest = {
    id,
    isDestroyed: () => destroyed,
    debugger: {
      attach,
      detach,
      sendCommand: vi.fn((method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
        if (options.failing?.includes(method)) return Promise.reject(new Error(`${method} refused`));
        if (options.held?.includes(method)) {
          return new Promise((resolve, reject) => {
            (pending[method] ??= []).push({ resolve: () => resolve({ authenticatorId: 'virtual-1' }), reject });
          });
        }
        return Promise.resolve({ authenticatorId: 'virtual-1' });
      }),
      on: (event: string, handler: (...args: never[]) => void) => {
        (listeners[event] ??= []).push(handler);
      },
      removeListener: (event: string, handler: (...args: never[]) => void) => {
        listeners[event] = (listeners[event] ?? []).filter((registered) => registered !== handler);
      },
    },
  };
  bindGuestOwner(guest as unknown as WebContents, options.owner ?? null);
  return {
    id,
    guest: guest as unknown as WebContents,
    attach,
    detach,
    commands: (method: string) => sent.filter((entry) => entry.method === method),
    /** Deliver a CDP event to whatever still listens for one. */
    emit: (method: string, params: Record<string, unknown>) => {
      for (const handler of [...(listeners.message ?? [])]) {
        (handler as unknown as (event: unknown, method: string, params: unknown) => void)({}, method, params);
      }
    },
    webAuthn: () => sent.filter((entry) => entry.method.startsWith('WebAuthn.')),
    destroy: () => { destroyed = true; },
    /** Settle the oldest pending call of a held method. */
    release: (method: string, outcome: 'resolve' | 'reject') => {
      const next = pending[method]?.shift();
      if (!next) throw new Error(`no pending ${method}`);
      if (outcome === 'resolve') next.resolve();
      else next.reject(new Error(`${method} refused`));
    },
  };
}

/** Let every queued microtask and the sends they make run. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const ADD = 'WebAuthn.addVirtualAuthenticator';
const methodsOf = (commands: SentCommand[]): string[] => commands.map((entry) => entry.method);

beforeEach(() => {
  resetPasskeyGuardForTests();
  resetGuestDriveQueuesForTests();
  hoisted.driving.clear();
  hoisted.reports.length = 0;
});

describe('ensureVirtualAuthenticator', () => {
  it('is never sent by attachDebugger alone', () => {
    // The dev inspection bridge attaches through `attachDebugger` against
    // Kangentic's own window, and a person's own pane must keep reaching the OS.
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    expect(webAuthn()).toEqual([]);
  });

  it('enables WebAuthn with no UI, then adds one authenticator, once per session', async () => {
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    const [first, second] = await Promise.all([
      ensureVirtualAuthenticator(guest),
      ensureVirtualAuthenticator(guest),
    ]);
    await ensureVirtualAuthenticator(guest);
    expect(first && second).toBe(true);
    expect(webAuthn()).toEqual([
      { method: 'WebAuthn.enable', params: { enableUI: false } },
      { method: 'WebAuthn.addVirtualAuthenticator', params: { options: VIRTUAL_AUTHENTICATOR_OPTIONS } },
    ]);
    // Presence answered by the authenticator itself, so a request fails or
    // completes rather than waiting for a touch that never comes.
    expect(VIRTUAL_AUTHENTICATOR_OPTIONS.automaticPresenceSimulation).toBe(true);
  });

  it('arms again after a detach, which drops the virtual environment', async () => {
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    await ensureVirtualAuthenticator(guest);
    detachDebugger(guest);
    expect(hasVirtualAuthenticator(guest)).toBe(false);
    attachDebugger(guest);
    await ensureVirtualAuthenticator(guest);
    expect(webAuthn().filter((entry) => entry.method === 'WebAuthn.enable')).toHaveLength(2);
  });

  it('resolves false without a debugger, and forgets a refused install so the next call retries', async () => {
    const unattached = fakeGuest();
    expect(await ensureVirtualAuthenticator(unattached.guest)).toBe(false);

    const refusing = fakeGuest({ failing: ['WebAuthn.enable'] });
    attachDebugger(refusing.guest);
    expect(await ensureVirtualAuthenticator(refusing.guest)).toBe(false);
    expect(hasVirtualAuthenticator(refusing.guest)).toBe(false);
    await ensureVirtualAuthenticator(refusing.guest);
    expect(refusing.webAuthn().filter((entry) => entry.method === 'WebAuthn.enable')).toHaveLength(2);
  });
});

describe('removeVirtualAuthenticator', () => {
  it('disables WebAuthn once, and is a no-op when nothing is armed', async () => {
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    await removeVirtualAuthenticator(guest);
    expect(webAuthn()).toEqual([]);

    await ensureVirtualAuthenticator(guest);
    await removeVirtualAuthenticator(guest);
    await removeVirtualAuthenticator(guest);
    expect(webAuthn().map((entry) => entry.method)).toEqual([
      'WebAuthn.enable',
      'WebAuthn.addVirtualAuthenticator',
      'WebAuthn.disable',
    ]);
    expect(hasVirtualAuthenticator(guest)).toBe(false);
  });

  it('sends the disable in the same tick as the call once the install has settled', async () => {
    // The person's press is the call, and the click right after it is what
    // asks for a passkey. A disable that waited a microtask would race it.
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    await ensureVirtualAuthenticator(guest);
    await Promise.resolve();
    void removeVirtualAuthenticator(guest);
    expect(webAuthn().map((entry) => entry.method)).toContain('WebAuthn.disable');
  });

  it('leaves alone an authenticator a drive armed again while the removal waited', async () => {
    const { guest, webAuthn } = fakeGuest();
    attachDebugger(guest);
    void ensureVirtualAuthenticator(guest);
    const removal = removeVirtualAuthenticator(guest);
    const rearm = ensureVirtualAuthenticator(guest);
    await removal;
    await rearm;
    expect(webAuthn().map((entry) => entry.method)).not.toContain('WebAuthn.disable');
    expect(hasVirtualAuthenticator(guest)).toBe(true);
  });
});

describe('passkey guard', () => {
  const projectId = 'project-1';
  const taskId = 'task-1';
  const owner: BrowserGuestOwner = { projectId, ownerKey: taskId };

  it('marks an owner, so a new guest for it is under agent control and no other is', () => {
    const { guest } = fakeGuest({ owner });
    const other = fakeGuest({ owner: { projectId, ownerKey: 'task-2' } });
    expect(isGuestUnderAgentControl(guest)).toBe(false);
    markAgentControl(projectId, taskId);
    expect(isGuestUnderAgentControl(guest)).toBe(true);
    expect(isGuestUnderAgentControl(other.guest)).toBe(false);
  });

  // A user loses a pane that passes a bot check, and their own passkey: a project's Command
  // Terminals share one cookie jar, and the mark used to be the jar's. An agent in one terminal had
  // a debugger attached to the page a person opened in another, before it loaded.
  it('keeps two Command Terminals of one project apart, though they share a cookie jar', async () => {
    const agentTerminal = commandTerminalBrowserOwner(projectId, 'slot-1');
    const personTerminal = commandTerminalBrowserOwner(projectId, 'slot-2');
    expect(browserPartitionForOwner(projectId, agentTerminal)).toBe(browserPartitionForOwner(projectId, personTerminal));
    const personPane = fakeGuest({ owner: { projectId, ownerKey: personTerminal } });

    markAgentControl(projectId, agentTerminal);
    expect(isGuestUnderAgentControl(personPane.guest)).toBe(false);

    // And the person's press in their own terminal does not end the agent's control of its page.
    releaseAgentControl(personPane.guest);
    expect(isUnderAgentControl(projectId, agentTerminal)).toBe(true);
  });

  // A user loses another project's pane to the guard (or this project's to the OS dialog): the same
  // task id can exist in two projects.
  it('keeps one task id in two projects apart', () => {
    markAgentControl(projectId, taskId);
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);
    expect(isUnderAgentControl('project-2', taskId)).toBe(false);
    forgetAgentControl('project-2', taskId);
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);
  });

  it('ignores a mark with no project or owner, and a guest with no owner is under no control', () => {
    markAgentControl(null, taskId);
    markAgentControl(projectId, null);
    expect(isUnderAgentControl(projectId, taskId)).toBe(false);
    expect(isUnderAgentControl(null, taskId)).toBe(false);
    markAgentControl(projectId, taskId);
    expect(isGuestUnderAgentControl(fakeGuest().guest)).toBe(false);
  });

  // A Design agent's page is its own hidden lane (#1517), armed directly at its first load and at
  // each drive. A mark from it must never arm a pane the user opens to sign in.
  it('never marks for a Design agent, while the task\'s own agent still does', () => {
    markAgentControl(projectId, designAgentBrowserOwner(taskId));
    expect(isUnderAgentControl(projectId, designAgentBrowserOwner(taskId))).toBe(false);
    expect(isUnderAgentControl(projectId, taskId)).toBe(false);

    markAgentControl(projectId, taskId);
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);
  });

  it('armGuest attaches the debugger and installs the authenticator', async () => {
    const { guest, webAuthn } = fakeGuest({ owner });
    expect(await armGuest(guest, 'lane')).toBe(true);
    expect(webAuthn().map((entry) => entry.method)).toEqual(['WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator']);
    expect(hoisted.reports).toEqual([]);
  });

  it('reports a refused install with a fixed error and an enum tag', async () => {
    const { guest } = fakeGuest({ owner, failing: ['WebAuthn.addVirtualAuthenticator'] });
    expect(await armGuest(guest, 'created')).toBe(false);
    expect(hoisted.reports).toHaveLength(1);
    expect((hoisted.reports[0].error as Error).name).toBe('VirtualAuthenticatorInstallFailed');
    expect(hoisted.reports[0].tags).toEqual({ surface: 'created' });
  });

  // The click that follows the press is what asks for a passkey, or answers a bot check. A detach
  // that waited a microtask would race it.
  it('the person pressing in the page outside a drive takes the debugger off in the same tick', async () => {
    const { guest, detach } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    releaseAgentControl(guest);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(isDebuggerAttached(guest)).toBe(false);
    expect(hasVirtualAuthenticator(guest)).toBe(false);
    expect(isUnderAgentControl(projectId, taskId)).toBe(false);
  });

  it('an input event during a drive releases nothing', async () => {
    const { id, guest, webAuthn } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    hoisted.driving.add(id);
    releaseAgentControl(guest);
    await Promise.resolve();
    expect(isDebuggerAttached(guest)).toBe(true);
    expect(methodsOf(webAuthn())).not.toContain('WebAuthn.disable');
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);
  });

  // An observe call leaves the page to the person, so they can press while it runs. Detaching under
  // it would fail the read; staying attached for good is the bug.
  it('a press while an observe call runs waits for that call, then the debugger comes off', async () => {
    const { id, guest, detach, webAuthn } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    let finishRead = (): void => undefined;
    const read = withGuestDriveLock(
      id,
      () => new Promise<string>((resolve) => { finishRead = () => resolve('read'); }),
      undefined,
      () => { letGoOfPersonsPage(guest); },
    );
    await flush();

    releaseAgentControl(guest);
    expect(isDebuggerAttached(guest), 'the call still needs the debugger').toBe(true);
    expect(methodsOf(webAuthn()), 'the passkey goes to the person at once').toContain('WebAuthn.disable');

    finishRead();
    expect(await read).toBe('read');
    await flush();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(isDebuggerAttached(guest)).toBe(false);
  });

  // The override lives on the debugger's session: dropping it between the press and the release
  // would move the page under the person's click.
  it('a page under an agent\'s viewport override stays attached until the override is gone', async () => {
    const { id, guest, webAuthn } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    rememberViewportOverride(id, {
      sessionId: 'agent-1',
      mechanism: 'device-emulation',
      requested: { width: 1920, height: 1080 },
      measured: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      zoomBefore: 1,
      appliedAt: new Date().toISOString(),
    });
    releaseAgentControl(guest);
    expect(isDebuggerAttached(guest)).toBe(true);
    expect(methodsOf(webAuthn())).toContain('WebAuthn.disable');
    expect(isUnderAgentControl(projectId, taskId)).toBe(false);

    forgetViewportOverride(id);
    expect(letGoOfPersonsPage(guest)).toBe(true);
    expect(isDebuggerAttached(guest)).toBe(false);
  });

  // A pop-out sized by resizing its window keeps nothing on the debugger's session.
  it('a page sized by resizing its window is let go like any other', async () => {
    const { id, guest, detach } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    rememberViewportOverride(id, {
      sessionId: 'agent-1',
      mechanism: 'window-resize',
      requested: { width: 1920, height: 1080 },
      measured: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      zoomBefore: 1,
      appliedAt: new Date().toISOString(),
    });
    releaseAgentControl(guest);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(isDebuggerAttached(guest)).toBe(false);
    forgetViewportOverride(id);
  });

  it('never detaches a page an agent controls, nor a guest that is nobody\'s pane', async () => {
    const agentPane = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(agentPane.guest, 'drive');
    expect(letGoOfPersonsPage(agentPane.guest)).toBe(false);
    expect(isDebuggerAttached(agentPane.guest)).toBe(true);

    // A lane, the Artifacts viewer, and Kangentic's own window under the dev bridge.
    const unbound = fakeGuest();
    attachDebugger(unbound.guest);
    expect(letGoOfPersonsPage(unbound.guest)).toBe(false);
    releaseAgentControl(unbound.guest);
    expect(isDebuggerAttached(unbound.guest)).toBe(true);
  });

  it('a detach forgets who throttled the page, and is told to the agent once', async () => {
    const { id, guest } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    rememberThrottleOwner(id, 'agent-1');
    expect(takeDetachNotice(guest)).toBe(false);

    releaseAgentControl(guest);
    expect(webContentsIdsWithThrottleForSession('agent-1')).toEqual([]);
    expect(takeDetachNotice(guest)).toBe(true);
    expect(takeDetachNotice(guest)).toBe(false);
  });

  // What the note tells the agent is gone has to be gone. The debugger now comes off and goes back on
  // under a live page, so an arm or a listener that outlived the detach would answer the dialogs of
  // the person's page with the agent's "accept".
  it('the press drops the dialog arm, throttle and history, so the next attach starts clean', async () => {
    const { guest, emit, commands } = fakeGuest({ owner });
    markAgentControl(projectId, taskId);
    await armGuest(guest, 'drive');
    setDialogResponse(guest, { accept: true, once: false });
    await setCpuThrottlingRate(guest, 4);
    emit('Console.messageAdded', { message: { level: 'log', text: 'before the press' } });
    emit('Network.requestWillBeSent', { requestId: 'request-1', request: { url: 'https://example.test/' } });
    expect(getThrottleState(guest)?.cpuThrottlingRate).toBe(4);
    expect(getConsoleEntries(guest)).toHaveLength(1);
    expect(getNetworkEntries(guest)).toHaveLength(1);

    releaseAgentControl(guest);
    attachDebugger(guest);

    expect(getThrottleState(guest)?.cpuThrottlingRate).toBe(1);
    expect(getConsoleEntries(guest)).toEqual([]);
    expect(getNetworkEntries(guest)).toEqual([]);
    emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' });
    expect(commands('Page.handleJavaScriptDialog').map((entry) => entry.params)).toEqual([{ accept: false }]);
  });

  // A user loses nothing visible, and we lose a true defect signal: the press ends an install in
  // flight on purpose, which must not read as a guest that refused the authenticator.
  it('reports nothing for an install the person\'s press detached under', async () => {
    const { guest, release } = fakeGuest({ owner, held: [ADD] });
    markAgentControl(projectId, taskId);
    const armed = armGuest(guest, 'created');
    await flush();
    releaseAgentControl(guest);
    expect(isDebuggerAttached(guest)).toBe(false);
    release(ADD, 'reject');
    expect(await armed).toBe(false);
    expect(hoisted.reports).toEqual([]);
  });

  it('drops a task\'s mark when its work ends, so a later guest starts as a person\'s pane', () => {
    markAgentControl(projectId, taskId);
    forgetAgentControl(projectId, taskId);
    expect(isGuestUnderAgentControl(fakeGuest({ owner }).guest)).toBe(false);
  });

  it('a destroyed guest is neither armed nor released', async () => {
    const created = fakeGuest({ owner });
    created.destroy();
    expect(await armGuest(created.guest, 'created')).toBe(false);
    markAgentControl(projectId, taskId);
    releaseAgentControl(created.guest);
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);
    expect(created.webAuthn()).toEqual([]);
  });

  // A user loses the guarantee that forgetting one task's work never strips another task's guard
  // (its pane would reach the OS dialog again mid-run), or that a missing project id drops a mark.
  it('forgetAgentControl with no project id leaves the mark, and forgetting one task leaves another\'s', () => {
    markAgentControl(projectId, taskId);
    markAgentControl(projectId, 'task-2');

    forgetAgentControl(null, taskId);
    forgetAgentControl(undefined, taskId);
    expect(isUnderAgentControl(projectId, taskId)).toBe(true);

    forgetAgentControl(projectId, taskId);
    expect(isUnderAgentControl(projectId, taskId)).toBe(false);
    expect(isUnderAgentControl(projectId, 'task-2')).toBe(true);
  });

  // A user loses a quiet failure: a guest that cannot attach CDP must not be reported as an install
  // defect nor sent WebAuthn commands, and the lane must still load.
  it('armGuest returns false, sends nothing and reports nothing when the debugger cannot attach', async () => {
    const { guest, webAuthn, attach } = fakeGuest({ owner, attachFails: true });
    expect(await armGuest(guest, 'lane')).toBe(false);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(webAuthn()).toEqual([]);
    expect(hoisted.reports).toEqual([]);
  });

  // A user loses a false defect report on every guest that closes mid-install (a pane closed or a
  // task moved while the agent was arming it).
  it.each([
    ['armGuest', async (guest: WebContents) => armGuest(guest, 'drive')],
    ['armAttachedGuest', async (guest: WebContents) => {
      attachDebugger(guest);
      return armAttachedGuest(guest, 'drive');
    }],
  ])('%s reports nothing when the guest is destroyed while the install is in flight and then fails', async (_name, arm) => {
    const { guest, destroy, release } = fakeGuest({ owner, held: [ADD] });
    const armed = arm(guest);
    await flush();
    destroy();
    release(ADD, 'reject');
    expect(await armed).toBe(false);
    expect(hoisted.reports).toEqual([]);
  });
});

describe('removeVirtualAuthenticator with an install in flight', () => {
  // A user loses their own passkey sign-in: a disable sent before the install's add lands is undone
  // by the add, leaving the person's pane on the virtual authenticator.
  it('waits for the install, then sends the disable, when nothing re-armed', async () => {
    const { guest, webAuthn, release } = fakeGuest({ held: [ADD] });
    attachDebugger(guest);
    void ensureVirtualAuthenticator(guest);
    const removal = removeVirtualAuthenticator(guest);
    await flush();
    expect(methodsOf(webAuthn())).toEqual(['WebAuthn.enable', ADD]);

    release(ADD, 'resolve');
    await removal;
    expect(methodsOf(webAuthn())).toEqual(['WebAuthn.enable', ADD, 'WebAuthn.disable']);
  });

  // A user loses nothing but a stray command on a dead debugger, so this pins only the early exit
  // after the wait.
  it('sends no disable when the guest is destroyed during the wait', async () => {
    const { guest, webAuthn, release, destroy } = fakeGuest({ held: [ADD] });
    attachDebugger(guest);
    void ensureVirtualAuthenticator(guest);
    const removal = removeVirtualAuthenticator(guest);
    await flush();
    destroy();
    release(ADD, 'resolve');
    await removal;
    expect(methodsOf(webAuthn())).toEqual(['WebAuthn.enable', ADD]);
  });

  // A user loses the agent's passkey cover mid-drive: a stale install settling must not clear the
  // re-armed install's state, or the next drive sees no authenticator and the dialog returns.
  it('keeps a re-armed install when the stale install fails, and a later removal still disables', async () => {
    const { guest, webAuthn, release } = fakeGuest({ held: [ADD] });
    attachDebugger(guest);
    void ensureVirtualAuthenticator(guest);
    const removal = removeVirtualAuthenticator(guest);
    const rearm = ensureVirtualAuthenticator(guest);
    await flush();

    release(ADD, 'reject');
    await removal;
    await flush();
    expect(hasVirtualAuthenticator(guest)).toBe(true);

    release(ADD, 'resolve');
    expect(await rearm).toBe(true);
    await flush();
    await removeVirtualAuthenticator(guest);
    expect(methodsOf(webAuthn())).toContain('WebAuthn.disable');
  });

  // A user loses the guarantee that a removal waits for the install that is really in flight: a
  // stale success marking the new install ready sends the disable ahead of its add.
  it('does not treat a pending re-armed install as ready when the stale install succeeds', async () => {
    const { guest, webAuthn, release } = fakeGuest({ held: [ADD] });
    attachDebugger(guest);
    void ensureVirtualAuthenticator(guest);
    const firstRemoval = removeVirtualAuthenticator(guest);
    void ensureVirtualAuthenticator(guest);
    await flush();

    release(ADD, 'resolve');
    await firstRemoval;
    await flush();

    const secondRemoval = removeVirtualAuthenticator(guest);
    expect(methodsOf(webAuthn()), 'the disable must wait for the second install').not.toContain('WebAuthn.disable');

    release(ADD, 'resolve');
    await secondRemoval;
    expect(methodsOf(webAuthn()).filter((method) => method === 'WebAuthn.disable')).toHaveLength(1);
  });

  // A user loses nothing visible: it pins the early exit so a closed guest is never sent a command.
  it('sends nothing to an armed guest that was destroyed before the call', async () => {
    const { guest, webAuthn, destroy } = fakeGuest();
    attachDebugger(guest);
    await ensureVirtualAuthenticator(guest);
    destroy();
    await removeVirtualAuthenticator(guest);
    expect(methodsOf(webAuthn())).toEqual(['WebAuthn.enable', ADD]);
  });
});

describe('the owner a pane passes on its webview', () => {
  /** What Electron hands `will-attach-webview` for a `webpreferences` attribute. */
  function parsedPreferences(attribute: string | undefined): Record<string, unknown> {
    const preferences: Record<string, unknown> = { sandbox: true };
    for (const entry of attribute?.split(',') ?? []) {
      const [name, value] = entry.split('=');
      preferences[name.trim()] = value?.trim() ?? true;
    }
    return preferences;
  }

  // A key main cannot read back leaves the pane unowned: never armed for an agent, never detached
  // for a person.
  it.each([
    ['a task', 'task-1'],
    ['a Command Terminal', commandTerminalBrowserOwner('project-1', 'slot-1')],
    ['a key with every separator the attribute uses', 'a,b=c d%2C"]'],
  ])('round-trips %s, and leaves no trace in the preferences', (_name, ownerKey) => {
    const preferences = parsedPreferences(guestOwnerPreference('project-1', ownerKey));
    expect(takeGuestOwner(preferences)).toEqual({ projectId: 'project-1', ownerKey });
    expect(preferences).toEqual({ sandbox: true });
  });

  it('answers null for a webview that is not a pane, and for a value it did not write', () => {
    expect(guestOwnerPreference(null, 'task-1')).toBeUndefined();
    expect(takeGuestOwner({})).toBeNull();
    for (const value of [true, 'task-1', '%', encodeURIComponent('["project-1"]'), encodeURIComponent('["project-1",7]'), encodeURIComponent('["",""]')]) {
      expect(takeGuestOwner({ kangenticOwner: value }), String(value)).toBeNull();
    }
  });
});
