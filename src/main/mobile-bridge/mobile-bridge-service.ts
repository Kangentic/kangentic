import { EventEmitter } from 'node:events';
import {
  bytesToHex,
  capabilitySetFromArray,
  derivePairingSlotId,
  deriveSessionSlotId,
  encodePairingQrPayload,
  PROTOCOL_VERSION,
  rosterDeviceCapabilitySet,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type CapabilityVerb,
  type PairingQrPayload,
  type RosterDeviceEntry,
  type ShortAuthenticationString,
} from '@kangentic/protocol';
import { isGenuineEncryptionAvailable } from '../boards/shared/auth';
import { trackFeatureUsed } from '../analytics/usage';
import { trackEvent } from '../analytics/analytics';
import { validateRelayUrl } from '../../shared/mobile-bridge/relay';
import { englishText } from '../../shared/i18n/english';
import { translateText } from '../i18n/main-i18n';
import { commandTerminalDisplayName } from '../../shared/command-terminal/command-terminal-name';
import { isCommandTerminalSession, isDesignAgentSession, isShellPaneSession, isWorkflowAgentSession } from '../../shared/sessions/session-owner';
import type { MobileAccessLevel, MobileBridgeStatus, MobileBridgeTransportState, MobileDeviceConnectionState } from '../../shared/types';
import { capabilitiesForLevel, levelForCapabilities, sameVerbSet } from '../../shared/mobile-bridge/mobile-permission-levels';
import { sendEvent } from './handlers/send-event';
import { DevQuickPair } from './dev-quick-pair';
import { DiffWatcher } from '../git/diff-watcher';
import { loadBridgeIdentity, loadOrCreateBridgeIdentity, type BridgeIdentity } from './identity';
import {
  loadRoster,
  revokeDevice as revokeDeviceInRoster,
  setDeviceCapabilities as setDeviceCapabilitiesInRoster,
  setDeviceDisplayName as setDeviceDisplayNameInRoster,
} from './roster-store';
import { PairingService, sanitizeDeviceName } from './pairing/pairing-service';
import { createTransport } from './transport/transport-factory';
import { BridgeSession, MessageEncodeError, responseTooLargeRefusal, type RekeyHoldReleaseReason } from './session/bridge-session';
import { startMainLoopBlockProbe, takeRequestSpans } from './request-spans';
import { FORCED_REDIAL_DESCRIPTIONS, type ForcedRedialReason } from './session/forced-redial-reason';
import { SubscriptionRegistry } from './session/subscription-registry';
import { CapabilityRouter, notGrantedResponse } from './capability-router';
import { mobileBridgeReporter } from './mobile-bridge-report';
import { registerCapabilityHandlers } from './handlers';
import { terminalStreamKeyFor, TERMINAL_STREAM_KEY_PREFIX } from './handlers/read-stream';
import { sizeGuardKeyFor } from './handlers/terminal-size-guard';
import { SessionLifecycleBoardFeed } from './session-lifecycle-feed';
import { QueuePlaceFeed } from './queue-place-feed';
import { readQueueSnapshot } from '../ipc/helpers/queue-snapshot';
import { SpawnProgressFeed } from './spawn-progress-feed';
import { PushRegistrationStore } from './push/push-registration-store';
import { collectConnectedDeviceIds, PushNotifier } from './push/push-notifier';
import { DesignAgentHold } from '../notifications/design-agent-hold';
import { SpawnStallWatcher } from './push/spawn-stall-watcher';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { isRunningWorkflowStepTask } from '../workflows/workflow-home';
import type { IpcContext } from '../ipc/ipc-context';
import { RefusalError } from '../../shared/error-reporting/refusal';

export interface MobileBridgeConfig {
  enabled: boolean;
  relayUrl: string;
}

/** MobileBridgeStatus is defined once, in src/shared/types.ts (the renderer needs the same shape) - this file only builds and returns it. */

/**
 * RelayClient cycles connecting<->reconnecting on a 500ms backoff while a
 * relay is unreachable; without coalescing, every device's transport flap
 * would fire 'stateChanged' (which the renderer answers with a status +
 * devices re-fetch) up to twice a second. A device's relayState is always
 * readable synchronously via getStatus() regardless of this window - only
 * the CHANGE NOTIFICATION is throttled, not the value itself.
 */
const RELAY_STATE_EMIT_WINDOW_MS = 500;

const BOARD_SUBSCRIPTION_KEY_PREFIX = 'board:';

/**
 * The subscription keys each verb opens (see each handler's key function:
 * read-stream.ts, read-board.ts, read-diff.ts, terminal-size-guard.ts), so a
 * narrowed grant can close what the lost verb left open. Removing a
 * `stream:` key also clears its `stream-terminal:` marker. A verb that opens
 * no subscription has no entry. A new subscribing verb adds its prefix here,
 * or narrowing leaves its stream running.
 */
const SUBSCRIPTION_KEY_PREFIXES_BY_VERB: Partial<Record<CapabilityVerb, readonly string[]>> = {
  'read-stream': ['stream:'],
  'read-board': [BOARD_SUBSCRIPTION_KEY_PREFIX],
  'read-diff': ['diff:'],
  'interactive-terminal': ['terminal-size:'],
};

/**
 * A frame the session could not open is a diagnostic edge worth a line, but
 * the blind relay is a named adversary and a garbage flood would otherwise
 * write one line per frame. One line per device per window, carrying the
 * count it swallowed.
 */
const FRAME_REJECTED_LOG_WINDOW_MS = 10_000;

/**
 * A phone request whose desktop share (handler plus encode, seal and hand-off
 * to the socket) reaches this logs one `warn` line naming where the time went.
 * `warn` because log-mirror.ts persists it on every build, so the line is in a
 * user's report without Persist Console Logs. The phone measures the whole
 * round trip; this line is the desktop's part of it, so the gap between the two
 * is time on the wire or in the relay.
 */
const SLOW_REQUEST_WARN_MS = 750;

/**
 * The transition lines that persist on every build (log-mirror.ts keeps `warn`
 * unconditionally). The relay's once-a-minute park recycle of an absent phone
 * normally never reaches them: the session holds 'offline' through a reconnect
 * shorter than its RECONNECT_GRACE_MS, so '-> reconnecting' means the relay
 * link was down longer than that, an outage or a slow dial.
 */
const CONNECTION_STATES_LOGGED_AT_WARN: ReadonlySet<MobileDeviceConnectionState> = new Set(['offline', 'reconnecting', 'closed']);

/**
 * Per-run gate for the `mobile_bridge_forced_redial` event, mirroring the
 * restart-policy and gpu-health precedent: at most once per reason per app
 * run, so a flapping network cannot turn one desktop into an event stream
 * and the count still answers the question that matters fleet-wide, which
 * is how many runs meet a socket the OS never reported dead. The reason is
 * a closed enum (see ForcedRedialReason), never free text, so the label set
 * cannot grow. Module-level rather than per service instance: the run is
 * the unit, and the service is constructed once per run anyway.
 */
const forcedRedialReasonsTracked = new Set<ForcedRedialReason>();

function trackForcedRedialOnce(reason: ForcedRedialReason): void {
  if (forcedRedialReasonsTracked.has(reason)) return;
  forcedRedialReasonsTracked.add(reason);
  trackEvent('mobile_bridge_forced_redial', { reason });
}

/** Test seam, mirroring `resetGpuHealthForTests`: the per-run gate is module state, so a suite that asserts the event must clear it between cases. */
export function resetForcedRedialTelemetryForTests(): void {
  forcedRedialReasonsTracked.clear();
}

/**
 * `read-stream/subscribe <requestId> from 441c40f8`: the verb, the payload's
 * `action` when it has one, the FULL requestId (the phone logs it whole, and a
 * truncated one cannot be matched against the phone's own timing of the same
 * request), and the short device id the bridge's other lines use.
 */
function describeRequest(session: BridgeSession, request: CapabilityRequestMessage): string {
  const payload = request.payload;
  const action =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.action === 'string' ? `/${payload.action}` : '';
  return `${request.verb}${action} ${request.requestId} from ${session.deviceId.slice(0, 8)}`;
}

export interface PairedDeviceSummary {
  deviceId: string;
  displayName: string;
  capabilities: CapabilityVerb[];
  /** Persisted beside the roster entry (roster-store.ts `DeviceAccess`). */
  accessLevel: MobileAccessLevel;
  /** The phone the mobile dev rig added (the Dev badge). */
  addedByDevRig: boolean;
  pairedAt: string;
  /** Live, not persisted - per-device connection state, sourced from its open BridgeSession (or 'idle' if none is open yet). Replaces a panel-wide relay indicator with one that answers "is THIS device reachable". */
  connectionState: MobileDeviceConnectionState;
  /** ISO 8601, live, not persisted - when `connectionState` last changed; null before the session opened. */
  connectionStateSince: string | null;
}

/**
 * The long-lived mobile bridge service: owned by IpcContext (constructed
 * in register-all.ts, torn down synchronously in index.ts's
 * clearPendingTimers), modeled on SessionManager/TranscriptionService's
 * shape. Owns the desktop's identity, the signed device roster, the
 * active pairing ceremony (if any), and one live BridgeSession per roster
 * device once `attachContext()` has wired the capability handlers -
 * `syncSessions()` (driven by `reconcile()` and by a successful pairing
 * confirmation) keeps the `sessions` map in step with the roster.
 *
 * Identity creation is deferred to the FIRST deliberate pairing attempt
 * (ensureIdentity(), called only from startPairing()), not the
 * constructor and not any read path (getStatus/listDevices/etc use
 * loadedIdentity(), which never creates one). Merely opening the
 * settings tab or checking status must not have the side effect of
 * generating and persisting a device keypair. Constructing this service
 * never throws even when secure storage is unavailable - getStatus()
 * surfaces that condition for the settings UI instead.
 */
export class MobileBridgeService extends EventEmitter {
  readonly capabilityRouter = new CapabilityRouter();
  private config: MobileBridgeConfig;
  /**
   * The identity and the secure-storage verdict are read through safeStorage's
   * ASYNC API (boards/shared/auth.ts), once per run, by whenStorageReady(). The
   * synchronous readers (getStatus, listDevices, the push notifier's key
   * lookup, the roster edits) serve these cached values; the IPC handlers await
   * whenStorageReady() first so the settings tab never sees the pre-warm state.
   */
  private identity: BridgeIdentity | null = null;
  private secureStorageAvailable = false;
  private storageWarmup: Promise<void> | null = null;
  private launchGrantApplied = false;
  private activePairing: PairingService | null = null;
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly subscriptionsByDevice = new Map<string, SubscriptionRegistry>();
  /**
   * When each device's reported connection state last changed (ISO 8601),
   * written by the same listener that logs the transition, so the row in
   * Settings can say "Offline since 3:17 PM" and a stuck state is visible
   * without reading the log. Dropped with the session.
   */
  private readonly connectionStateSinceByDevice = new Map<string, string>();
  /**
   * Bridge-owned diff watcher, NEVER `IpcContext.diffWatcher` - that
   * instance is shared with the renderer's git-diff panel and is
   * single-watch-per-path, so a bridge subscription teardown would kill
   * the renderer's live watch on the same worktree (and vice versa).
   */
  private readonly diffWatcher = new DiffWatcher();
  /**
   * Dev-only instant pairing for the mobile dev rig. `null` in a production
   * build: constructed only inside `if (__KANGENTIC_DEV__)` in the
   * constructor below, not as an unconditional field initializer, because an
   * unconditional `new DevQuickPair(...)` here would still run (and keep the
   * module reachable, defeating dead-code elimination) in every build - the
   * gate has to wrap the CONSTRUCTION, not just the later reconcile() call.
   */
  private readonly devQuickPair: DevQuickPair | null;
  private ipcContext: IpcContext | null = null;
  /** Feeds session lifecycle edges onto the board-changed bus so phones' board views track spawn/queue/suspend/exit. */
  private sessionLifecycleFeed: SessionLifecycleBoardFeed | null = null;
  /** Queued tasks' places in line, which read-board forwards to phones as task-updated (kept off the board bus). */
  private queuePlaceFeed: QueuePlaceFeed | null = null;
  /** Throttled spawn-progress label changes, which read-board forwards to phones as task-updated (kept off the board bus). */
  private spawnProgressFeed: SpawnProgressFeed | null = null;
  /** Per-device push registrations (Expo token + envelope key), written by the register-push handler and read by the notifier. */
  readonly pushRegistrations = new PushRegistrationStore();
  /** Seals and sends E2E push notifications on permission/turn-complete/crash/plan/stall triggers. */
  private pushNotifier: PushNotifier | null = null;
  private designAgentHold: DesignAgentHold | null = null;
  /** Fires PushNotifier.notifyTaskStalled() when a task's spawn sits in-flight past the stall threshold. */
  private spawnStallWatcher: SpawnStallWatcher | null = null;
  /**
   * The connection signature most recently emitted via 'stateChanged', so
   * RELAY_STATE_EMIT_WINDOW_MS only re-emits on an actual value change, not on
   * every transport flap.
   *
   * It covers the aggregate AND every device's own connection state, because
   * 'stateChanged' tells the renderer to re-read both. Gating on the aggregate
   * alone was the "Connecting... forever" bug: precedence pins the aggregate at
   * 'connected' the moment ANY device connects, so a second device's own
   * transitions never moved it, never notified, and left that row frozen at
   * whatever the last fetch happened to see - stale in both directions.
   */
  private lastEmittedConnectionSignature: string | null = null;
  private relayStateEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private terminalStreamsEmitScheduled = false;
  private lastEmittedTerminalStreamsSignature = '';
  private disposed = false;

  constructor(config: MobileBridgeConfig) {
    super();
    this.config = config;
    this.devQuickPair = __KANGENTIC_DEV__
      ? new DevQuickPair({
          // reconcileDevQuickPair() creates the identity before it enables the
          // quick pair, so the cached one is always there when this is read.
          getIdentity: () => {
            if (!this.identity) throw new Error('Dev quick pair read the identity before it was loaded');
            return this.identity;
          },
          getRelayUrl: () => this.config.relayUrl,
          onRosterChanged: () => {
            void this.syncSessions();
            this.emitStateChanged();
          },
        })
      : null;
  }

  /**
   * Wires the capability-verb handlers to the main-process seams they need
   * (SessionManager, repositories, DiffService, commandHandlers) and stores
   * the context for syncSessions() to use. Called once from register-all.ts
   * after IpcContext is assembled - IpcContext does not exist yet at this
   * service's construction time, so it cannot be a constructor argument.
   * Registers handlers exactly once; never call this more than once.
   */
  attachContext(context: IpcContext): void {
    this.ipcContext = context;
    // The resting park's two questions (see MobileTerminalProbe), answered
    // from the per-device subscription registries the guard and read-stream
    // handlers already maintain through every release path (explicit release,
    // transport drop, revoke, shutdown). A desktop that never pairs never
    // constructs this service's transports or registries, and a session
    // manager with no probe never parks - the unpaired desktop is untouched
    // by the whole mobile terminal feature.
    context.sessionManager.setMobileTerminalProbe({
      isSizeHeld: (sessionId) => this.anyDeviceSubscriptionHas(sizeGuardKeyFor(sessionId)),
      // TERMINAL-wanting subscriptions only, never the bare stream key: the
      // phone holds a list-only stream subscription for EVERY live session
      // whenever it is connected (its activity feed), and answering from
      // `stream:<id>` made the park fire for all of them - which reshaped
      // sessions no phone terminal ever opened and garbled their later panel
      // reveals (observed live 2026-08-02).
      hasStreamSubscriber: (sessionId) => this.anyDeviceSubscriptionHas(terminalStreamKeyFor(sessionId)),
    });
    this.spawnProgressFeed = new SpawnProgressFeed({
      resolveProjectIdForTask: (taskId) => this.findTaskOwner(context, taskId)?.projectId ?? null,
    });
    this.spawnProgressFeed.start();
    this.queuePlaceFeed = new QueuePlaceFeed({
      sessionManager: context.sessionManager,
      readSnapshot: () => readQueueSnapshot(context),
    });
    this.queuePlaceFeed.start();
    registerCapabilityHandlers(this.capabilityRouter, {
      context,
      diffWatcher: this.diffWatcher,
      getSubscriptions: (deviceId) => this.getOrCreateSubscriptions(deviceId),
      pushRegistrations: this.pushRegistrations,
      spawnProgressFeed: this.spawnProgressFeed,
      queuePlaceFeed: this.queuePlaceFeed,
    });
    this.sessionLifecycleFeed = new SessionLifecycleBoardFeed({
      sessionManager: context.sessionManager,
      boardEvents: context.boardEvents,
    });
    this.sessionLifecycleFeed.start();
    const designAgentHold = new DesignAgentHold(context.sessionManager);
    this.designAgentHold = designAgentHold;
    this.pushNotifier = new PushNotifier({
      holdForDesignAgent: designAgentHold.hold,
      sessionManager: context.sessionManager,
      registrationStore: this.pushRegistrations,
      boardEvents: context.boardEvents,
      isBridgeEnabled: () => this.config.enabled,
      // Presence = a bridge session reporting 'connected' for that device;
      // the user is already watching from it, so it is never pinged.
      // Deliberately not isEstablished - see collectConnectedDeviceIds's
      // doc comment for the silent-death window that rules it out.
      getConnectedDeviceIds: () => collectConnectedDeviceIds(this.sessions),
      resolveTaskContext: (sessionId) => {
        const projectId = context.sessionManager.getSessionProjectId(sessionId);
        const taskId = context.sessionManager.getSessionTaskId(sessionId);
        if (!projectId || !taskId) return null;
        // A Command Terminal has no task row: its name is the title, and the
        // discriminator tells the phone to open the terminal, not a task.
        const liveSession = context.sessionManager.getSession(sessionId);
        // A workflow's own agent pages no one: it lives in the desktop's
        // Workflows view, which a phone has no screen for, and it raises no
        // desktop notification either.
        if (liveSession && isWorkflowAgentSession(liveSession)) return null;
        // A phone never sees a shell pane (#1302) or a Design agent (#1370).
        if (liveSession && (isShellPaneSession(liveSession) || isDesignAgentSession(liveSession))) return null;
        if (liveSession && isCommandTerminalSession(liveSession)) {
          return {
            projectId,
            taskId,
            taskTitle: commandTerminalDisplayName(liveSession.commandTerminalLabel, liveSession.commandTerminalSlot, translateText),
            sessionKind: 'command-terminal',
          };
        }
        let taskTitle = '';
        let swimlaneId: string | undefined;
        try {
          const task = getProjectRepos(context, projectId).tasks.getById(taskId);
          taskTitle = task?.title ?? '';
          swimlaneId = task?.swimlane_id;
        } catch {
          // report-ok: getProjectDb reports a database that will not open. The
          // push still goes out, without the title and with no lane to clear it by.
        }
        return { projectId, taskId, taskTitle, ...(swimlaneId !== undefined ? { swimlaneId } : {}) };
      },
      // A spawn stall has no session yet, so there is no getSessionProjectId
      // to consult; findTaskOwner scans the project list instead.
      resolveTaskContextByTaskId: (taskId) => {
        const owner = this.findTaskOwner(context, taskId);
        return owner ? { projectId: owner.projectId, taskId, taskTitle: owner.taskTitle, swimlaneId: owner.swimlaneId } : null;
      },
      // Read only for a task with a notification outstanding, on its own
      // board-changed events; a missing row reads as deleted.
      readTaskPlacement: (projectId, taskId) => {
        const repos = getProjectRepos(context, projectId);
        const task = repos.tasks.getById(taskId);
        if (!task) return null;
        return {
          swimlaneId: task.swimlane_id,
          archived: task.archived_at !== null,
          lastMoveOrigin: repos.taskMoves.currentVisit(taskId, task.swimlane_id)?.origin ?? null,
        };
      },
      getDeviceStaticPublicKey: (deviceId) => {
        const identity = this.loadedIdentity();
        if (!identity) return null;
        return loadRoster(identity).devices.find((device) => device.deviceId === deviceId)?.staticPublicKey ?? null;
      },
      isWorkflowStepSession: (sessionId) => {
        const projectId = context.sessionManager.getSessionProjectId(sessionId);
        const taskId = context.sessionManager.getSessionTaskId(sessionId);
        return projectId !== undefined && taskId !== undefined && isRunningWorkflowStepTask(projectId, taskId);
      },
    });
    this.pushNotifier.start();
    this.spawnStallWatcher = new SpawnStallWatcher({
      onStall: (taskId) => this.pushNotifier?.notifyTaskStalled(taskId),
    });
    this.spawnStallWatcher.start();
    // Loads the identity and runs this launch's grant (grantNewVerbsByLevel)
    // before any BridgeSession opens:
    // runSyncSessions() awaits the same warm-up before it opens one.
    void this.whenStorageReady();
  }

  /**
   * Which project owns a task, by scanning every known project's task repo: a
   * task with no session yet has no getSessionProjectId to consult. One
   * indexed lookup per project. Callers are rare by construction: the
   * spawn-stall push (once per stalled spawn) and the spawn-progress feed (once
   * per label, which it keeps until the label clears, and only while a phone
   * watches a board).
   */
  private findTaskOwner(context: IpcContext, taskId: string): { projectId: string; taskTitle: string; swimlaneId: string } | null {
    for (const project of context.projectRepo.list()) {
      try {
        const task = getProjectRepos(context, project.id).tasks.getById(taskId);
        if (task) return { projectId: project.id, taskTitle: task.title, swimlaneId: task.swimlane_id };
      } catch {
        // report-ok: getProjectDb reports a database that will not open. Such a
        // project cannot be shown to own the task, so the scan tries the next one.
      }
    }
    return null;
  }

  /**
   * Resolves the secure-storage verdict and loads the identity, once per run,
   * then runs the launch grant. Every path that needs either awaits
   * this; a failure (say, called before app ready) is logged and the next call
   * tries again.
   */
  whenStorageReady(): Promise<void> {
    if (!this.storageWarmup) {
      this.storageWarmup = this.warmSecureStorage().catch((error: unknown) => {
        // Without the identity nothing pairs and no paired phone connects, and
        // the only sign is this log line. The next call tries again, so the
        // reporter's latch is what keeps a repeat from sending twice.
        mobileBridgeReporter.report(error, { tags: { stage: 'secure_storage' } });
        console.warn('[mobile-bridge] could not read secure storage:', error);
        this.storageWarmup = null;
      });
    }
    return this.storageWarmup;
  }

  private async warmSecureStorage(): Promise<void> {
    this.secureStorageAvailable = await isGenuineEncryptionAvailable();
    if (!this.identity) this.identity = await loadBridgeIdentity();
    if (this.identity && !this.launchGrantApplied) {
      this.launchGrantApplied = true;
      // See the method's own doc comment for why this cannot be a plain roster
      // field mutation.
      this.grantNewVerbsByLevel();
    }
    // A settings tab that rendered before the warm-up re-reads now.
    this.emitStateChanged();
  }

  /** Push a workflow's completion to the paired phones. The notifier sends nothing while the bridge is off. */
  notifyWorkflowComplete(input: { projectId: string; workflowId: string; title: string; taskCount: number }): void {
    this.pushNotifier?.notifyWorkflowComplete(input);
  }

  /**
   * Push a running workflow task that needs the user (a wait on them, a stall) to the paired phones.
   * A wait names its session, and waits itself while the task's Design agent works.
   */
  notifyWorkflowTask(notice: { projectId: string; taskId: string; detail: string; waitingSessionId?: string }): void {
    if (!this.pushNotifier || !this.ipcContext) return;
    const { waitingSessionId, ...input } = notice;
    if (waitingSessionId && this.designAgentHold?.hold(waitingSessionId, () => this.notifyWorkflowTask(input))) return;
    const { taskTitle, swimlaneId } = this.readTaskForPush(this.ipcContext, input.projectId, input.taskId);
    this.pushNotifier.notifyWorkflowTask({ ...input, taskTitle, ...(swimlaneId !== undefined ? { swimlaneId } : {}) });
  }

  /** Push a Notify me automation row's Title and Body to every paired phone. The notifier sends nothing while the bridge is off. */
  notifyAutomation(input: { title: string; body: string; projectId: string; taskId: string }): void {
    // Every Notify me row comes through here, so the task read is skipped while the bridge is off.
    if (!this.pushNotifier || !this.ipcContext || !this.config.enabled) return;
    const { taskTitle } = this.readTaskForPush(this.ipcContext, input.projectId, input.taskId);
    this.pushNotifier.notifyAutomation({ ...input, taskTitle });
  }

  /** A task's title and lane for a push. Best-effort: an unknown title still yields a useful notification. */
  private readTaskForPush(context: IpcContext, projectId: string, taskId: string): { taskTitle: string; swimlaneId: string | undefined } {
    try {
      const task = getProjectRepos(context, projectId).tasks.getById(taskId);
      return { taskTitle: task?.title ?? '', swimlaneId: task?.swimlane_id };
    } catch {
      // report-ok: getProjectDb reports a database that will not open. The push
      // still goes out, without the title and with no lane to clear it by.
      return { taskTitle: '', swimlaneId: undefined };
    }
  }

  /**
   * Brings each paired phone's grant up to its level, once per launch, so a
   * verb an update adds reaches the phones that should have it:
   * - Full control gets every verb.
   * - View only gets exactly the view verbs, a new view verb included.
   * - Custom is left alone. The owner picked each switch, so a new verb stays
   *   off until they turn it on.
   * A phone saved before levels existed reads as Full control (roster-store.ts
   * `DeviceAccess`), which is what every phone held then.
   *
   * Capabilities live inside the Ed25519-signed roster payload
   * (roster-store.ts), so mutating them without re-signing would fail
   * verifyRosterEntry and silently drop the device from the roster on the
   * next load. Routing through the public setDeviceCapabilities (which
   * re-signs) is what makes this safe. At this point no session has opened
   * yet, so in practice this only rewrites the on-disk roster before
   * syncSessions() reads it.
   */
  private grantNewVerbsByLevel(): void {
    const identity = this.loadedIdentity();
    if (!identity) return;
    for (const device of loadRoster(identity).devices) {
      if (device.accessLevel === 'custom') continue;
      const target = new Set<CapabilityVerb>(capabilitiesForLevel(device.accessLevel));
      if (!sameVerbSet(device.capabilities, target)) this.setDeviceCapabilities(device.deviceId, [...target]);
    }
  }

  private getOrCreateSubscriptions(deviceId: string): SubscriptionRegistry {
    let subscriptions = this.subscriptionsByDevice.get(deviceId);
    if (!subscriptions) {
      subscriptions = new SubscriptionRegistry(() => this.scheduleTerminalStreamsEmit());
      this.subscriptionsByDevice.set(deviceId, subscriptions);
    }
    return subscriptions;
  }

  /** Whether ANY paired device currently holds a subscription under this key. */
  private anyDeviceSubscriptionHas(key: string): boolean {
    for (const subscriptions of this.subscriptionsByDevice.values()) {
      if (subscriptions.has(key)) return true;
    }
    return false;
  }

  /**
   * Sessions with a live terminal-WANTING stream subscription on any device -
   * the sessions a phone is actually watching the terminal of, not merely
   * listing in its feed. The renderer suspends the bottom panel's terminal
   * for these (the resting park owns their grid; a panel xterm fitting them
   * to its strip is what produced both the phone's sliver view and the
   * mis-wrapped panel), so it needs to know the set and every change to it.
   */
  terminalStreamedSessionIds(): string[] {
    const sessionIds = new Set<string>();
    for (const subscriptions of this.subscriptionsByDevice.values()) {
      for (const key of subscriptions.keys()) {
        if (key.startsWith(TERMINAL_STREAM_KEY_PREFIX)) sessionIds.add(key.slice(TERMINAL_STREAM_KEY_PREFIX.length));
      }
    }
    return [...sessionIds].sort();
  }

  /**
   * Coalesced per microtask (a re-subscribe fires remove + add back to back;
   * a device drop clears many keys at once) and deduplicated against the
   * last emitted value, so listeners only ever see actual changes.
   */
  private scheduleTerminalStreamsEmit(): void {
    if (this.terminalStreamsEmitScheduled || this.disposed) return;
    this.terminalStreamsEmitScheduled = true;
    queueMicrotask(() => {
      this.terminalStreamsEmitScheduled = false;
      if (this.disposed) return;
      const sessionIds = this.terminalStreamedSessionIds();
      const signature = sessionIds.join(',');
      if (signature === this.lastEmittedTerminalStreamsSignature) return;
      this.lastEmittedTerminalStreamsSignature = signature;
      this.emit('terminalStreamsChanged', sessionIds);
    });
  }

  /** Applies effective config. Called from register-all.ts at startup and from applyRuntimeConfig on every config:set. */
  reconcile(config: MobileBridgeConfig): void {
    const previousRelayUrl = this.config.relayUrl;
    const wasEnabled = this.config.enabled;
    this.config = config;
    if (__KANGENTIC_DEV__) {
      // config.relayUrl is always resolved (see src/shared/mobile-bridge/relay.ts's
      // resolveRelayUrl at both reconcile() call sites) and therefore never
      // '', so there is no longer a meaningful empty-URL case to gate on here.
      this.reconcileDevQuickPair();
    }
    if (!config.enabled && wasEnabled) {
      this.cancelPairing('Mobile bridge disabled');
      this.disposeAllSessions();
      return;
    }
    // A relay URL change while already enabled invalidates every open
    // session's transport (it dials a now-stale address) - dispose and let
    // syncSessions() below reopen each roster device against the new relay.
    if (config.enabled && config.relayUrl !== previousRelayUrl) {
      this.disposeAllSessions();
    }
    void this.syncSessions();
  }

  /**
   * Coalesces concurrent sync requests. Session insertion is synchronous now
   * (openSessionForDevice inserts before its fire-and-forget dial), so the
   * historical duplicate-session race is gone; the coalescing stays because
   * its callers still overlap (reconcile() fires on every config:set, and
   * pairing confirmation calls in independently) and a run in flight must not
   * be interleaved with a second roster diff. A request that arrives mid-run
   * queues exactly one follow-up so the roster is re-diffed after the current
   * pass finishes.
   */
  private syncInFlight: Promise<void> | null = null;
  private syncRequestedDuringRun = false;

  private syncSessions(): Promise<void> {
    if (this.syncInFlight) {
      this.syncRequestedDuringRun = true;
      return this.syncInFlight;
    }
    this.syncInFlight = this.runSyncSessions().finally(() => {
      this.syncInFlight = null;
      if (this.syncRequestedDuringRun) {
        this.syncRequestedDuringRun = false;
        void this.syncSessions();
      }
    });
    return this.syncInFlight;
  }

  /**
   * Diffs the live `sessions` map against the signed roster: opens a
   * BridgeSession for every roster device that does not already have one,
   * and disposes any session whose device fell out of the roster
   * (revocation). Never call directly - go through syncSessions() so
   * overlapping runs are coalesced (reconcile() fires on every config:set
   * and pairing confirmation calls in independently).
   */
  private async runSyncSessions(): Promise<void> {
    if (!this.ipcContext) return;
    await this.whenStorageReady();
    // dispose() can run during the warm-up; a session opened after it would
    // dial a relay transport that nothing will ever close.
    if (this.disposed) return;
    if (!this.config.enabled || !this.secureStorageAvailable) {
      this.disposeAllSessions();
      return;
    }
    const identity = this.loadedIdentity();
    if (!identity) {
      this.disposeAllSessions();
      return;
    }

    const roster = loadRoster(identity);
    const rosterDeviceIds = new Set(roster.devices.map((device) => device.deviceId));
    for (const deviceId of this.sessions.keys()) {
      if (!rosterDeviceIds.has(deviceId)) this.disposeSession(deviceId);
    }

    for (const device of roster.devices) {
      if (this.sessions.has(device.deviceId)) continue;
      this.openSessionForDevice(identity, device);
    }
  }

  private openSessionForDevice(identity: BridgeIdentity, device: RosterDeviceEntry): void {
    const slotId = deriveSessionSlotId(identity.staticKeyPair.publicKey, device.staticPublicKey);
    const transport = createTransport({ relayUrl: this.config.relayUrl, slotId, logLabel: device.deviceId.slice(0, 8) });
    const session = new BridgeSession({
      identity,
      deviceId: device.deviceId,
      remoteStaticPublicKey: device.staticPublicKey,
      capabilities: rosterDeviceCapabilitySet(device),
      transport,
    });
    this.wireSessionListeners(session);
    session.start();
    this.sessions.set(device.deviceId, session);
    // Adoption signal: fires when the bridge is enabled with a paired device
    // (startup sync, reconcile, or a fresh pairing). Deliberately NOT on the
    // transport's 'connected' edge, which re-fires on every reconnect and
    // ~2-minute re-handshake; trackFeatureUsed dedups to once per day anyway.
    trackFeatureUsed('mobile_bridge');
    // A roster session is persistent: the first dial can fail outright (a
    // local relay that is not up yet - the desktop-launched-before-relay
    // case), and RelayClient keeps re-dialing with capped backoff while
    // BridgeSession re-initiates the handshake on every transition into
    // 'connected', so the link self-heals whenever the relay appears.
    // Bailing on a failed first dial (the previous behavior) left the
    // bridge permanently disconnected until the user toggled it off and
    // on. The reconnect loop cannot leak: session.dispose() closes the
    // transport (revocation, disable, shutdown all route through it).
    // Unlike a pairing ceremony's transport, this attempt is never
    // meaningless while the device stays in the roster.
    void transport.connect().catch((error: unknown) => {
      // The transport's own backoff loop owns recovery from here. A dial that
      // never opened is a `RelayDialError`, which the reporter skips as the
      // network or the relay. RelayClient reports its own two defects where it
      // throws them (`relay_url`, `relay_socket_build`), so they arrive here
      // marked and are skipped. This is for a transport that rejects with
      // anything else, after which the device never connects.
      mobileBridgeReporter.report(error, { tags: { stage: 'roster_dial' } });
    });
  }

  /**
   * Routes every decoded capability-request through the router and sends
   * the response back. Non-request message types (heartbeat,
   * capability-response, event) are inbound-to-phone-only and ignored here.
   */
  private wireSessionListeners(session: BridgeSession): void {
    const deviceId = session.deviceId;
    session.on('message', (message) => {
      if (message.type !== 'capability-request') return;
      // Taken here, right after the session decrypted and decoded the frame,
      // so the slow-request line starts at the desktop's first sight of it.
      const receivedAtMs = performance.now();
      const stopBlockProbe = startMainLoopBlockProbe();
      void this.capabilityRouter.dispatch(message, session).then((response) => {
        this.sendCapabilityResponse(session, message, this.withdrawFeedOpenedAfterNarrowing(session, message, response), receivedAtMs, stopBlockProbe);
      });
    });
    // The session already answered the phone (see BridgeSession's
    // refuseUnsupportedVerb); this is the desktop-side trace, so a log shows
    // "the phone asked for a verb this build lacks" next to the update it needs.
    session.on('unsupportedVerb', ({ verb }: { requestId: string; verb: string }) => {
      console.warn(`[mobile-bridge] Device ${deviceId.slice(0, 8)} sent verb "${verb}", which this desktop does not support - refused`);
    });
    session.on('remoteClosed', () => {
      // Synchronous half: stop pushing events into a dead channel now.
      this.subscriptionsByDevice.get(deviceId)?.dispose();
      this.subscriptionsByDevice.delete(deviceId);
      // A Final is only ever the phone's deliberate unpair (its Unpair
      // button; never backgrounding, reconnect, or an app kill - those stay
      // silent), so the device is dropped outright: roster, push
      // registration, session. Deferred a microtask because this listener
      // fires from inside the session's own frame handling and the drop
      // disposes that very session; the sessions-map guard makes a second
      // Final, or a drop that already happened, a no-op. Deliberately no
      // goodbye echo at a peer that already left.
      queueMicrotask(() => {
        if (this.sessions.get(deviceId) !== session) return;
        this.dropDevice(deviceId);
      });
    });
    session.on('peerAbsent', () => {
      // The SILENT departure (backgrounding, lost network, OS kill) sends no
      // Final frame, so 'remoteClosed' never fires for it - yet the phone's
      // subscriptions are just as dead. Without this, the stream-terminal
      // marker outlived the phone: the resting park stayed armed and the
      // bottom panel's tab stayed dropped for a device the desktop itself
      // showed as offline, healing only when the phone happened to return.
      // Same recovery contract as 'remoteClosed': re-arm on reconnect.
      this.subscriptionsByDevice.get(deviceId)?.dispose();
      this.subscriptionsByDevice.delete(deviceId);
    });
    session.on('transportState', () => this.scheduleRelayStateEmit());
    // The per-device badge tracks establishment and peer presence, not just
    // the transport, so it moves on edges 'transportState' never sees (a
    // completed handshake, a spent presence probe, an expired reconnect
    // hold). Scheduling from both is free - the signature check dedupes.
    //
    // The same event is the one place every lifecycle edge passes through,
    // so it is also where the desktop's connection trace is written: one
    // line per CHANGE of the reported state (present -> absent and back, the
    // transport edges, establishment), never per event. Until 2026-09-18
    // nothing in the bridge logged a transport edge, and a router restart
    // that left every relay socket half-open for 31 minutes had to be
    // reconstructed from NIC events and Get-NetTCPConnection.
    const label = deviceId.slice(0, 8);
    let lastLoggedConnectionState: MobileDeviceConnectionState = session.connectionState;
    this.connectionStateSinceByDevice.set(deviceId, new Date().toISOString());
    session.on('connectionState', () => {
      this.scheduleRelayStateEmit();
      const next = session.connectionState;
      if (next === lastLoggedConnectionState) return;
      const line = `[mobile-bridge] device ${label} ${lastLoggedConnectionState} -> ${next} (transport ${session.transportState})`;
      lastLoggedConnectionState = next;
      this.connectionStateSinceByDevice.set(deviceId, new Date().toISOString());
      if (CONNECTION_STATES_LOGGED_AT_WARN.has(next)) console.warn(line);
      else console.log(line);
    });
    session.on('established', () => {
      console.log(`[mobile-bridge] device ${label} handshake established`);
    });
    // Frames a rekey held for the phone's reply (BridgeSession.rekeyHeldFrames).
    // 'established' and 'dispose' are routine; 'deadline', 'overflow',
    // 'read-failed' and 'send-failed' sealed them under the old keys after the
    // phone may already have switched, so they are the lines to look for next
    // to a phone request that timed out.
    session.on('rekeyHoldReleased', ({ frames, heldMs, reason }: { frames: number; heldMs: number; reason: RekeyHoldReleaseReason }) => {
      const line = `[mobile-bridge] device ${label} rekey held ${frames} frame(s) for ${heldMs} ms, released (${reason})`;
      if (reason === 'established' || reason === 'dispose') console.log(line);
      else console.warn(line);
    });
    session.on('handshakeFailed', (error: unknown) => {
      console.warn(`[mobile-bridge] device ${label} handshake failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    session.on('forcedRedial', (reason: ForcedRedialReason) => {
      console.warn(`[mobile-bridge] device ${label} forcing a redial: ${FORCED_REDIAL_DESCRIPTIONS[reason]}`);
      trackForcedRedialOnce(reason);
    });
    // Negative infinity rather than 0 so the first rejected frame always
    // opens a window, whatever the clock reads (a fake clock near the epoch
    // would otherwise swallow it).
    let frameRejectedWindowStartedAt = Number.NEGATIVE_INFINITY;
    let frameRejectedSuppressed = 0;
    session.on('frameRejected', (error: unknown) => {
      const now = Date.now();
      if (now - frameRejectedWindowStartedAt < FRAME_REJECTED_LOG_WINDOW_MS) {
        frameRejectedSuppressed += 1;
        return;
      }
      // "since the previous line", not "in the last N s": the suppressed
      // frames landed inside the window that line opened, however long ago
      // that was, and the next line can come minutes later.
      const suffix = frameRejectedSuppressed > 0 ? ` (${frameRejectedSuppressed} more since the previous line)` : '';
      frameRejectedWindowStartedAt = now;
      frameRejectedSuppressed = 0;
      console.warn(`[mobile-bridge] device ${label} rejected a frame: ${error instanceof Error ? error.message : String(error)}${suffix}`);
    });
  }

  /**
   * Sends one capability response and writes the slow-request line when the
   * desktop's share of the round trip reaches SLOW_REQUEST_WARN_MS.
   *
   * A response the protocol cannot encode (over its frame caps, which a big
   * terminal seed can reach) is replaced with a short refusal and a `warn`
   * line, so the phone fails fast instead of waiting out its own timeout. The
   * encode runs before anything is sealed (MessageEncodeError), so the refusal
   * goes out on the same stream without desyncing the phone's receive counter.
   * Any other send failure is the session dropping mid-dispatch, which the
   * transport's own lines cover.
   */
  private sendCapabilityResponse(
    session: BridgeSession,
    request: CapabilityRequestMessage,
    response: CapabilityResponseMessage,
    receivedAtMs: number,
    stopBlockProbe: () => number,
  ): void {
    const handledAtMs = performance.now();
    let frameBytes: number | undefined;
    try {
      frameBytes = session.sendMessage(response);
    } catch (error) {
      // Any other failure is the session dropping mid-dispatch, which the
      // transport's own lines cover. A response this side built past the
      // protocol's caps is a defect in what the verb answered, so it is
      // reported, with the verb (a fixed word) and nothing of the payload.
      if (error instanceof MessageEncodeError) {
        mobileBridgeReporter.report(error, { tags: { stage: 'response_encode', verb: request.verb } });
        console.warn(`[mobile-bridge] response to ${describeRequest(session, request)} not sent: ${error.message}; answered with a refusal`);
        try {
          session.sendMessage(responseTooLargeRefusal(request.requestId));
        } catch {
          // report-ok: the session dropped between the two sends, and the phone's own
          // request timeout covers a refusal that never left.
        }
      }
    }
    const sentAtMs = performance.now();
    // Taken on every request, slow or not, so the registry never holds a
    // finished request's spans and no probe keeps ticking.
    const spans = takeRequestSpans(session.deviceId, request.requestId);
    const longestMainLoopBlockMs = stopBlockProbe();
    if (sentAtMs - receivedAtMs < SLOW_REQUEST_WARN_MS) return;
    const parts = [`handler ${Math.round(handledAtMs - receivedAtMs)} ms`, ...spans, `send ${Math.round(sentAtMs - handledAtMs)} ms`];
    if (typeof frameBytes === 'number') parts.push(`${Math.round(frameBytes / 1024)} kB frame`);
    const bufferedBytes = session.transportBufferedBytes;
    // Rounded up, so a few stalled bytes never read as "0 kB still buffered".
    if (typeof bufferedBytes === 'number' && bufferedBytes > 0) parts.push(`${Math.ceil(bufferedBytes / 1024)} kB still buffered`);
    parts.push(`longest main-loop block ${longestMainLoopBlockMs} ms`);
    console.warn(`[mobile-bridge] slow request ${describeRequest(session, request)}: ${parts.join(', ')}`);
  }

  /**
   * The system resumed from sleep: every roster session decides for itself
   * whether its socket is worth keeping (BridgeSession.resumeFromSleep). The
   * pairing transport is deliberately left alone; its ceremony has its own
   * timeouts and error path.
   */
  resumeAllSessions(reason: string): void {
    if (this.sessions.size === 0) return;
    const outcomes = { redialed: 0, probed: 0, skipped: 0 };
    for (const session of this.sessions.values()) outcomes[session.resumeFromSleep(reason)] += 1;
    console.log(`[mobile-bridge] ${reason}: redialed ${outcomes.redialed}, probed ${outcomes.probed}, skipped ${outcomes.skipped} of ${this.sessions.size} device session(s)`);
  }

  /**
   * Send one presence probe on every roster session, for a wake hint rather
   * than proof (the screen unlocking): a healthy session pays one rekey, a
   * dead one fails its budget in ~10 s and redials on the evidence. A parked
   * slot with its initiation still buffered sends nothing (see
   * BridgeSession.probePresenceNow), and the line says how many actually did,
   * so a quiet unlock with every phone away writes nothing at all.
   */
  probeAllPresence(reason: string): void {
    let probed = 0;
    for (const session of this.sessions.values()) if (session.probePresenceNow()) probed += 1;
    if (probed === 0) return;
    console.log(`[mobile-bridge] ${reason}: probed ${probed} of ${this.sessions.size} device session(s)`);
  }

  /**
   * Precedence connected > connecting > reconnecting > closed, so any one
   * healthy device reads as healthy overall; 'idle' when there are no
   * sessions. Deliberately excludes the ephemeral pairing transport (see
   * startPairing()) - it has its own error surface via 'pairingEnded', and
   * including it would flap this steady-state field during every pairing
   * ceremony. Reads each session's relayLinkState, so a reconnect shorter
   * than the session's hold leaves it, and the 'stateChanged' signature, alone.
   */
  private aggregateRelayState(): MobileBridgeTransportState {
    if (this.sessions.size === 0) return 'idle';
    const states = new Set<MobileBridgeTransportState>();
    for (const session of this.sessions.values()) states.add(session.relayLinkState);
    if (states.has('connected')) return 'connected';
    if (states.has('connecting')) return 'connecting';
    if (states.has('reconnecting')) return 'reconnecting';
    if (states.has('closed')) return 'closed';
    return 'idle';
  }

  /**
   * Everything a 'stateChanged' asks the renderer to re-read that can change
   * without a deliberate roster mutation: the aggregate plus each device's own
   * connection state. Device order is fixed by the map's insertion order being
   * irrelevant here - the pairs are sorted - so the signature is stable.
   */
  private connectionSignature(): string {
    const perDevice = [...this.sessions.entries()]
      .map(([deviceId, session]) => `${deviceId}:${session.connectionState}`)
      .sort();
    return `${this.aggregateRelayState()}|${perDevice.join(',')}`;
  }

  /**
   * Coalesces bursts of per-session connection churn into at most one
   * 'stateChanged' emission per RELAY_STATE_EMIT_WINDOW_MS, and only when
   * something actually changed - not a plain debounce (which would
   * reset on every flap and could delay delivery indefinitely under
   * sustained backoff churn), a throttle: the first change in a window
   * schedules a check at the end of that window, and further changes
   * during the window are absorbed into it.
   */
  private scheduleRelayStateEmit(): void {
    if (this.relayStateEmitTimer) return;
    this.relayStateEmitTimer = setTimeout(() => {
      this.relayStateEmitTimer = null;
      const signature = this.connectionSignature();
      if (signature === this.lastEmittedConnectionSignature) return;
      // Hand over the signature just computed rather than making
      // emitStateChanged() rebuild an identical one.
      this.emitStateChanged(signature);
    }, RELAY_STATE_EMIT_WINDOW_MS);
    this.relayStateEmitTimer.unref?.();
  }

  /**
   * The ONLY way this service emits 'stateChanged'. Rebaselines
   * lastEmittedConnectionSignature so the throttle above always compares
   * against what the renderer was last actually told.
   *
   * A bare this.emit('stateChanged') leaves that baseline stale, and the
   * throttle then suppresses a later REAL transition as a no-op change. The
   * concrete failure: connect device A (baseline := 'connected'), revoke it
   * (direct emit, aggregate now 'idle', baseline still 'connected'), pair
   * device B - when B reaches 'connected' the throttle compares 'connected'
   * against the stale 'connected', suppresses, and the indicator stays stuck
   * on "Connecting..." forever.
   *
   * Its direct callers (rename / revoke / capabilities / pairing confirmed /
   * dev quick pair) reach this BYPASSING the throttle, and only rebaseline as
   * a side effect - they may have their own preconditions, but none of them is
   * the signature. The signature is a throttle input, not an emit precondition:
   * it covers connection state, not displayName or capabilities, so routing
   * those callers through scheduleRelayStateEmit() "for consistency" would
   * silently swallow a rename.
   *
   * `signature` is an optimization only: the throttle passes the value it just
   * computed. Omit it anywhere the current signature has not already been built.
   */
  private emitStateChanged(signature?: string): void {
    this.lastEmittedConnectionSignature = signature ?? this.connectionSignature();
    this.emit('stateChanged');
  }

  private disposeSession(deviceId: string): void {
    this.sessions.get(deviceId)?.dispose();
    this.sessions.delete(deviceId);
    this.subscriptionsByDevice.get(deviceId)?.dispose();
    this.subscriptionsByDevice.delete(deviceId);
    this.connectionStateSinceByDevice.delete(deviceId);
  }

  /** In-flight identity creation, shared by concurrent ensureIdentity() callers. */
  private identityCreation: Promise<BridgeIdentity> | null = null;

  /**
   * Creates a new identity if none exists. Only called from startPairing() and
   * the dev quick pair - deliberate user actions - never from a read path.
   * Concurrent callers share ONE creation: creating is async now, and two
   * first-ever "Pair a device" clicks each generating and saving a keypair left
   * one ceremony signing the roster with a key that was not the one on disk, so
   * after a restart the roster failed to verify and the phone was dropped.
   */
  private async ensureIdentity(): Promise<BridgeIdentity> {
    await this.whenStorageReady();
    if (this.identity) return this.identity;
    if (!this.identityCreation) {
      this.identityCreation = loadOrCreateBridgeIdentity()
        .then((identity) => {
          this.identity = identity;
          return identity;
        })
        .finally(() => {
          this.identityCreation = null;
        });
    }
    return this.identityCreation;
  }

  /**
   * The identity WITHOUT creating one: the one whenStorageReady() loaded, or
   * null before it has. Merely checking status, listing devices, or opening the
   * settings tab must never have the side effect of generating and persisting a
   * new device keypair - only startPairing() (a deliberate "Pair a device"
   * click) does that.
   */
  private loadedIdentity(): BridgeIdentity | null {
    return this.identity;
  }

  /**
   * Dev builds only. Enables the quick pair once secure storage is confirmed and
   * the identity exists (creating it, which is as deliberate as "Pair a
   * device"), because the quick pair reads that identity synchronously.
   */
  private reconcileDevQuickPair(): void {
    // Lets esbuild strip this body from production, as it strips DevQuickPair.
    if (!__KANGENTIC_DEV__) return;
    const devQuickPair = this.devQuickPair;
    if (!devQuickPair) return;
    if (!this.config.enabled) {
      devQuickPair.reconcile(false);
      return;
    }
    void (async () => {
      await this.whenStorageReady();
      if (this.disposed) return;
      if (!this.config.enabled || !this.secureStorageAvailable) {
        devQuickPair.reconcile(false);
        return;
      }
      await this.ensureIdentity();
      // dispose() stopped the quick pair; do not restart it.
      if (this.disposed) return;
      devQuickPair.reconcile(true);
    })().catch((error: unknown) => {
      // report-ok: dev builds only. This body returns at once when __KANGENTIC_DEV__ is
      // false, so no packaged build reaches it, and the developer reads this warning.
      console.warn('[mobile-bridge] dev quick pair could not start:', error);
    });
  }

  getStatus(): MobileBridgeStatus {
    const secureStorageAvailable = this.secureStorageAvailable;
    let identityFingerprint: string | null = null;
    let pairedDeviceCount = 0;
    if (secureStorageAvailable) {
      const identity = this.loadedIdentity();
      if (identity) {
        identityFingerprint = bytesToHex(identity.staticKeyPair.publicKey);
        pairedDeviceCount = loadRoster(identity).devices.length;
      }
    }
    return {
      enabled: this.config.enabled,
      secureStorageAvailable,
      identityFingerprint,
      relayUrl: this.config.relayUrl,
      pairedDeviceCount,
      pairingInProgress: this.activePairing !== null,
      // Computed fresh every call - only the CHANGE NOTIFICATION
      // ('stateChanged') is throttled, never the value itself.
      relayState: this.aggregateRelayState(),
    };
  }

  listDevices(): PairedDeviceSummary[] {
    const identity = this.loadedIdentity();
    if (!identity) return [];
    return loadRoster(identity).devices.map((device) => ({
      deviceId: device.deviceId,
      displayName: device.displayName,
      capabilities: device.capabilities,
      accessLevel: device.accessLevel,
      addedByDevRig: device.addedByDevRig,
      pairedAt: device.pairedAt,
      connectionState: this.sessions.get(device.deviceId)?.connectionState ?? 'idle',
      connectionStateSince: this.connectionStateSinceByDevice.get(device.deviceId) ?? null,
    }));
  }

  renameDevice(deviceId: string, displayName: string): void {
    const identity = this.loadedIdentity();
    if (!identity) throw new RefusalError(`No such paired device: ${deviceId}`);
    // Same clamp and control-character filter the pairing path applies to the
    // phone-supplied name: a rename lands in the same signed roster entry and
    // the same settings list, so it cannot be the unguarded way in.
    setDeviceDisplayNameInRoster(identity, deviceId, sanitizeDeviceName(displayName));
    this.emitStateChanged();
  }

  revokeDevice(deviceId: string): void {
    // The goodbye goes FIRST: dropDevice() disposes the session and closes
    // its transport, after which no frame can leave. sendGoodbye() guards
    // establishment and transport state itself and never throws, so an
    // unreachable phone simply gets no goodbye and discovers the revocation
    // through its own sustained-silence heuristic instead.
    this.sessions.get(deviceId)?.sendGoodbye();
    this.dropDevice(deviceId);
  }

  /**
   * The teardown half of revocation, shared by the user's own revoke (which
   * says goodbye first) and the phone's inbound unpair Final (which must NOT
   * echo a goodbye back at a peer that just left).
   */
  private dropDevice(deviceId: string): void {
    // A revoked device must stop receiving pushes too, unconditionally -
    // before the identity guard, so a registration can never outlive its
    // device under any teardown ordering.
    this.pushRegistrations.remove(deviceId);
    const identity = this.loadedIdentity();
    if (!identity) return; // No identity means no roster, so nothing to revoke.
    revokeDeviceInRoster(identity, deviceId);
    this.disposeSession(deviceId);
    // Revocation = drop from the roster AND rotate channel keys (see
    // roster-store.ts's revokeDevice doc comment). Rotating the desktop's
    // own static key also invalidates every OTHER paired device's ability
    // to complete a KK handshake, since KK requires both sides to already
    // know the CURRENT static key - an actual rotation + re-provisioning
    // flow for any remaining paired devices is Phase 2/3 scope once there
    // is more than a single paired device to reason about in practice.
    // Phase 1 ships the roster-side "drop" half.
    this.emitStateChanged();
  }

  /**
   * Saves a phone's permissions and the level they read as: an exact preset
   * set is that preset, anything else is Custom. The level decides what each
   * launch grants (`grantNewVerbsByLevel`).
   *
   * A connected phone feels the change at once. Every request is checked
   * against `session.capabilities`, but a subscription opened before the
   * change keeps flowing on its own, so the ones a lost verb opened are
   * closed here, and a lost `register-push` drops the push registration (the
   * notifier never consults the grant). Each board the phone was watching is
   * told `grant-changed`, so it re-reads `grantedCapabilities`. That includes a
   * board whose feed just closed because the phone lost `read-board`: its
   * re-read meets the refusal, instead of the board sitting frozen. A phone
   * watching no board (it lost `read-board` earlier, so every feed is gone) is
   * told on every project instead, or getting Boards back would reach it only
   * at its next reconnect.
   *
   * When the roster cannot be read, the save is dropped (roster-store's
   * `deviceToChange` tells the user) but the live session still changes, so a
   * narrowing takes hold now even though the saved grant lags.
   */
  setDeviceCapabilities(deviceId: string, capabilities: CapabilityVerb[]): void {
    const identity = this.loadedIdentity();
    if (!identity) throw new RefusalError(`No such paired device: ${deviceId}`);
    const nextCapabilities = capabilitySetFromArray(capabilities);
    const grant = [...nextCapabilities];
    const session = this.sessions.get(deviceId);
    // Read before the save below rewrites it. The session's live set when the
    // phone has one, else the saved grant: a phone that is not connected can
    // still hold a push registration.
    const savedDevice = loadRoster(identity).devices.find((device) => device.deviceId === deviceId);
    const previousCapabilities = session?.capabilities ?? capabilitySetFromArray(savedDevice?.capabilities ?? []);
    setDeviceCapabilitiesInRoster(identity, deviceId, grant, levelForCapabilities(grant));
    if (session) session.capabilities = nextCapabilities;
    const lostVerbs = [...previousCapabilities].filter((verb) => !nextCapabilities.has(verb));
    // Taken before the close, so a board whose feed closes still hears why.
    const watchedProjectIds = this.watchedBoardProjectIds(deviceId);
    this.closeSubscriptionsForLostVerbs(deviceId, lostVerbs);
    if (lostVerbs.includes('register-push')) this.pushRegistrations.remove(deviceId);
    if (session && !sameVerbSet(previousCapabilities, nextCapabilities)) {
      this.announceGrantChanged(session, watchedProjectIds.length > 0 ? watchedProjectIds : this.allProjectIds());
    }
    this.emitStateChanged();
  }

  /** Tears down every open subscription a verb the phone just lost had opened. */
  private closeSubscriptionsForLostVerbs(deviceId: string, lostVerbs: readonly CapabilityVerb[]): void {
    const subscriptions = this.subscriptionsByDevice.get(deviceId);
    if (!subscriptions || lostVerbs.length === 0) return;
    const lostPrefixes = lostVerbs.flatMap((verb) => SUBSCRIPTION_KEY_PREFIXES_BY_VERB[verb] ?? []);
    if (lostPrefixes.length === 0) return;
    for (const key of subscriptions.keys()) {
      if (lostPrefixes.some((prefix) => key.startsWith(prefix))) subscriptions.remove(key);
    }
  }

  /**
   * A feed request checks the grant on arrival, then awaits (read-diff's file
   * list, read-stream's seed) before it opens its subscription. A narrowing
   * that lands in that wait closes nothing, since the feed is not open yet, so
   * it is closed here once the handler returns, and the phone gets the refusal
   * it would have got had it asked a moment later. Only a verb that opens a
   * feed is checked: an action such as move-task already ran under the grant it
   * held, and its answer stays true.
   */
  private withdrawFeedOpenedAfterNarrowing(
    session: BridgeSession,
    request: CapabilityRequestMessage,
    response: CapabilityResponseMessage,
  ): CapabilityResponseMessage {
    const verb = request.verb;
    if (session.capabilities.has(verb) || SUBSCRIPTION_KEY_PREFIXES_BY_VERB[verb] === undefined) return response;
    this.closeSubscriptionsForLostVerbs(session.deviceId, [verb]);
    return notGrantedResponse(request);
  }

  /** The projects whose board this phone has a live feed for. */
  private watchedBoardProjectIds(deviceId: string): string[] {
    const subscriptions = this.subscriptionsByDevice.get(deviceId);
    if (!subscriptions) return [];
    return subscriptions
      .keys()
      .filter((key) => key.startsWith(BOARD_SUBSCRIPTION_KEY_PREFIX))
      .map((key) => key.slice(BOARD_SUBSCRIPTION_KEY_PREFIX.length));
  }

  /** Every project this desktop has, for a grant change a phone with no board feed must still hear. Empty before the IPC context attaches. */
  private allProjectIds(): string[] {
    return this.ipcContext ? this.ipcContext.projectRepo.list().map((project) => project.id) : [];
  }

  /** Tells a phone its grant changed, once per board named. */
  private announceGrantChanged(session: BridgeSession, projectIds: readonly string[]): void {
    for (const projectId of projectIds) {
      sendEvent(session, { kind: 'board', projectId, payload: { change: 'grant-changed', ids: [] } });
    }
  }

  async startPairing(): Promise<{ qrPayload: PairingQrPayload; qrUri: string }> {
    if (!this.config.enabled) throw new RefusalError('Mobile bridge is not enabled');
    if (this.activePairing) {
      // Supersede rather than throw: this is what makes "Pair a device"
      // self-heal after the pairing panel was closed mid-ceremony without a
      // cancel ever reaching the main process (a stale ceremony used to
      // wedge every future click on this guard until an app restart).
      this.cancelPairing('Superseded by a new pairing attempt');
    }
    // Both reconcile() call sites resolve relayUrl through resolveRelayUrl()
    // before it ever reaches this.config, so this should be unreachable in
    // practice - it is insurance against minting a QR the phone will refuse,
    // not the primary validation path.
    const relayValidation = validateRelayUrl(this.config.relayUrl);
    // Thrown, so English, like the prefix it follows (`docs/architecture/i18n.md`).
    if (!relayValidation.ok) throw new RefusalError(`Cannot start pairing: ${englishText(relayValidation.reason)}`);

    const identity = await this.ensureIdentity();
    // The bridge can be disabled or shut down during that await. The checks at
    // the top ran before it, so repeat them, or a ceremony and its relay
    // transport start for a bridge that is off.
    if (this.disposed) throw new RefusalError('Mobile bridge service is shutting down');
    if (!this.config.enabled) throw new RefusalError('Mobile bridge is not enabled');
    // ensureIdentity() awaits, so a second click can have started its own
    // ceremony in the gap. Supersede it here as above, or the first one's
    // transport would stay open with nothing left to close it.
    if (this.activePairing) this.cancelPairing('Superseded by a new pairing attempt');
    const pairingService = new PairingService(identity);
    const token = pairingService.mintToken();
    this.activePairing = pairingService;

    // Derived, never the token itself: the slot travels in cleartext in the
    // relay URL, and the token is the Noise PSK. See derivePairingSlotId().
    const slotId = derivePairingSlotId(token.token);
    const transport = createTransport({ relayUrl: this.config.relayUrl, slotId, logLabel: 'pairing' });

    pairingService.on('sas', (payload: { sas: ShortAuthenticationString; phoneStaticPublicKeyHex: string }) => {
      this.emit('pairingSas', payload);
    });
    pairingService.once('confirmed', (payload: { deviceId: string; displayName: string }) => {
      this.activePairing = null;
      // Close the ephemeral pairing transport on the SUCCESS path too - it
      // used to be closed only on cancelled/failed, leaking a live
      // RelayClient reconnecting against a consumed-token slot for the rest
      // of the process's lifetime after every successful pairing.
      transport.close();
      this.emitStateChanged();
      this.emit('pairingConfirmed', payload);
      // The freshly-paired device is now in the roster; open its
      // BridgeSession immediately rather than waiting for the next
      // config-driven reconcile() (which may not happen again this run).
      void this.syncSessions();
    });
    pairingService.once('cancelled', (payload: { reason: string }) => {
      this.activePairing = null;
      transport.close();
      this.emit('pairingEnded', { ...payload, kind: 'cancelled' });
    });
    pairingService.once('failed', (payload: { reason: string }) => {
      this.activePairing = null;
      transport.close();
      this.emit('pairingEnded', { ...payload, kind: 'failed' });
    });

    try {
      await transport.connect();
    } catch (error) {
      // Close the transport we just created before rethrowing: RelayClient
      // arms an internal reconnect timer on a failed dial, so abandoning it
      // here (it is not stored on `this`, so dispose() cannot reach it)
      // would leak a permanent reconnect loop against a now-meaningless slot.
      transport.close();
      // Clear the pointer ONLY if it still refers to this ceremony. A
      // concurrent startPairing() can supersede us while connect() is in
      // flight: its cancel path closes THIS transport, which is exactly what
      // rejected the dial above, and it has already installed its own
      // PairingService. Nulling unconditionally here would orphan that live
      // ceremony - pairingInProgress would read false, cancelPairing() would
      // no-op against it, and the next startPairing() would skip the
      // supersede branch and leak a second live ceremony alongside it.
      if (this.activePairing === pairingService) this.activePairing = null;
      throw error;
    }
    if (this.activePairing !== pairingService) {
      // Superseded while connect() was in flight, but the dial happened to
      // resolve anyway. Do not arm a ceremony nothing points at any more.
      transport.close();
      throw new RefusalError('Pairing was superseded by a new pairing attempt');
    }
    pairingService.start(transport);

    const qrPayload: PairingQrPayload = {
      desktopStaticPublicKey: identity.staticKeyPair.publicKey,
      pairingToken: token.token,
      relayAddress: this.config.relayUrl,
      expiresAt: new Date(token.expiresAt).toISOString(),
      protocolVersion: PROTOCOL_VERSION,
    };
    return { qrPayload, qrUri: encodePairingQrPayload(qrPayload) };
  }

  cancelPairing(reason = 'Cancelled by user'): void {
    this.activePairing?.cancel(reason);
    this.activePairing = null;
  }

  private disposeAllSessions(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    for (const subscriptions of this.subscriptionsByDevice.values()) subscriptions.dispose();
    this.subscriptionsByDevice.clear();
  }

  /** Synchronous, per synchronous-shutdown.md: no async work, no timers left un-cleared. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.relayStateEmitTimer) {
      clearTimeout(this.relayStateEmitTimer);
      this.relayStateEmitTimer = null;
    }
    this.devQuickPair?.stop();
    this.sessionLifecycleFeed?.dispose();
    this.sessionLifecycleFeed = null;
    this.queuePlaceFeed?.dispose();
    this.queuePlaceFeed = null;
    this.spawnProgressFeed?.dispose();
    this.spawnProgressFeed = null;
    this.pushNotifier?.dispose();
    this.pushNotifier = null;
    this.designAgentHold?.dispose();
    this.designAgentHold = null;
    this.spawnStallWatcher?.dispose();
    this.spawnStallWatcher = null;
    this.cancelPairing('Mobile bridge service shutting down');
    this.disposeAllSessions();
    this.diffWatcher.closeAll();
  }

  /**
   * Release this service's `fs.watch` handles at or under `pathPrefix`, ahead
   * of that directory being deleted.
   *
   * Exists because the bridge deliberately owns a DiffWatcher separate from
   * `IpcContext.diffWatcher` (see the field's comment), so releasing only the
   * IPC one before a worktree removal would leave half the handles armed over
   * a deleted directory - which on Windows spins a CPU core until close().
   * A phone left on a task's diff view holds such a subscription with no
   * renderer involvement at all.
   */
  releaseDiffHandlesUnder(pathPrefix: string): void {
    this.diffWatcher.releaseUnder(pathPrefix);
  }
}
