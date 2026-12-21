import { TaskRepository } from '../../db/repositories/task-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { AutomationRunRepository } from '../../db/repositories/automation-run-repository';
import { AttachmentRepository } from '../../db/repositories/attachment-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { HandoffRepository } from '../../db/repositories/handoff-repository';
import { TransitionEngine } from '../../transition-engine/transition-engine';
import { getProjectDb } from '../../db/database';
import { interpolateTemplate, interpolateTaskTemplate, resolveTaskTemplateVars } from '../../agent/shared';
import { trackEvent } from '../../analytics/analytics';
import { reportPreflightFailure } from '../../pty/agent-launch-report';
import { resolveDefaultBaseBranch } from '../handlers/git-stats-capture';
import { getDevPortForTask } from '../../dev-ports/dev-port-allocator';
import { agentRegistry } from '../../agent/agent-registry';
import { placeOfRecord } from '../../agent/shared/cli-target';
import { resolveBrowserAutomationConfig } from '../../browser/browser-automation-config';
import { buildSessionHistoryReference } from '../../agent/handoff/session-history-reference';
import { DEFAULT_AGENT, NEVER_AUTO_SPAWN_ROLES } from '../../../shared/types';
import type { Task, Swimlane, Project, AutoCommandMode, LaunchStartPath } from '../../../shared/types';
import { createFirstMessageGate } from '../../automations/first-message-gate';
import { showAutomationNotification } from '../../automations/shared/show-automation-notification';
import { reportAutomationFailures } from './automation-failures';
import type { IpcContext } from '../ipc-context';
import { isAbortError } from '../../shared/abort-utils';
import { isHeldPause } from '../../transition-engine/held-pause';
import { idlePauseLiftReporter, isLiftableIdlePause } from './idle-pause-lift';
import { runSpawnPreamble, previewSpawnPreamble, projectModelDefaultsApply } from '../../transition-engine/spawn-preamble';
import { isResumeEligible } from '../../transition-engine/spawn-intent';
import { resolveIsolatedSwimlaneId, resolveForceFresh } from '../../transition-engine/session-isolation';
import { resolveEffectiveAutoCommand, resolveColumnMessage, applyProfileToLane } from '../../transition-engine/column-strategy';
import { canTaskRunAutomations } from '../../../shared/automations/automation-manifest';
import { loadTaskProfile } from './task-profile';
import { buildCommandInjectionVerifier } from '../../transition-engine/injection-plan';
import { textLeftToType } from '../../transition-engine/resume-prompt-delivery';
import type { CommandVerifier } from '../../transition-engine/terminal-submit-scheduler';
import { reportAutoCommandOutcome } from './auto-command-outcome';
import { oweMessagesWhileQueued, unlessStillOwed } from './owed-message-delivery';
import type { PendingPrompt } from '../../automations/shared/automation-adapter';
import { revisingSentRun } from '../../automations/sent-message-runs';
import { awaitQueuedSessionStart, deliverAgentMessageInBackground, deliverOpeningPromptAndWait, isSlashCommand, OPENING_BOOT_SCREEN_WAIT_MS, OPENING_INPUT_WAIT_MS, pasteAgentMessageInBackground } from '../../automations/turn-end/agent-message-delivery';
import type { EarlyAgentHandle } from '../../transition-engine/early-agent';
import { isWorktreeCreationInFlight } from '../../git/worktree-creation-registry';
import {
  claimHeldMessages,
  commitWhenSessionRuns,
  composeOpeningMessage,
  holdUndeliveredOpening,
  pasteHeldAfterTurn,
  settleClaimFromReport,
  type HeldClaim,
} from '../../held-messages/held-messages';
import type { AgentStartReport } from '../../automations/automation-runner';
import { emitSpawnProgress, createProgressCallback, clearSpawnProgress } from '../../transition-engine/spawn-progress';
import { ensureTaskWorktree, ensureTaskBranchCheckout, notifyConversationExpired, notifySpawnBlocked, type InitScriptMode } from './task-git';
import { createExpiredRecapSources } from '../../transition-engine/expired-recap-sources';
import { getProjectRepos } from './project-repos';
import { handlerStepReporter } from './handler-step-report';
import { withTaskLock } from '../task-lifecycle-lock';
import { registerResumeController, releaseResumeController } from '../handlers/session-resume-controllers';
import { runWithProjectLogContext } from '../../diagnostics/project-log-context';
import { checkAutomationConditions, type ConditionCheckDeps } from '../../automations/condition-check/condition-check';
import { automationAgentDeps } from './automation-agent-deps';
import { backgroundCallSink } from './background-call-sink';
import { readWorkflowPromptFacts } from '../../workflows/workflow-prompt-facts';
import { configuredDesignGuide } from '../../artifacts/design-guide-delivery';
import { designGuideInEffect } from '../../../shared/artifacts/design-guide-changes';
import { readCommitsSince, readWorktreeHead } from '../../git/worktree-head';
import type { IsolatedRunRecord } from '../../db/repositories/session-repository';
import type { SessionRecord } from '../../../shared/types';
import type { InjectionReport } from '../../transition-engine/terminal-submit-scheduler';
import { forgetRecapSession, markRecapSession, whenRecapTurnEnds } from '../../automations/turn-end/recap-turns';
import { trackMessageDelivery } from '../../automations/turn-end/turn-end-passes';
import { readSessionFinalReply } from '../../automations/turn-end/final-reply-reader';
import {
  formatReturnRecap,
  gatherReturnRecap,
  mainConversationLeftAt,
  returnRecapOpeningFor,
  RETURN_RECAP_BUDGET_MS,
  RETURN_RECAP_REPLY_TIMEOUT_MS,
  RETURN_RECAP_TURN_WAIT_MS,
  withinBudget,
  type ReturnRecapFacts,
} from '../../transition-engine/return-recap';

/**
 * Whether a column may spawn an agent at all, independent of its `auto_spawn`
 * flag: the To Do and Done roles never do. `applyProfileToLane` preserves
 * `role`, so the folded lane is safe to ask.
 *
 * Not the same question as `laneHoldsSession` in
 * `src/renderer/utils/task-progress.ts`, which gates whether the renderer paints
 * an EXISTING session and so refuses To Do only. The two deliberately disagree
 * about `done`: a Done column never starts a new agent, but a Done task keeps
 * its finished row so its scrollback and summary stay readable. Do not unify them.
 */
function laneMaySpawn(lane: Pick<Swimlane, 'role'>): boolean {
  return lane.role === null || !NEVER_AUTO_SPAWN_ROLES.has(lane.role);
}

/**
 * Whether a start into `lane` may run an agent at all, before anything about
 * the task is read: the column's `auto_spawn`, which an explicit user Start
 * lifts, and its role, which nothing lifts (the flag itself can be written onto
 * a role lane over MCP or by a Board Profile fold). `spawnAgent`, the auto-spawn
 * gates and the early launcher all ask it, so they agree on which columns start one.
 */
function laneStartsAgent(lane: Pick<Swimlane, 'auto_spawn' | 'role'>, explicitStart: boolean | undefined): boolean {
  return (Boolean(lane.auto_spawn) || explicitStart === true) && laneMaySpawn(lane);
}

/**
 * Resolve the column-derived spawn overrides handed to
 * `engine.resumeSuspendedSession` and `engine.executeTransition`.
 *
 * model/effort: per-task override (set via the ContextBar popover) wins over the
 * swimlane override, which wins over the project-level default - the user's
 * explicit choice is sticky across column moves and respawns, and the project
 * default is the base fallback below both. Undefined values are returned
 * unchanged so a fully-unset (undefined / undefined / undefined) row produces
 * `undefined` rather than `null` and downstream `?? undefined` coalescing
 * stays a no-op.
 *
 * isolatedSwimlaneId / forceFresh: derived from the destination column's session
 * target + spawn strategy. This is the single resolution site for the spawn path,
 * so every spawn through spawnAgent (normal move, session switch, Phase 3 deferred
 * spawn) lands on the correct track with the correct fresh-vs-resume policy without
 * threading them as separate parameters.
 */
export function resolveSpawnOverrides(
  task: Pick<Task, 'agent_override' | 'model_override' | 'effort_override'>,
  lane: Pick<Swimlane, 'id' | 'agent_override' | 'model_override' | 'effort_override' | 'session_target' | 'session_spawn_strategy'> | null | undefined,
  project?: Pick<Project, 'default_agent' | 'default_model' | 'default_effort'> | null,
): { agent: string; model: string | null | undefined; effort: string | null | undefined; isolatedSwimlaneId: string | null; forceFresh: boolean } {
  // The project-level model/effort fallback is skipped when a task or column
  // overrides the agent away from the project default: those ids are
  // adapter-specific and do not travel. See projectModelDefaultsApply.
  const resolvedAgent = task.agent_override ?? lane?.agent_override ?? project?.default_agent ?? DEFAULT_AGENT;
  const projectFallback = projectModelDefaultsApply(resolvedAgent, project?.default_agent);
  return {
    // The agent the model and effort below were resolved for. The engine runs
    // it when its caller names no agent of its own (an in-place Resume or a
    // settings restart), so one agent's model never reaches another (#821).
    agent: resolvedAgent,
    model: task.model_override ?? lane?.model_override
      ?? (projectFallback ? project?.default_model : undefined),
    effort: task.effort_override ?? lane?.effort_override
      ?? (projectFallback ? project?.default_effort : undefined),
    isolatedSwimlaneId: resolveIsolatedSwimlaneId(lane),
    forceFresh: resolveForceFresh(lane),
  };
}

/**
 * How a failed opening prompt is named where a column's command would be
 * ("<task> did not run its first prompt."). English, as every command text is.
 */
const OPENING_PROMPT_LABEL = 'its first prompt';

/**
 * The run log's detail for a column message whose spawn queued behind the
 * column's agent limit. It rides the spawn's command, which runs at the
 * promotion, or is typed once the agent is up. Read by agents
 * (`kangentic_get_automation_runs`), so English.
 */
export const QUEUED_WITH_THE_AGENT = 'Queued. It goes with the agent, which starts when the column has room.';

/** The run log's reason for a column message not sent because the task's conversation expired. */
const EXPIRED_CONVERSATION_SKIP_REASON = 'Not sent. The agent\'s conversation had expired, so it started a new one from a recap and is waiting for you.';

/** Create a TransitionEngine wired to explicit project context (not singletons). */
export function createTransitionEngine(
  context: IpcContext,
  automations: AutomationRepository,
  automationRuns: AutomationRunRepository,
  tasks: TaskRepository,
  sessionRepo: SessionRepository,
  attachments: AttachmentRepository,
  projectId: string,
  projectPath: string | null,
): TransitionEngine {
  return new TransitionEngine(
    context.sessionManager, context.terminalSubmit, tasks,
    () => {
      const config = context.configManager.getEffectiveConfig(projectPath || undefined);
      const gitConfig = { ...config.git };
      // Overlay board config's defaultBaseBranch (team-shared) onto gitConfig
      const boardDefaultBranch = context.boardConfigManager.getDefaultBaseBranch();
      if (boardDefaultBranch) {
        gitConfig.defaultBaseBranch = boardDefaultBranch;
      }
      const project = context.projectRepo.getById(projectId);
      return {
        permissionMode: config.agent.permissionMode,
        projectPath,
        projectId,
        projectName: project?.name ?? null,
        designGuide: designGuideInEffect(config.artifacts),
        gitConfig,
        mcpServerEnabled: config.mcpServer?.enabled ?? true,
        browserAutomationEnabled: resolveBrowserAutomationConfig(config.browserAutomation).enabled,
        mcpServerUrl: context.mcpServerHandle?.urlForProject(projectId),
        mcpServerToken: context.mcpServerHandle?.token,
        defaultAgent: project?.default_agent ?? DEFAULT_AGENT,
        cliPathOverrides: config.agent.cliPaths,
        executionServers: config.agent.executionServers,
        execution: config.agent.execution,
        launchOptions: config.agent.launchOptions,
      };
    },
    sessionRepo,
    attachments,
    automations,
    automationRuns,
    {
      checkConditions: (input, limits, call) => checkAutomationConditions(conditionCheckDeps(context, projectPath), input, limits, call),
      recapSources: createExpiredRecapSources(projectId),
      onConversationExpired: (notice) => notifyConversationExpired(context, notice),
      readStartHead: async (cwd) => (await readWorktreeHead(cwd)).sha,
    },
  );
}

/** What a Condition check reads from the app: the config (the CLI path the
 *  task's project sets), the agent registry, and where it records its call. */
export function conditionCheckDeps(context: IpcContext, projectPath: string | null): ConditionCheckDeps {
  return { ...automationAgentDeps(context, projectPath), recordCall: backgroundCallSink(context) };
}

export interface AgentSpawnOptions {
  context: IpcContext;
  engine: TransitionEngine;
  tasks: TaskRepository;
  sessionRepo: SessionRepository;
  task: Task;
  fromSwimlaneId: string;
  toLane: Swimlane;
  /**
   * True when this start is not a task's first agent in the column (a move from
   * anywhere but To Do, an unarchive), so the column's first message is not sent.
   */
  skipPromptTemplate?: boolean;
  signal?: AbortSignal;
  /** What started this, when it is not the board: a phone, or the automatic retry. */
  startPath?: LaunchStartPath;
  /** Project ID for handoff context resolution. Resolved from caller's context. */
  projectId?: string;
  /** Project filesystem path for handoff context resolution. */
  projectPath?: string | null;
  /**
   * Attachment repository for the task's project, used to resolve
   * {{attachments}} in the auto_command template context. Every spawnAgent
   * call site already has this from getProjectRepos; omitted only where a
   * caller has no project context, in which case {{attachments}} resolves
   * empty.
   */
  attachments?: AttachmentRepository;
  /**
   * Fallback resume prompt when the destination column has no auto_command.
   * Set by plan-exit auto-moves so a respawned session continues instead of
   * resuming idle; it names the column whose settings restarted the session
   * and asks the agent to proceed with the approved plan. Only delivered on a
   * RESUME of the same agent's conversation - a fresh session, or another
   * agent's conversation on a handoff, has no plan context to continue. The
   * column's auto_command always wins when present.
   */
  continuationPrompt?: string;
  /**
   * Recovery move out of Done: resume the session but do NOT inject the
   * destination column's auto_command (as prompt or keystroke). The session
   * resumes idle, ready for the user to inspect; the NEXT move injects per
   * column config. Set by handleTaskMove when fromLane.role === 'done' and
   * by the unarchive handlers (task-archive.ts, always a move out of Done).
   * Matches startup recovery (resume-suspended.ts), which also resumes
   * without injecting auto_command.
   */
  suppressAutoCommand?: boolean;
  /**
   * A message follows the move that started this agent (a Move to column row's
   * Message, `kangentic_move_task`'s `message`), usually the reply the last
   * column ended on. A return to the main conversation then leaves that reply
   * out of its recap (`return-recap.ts`).
   */
  moveCarriesMessage?: boolean;
  /**
   * The lane whose inherited settings the New Task / Edit dialog displayed
   * when the user configured the task. The Advanced override lock
   * (`lockAdvancedOverridesOnFirstSpawn`) resolves still-inherited fields
   * against THIS lane, never the destination column (whose settings the user
   * never saw in the dialog). Drag moves pass the SOURCE lane (null when it
   * no longer resolves); omit to fall back to `toLane` (creation, promotion,
   * MCP creation, or unarchive directly into a spawn column, where the
   * destination is the lane the user chose).
   */
  settingsSourceLane?: Swimlane | null;
  /**
   * An explicit user gesture asked for this agent: today the phone's
   * `start-session` verb (`handlers/session-start.ts`), the bridge twin of the
   * desktop's Resume button. It bypasses exactly two guards, the column's
   * `auto_spawn` default and the manually-paused check, because both exist to
   * stop an AUTOMATIC spawn from overriding a choice the user made, and an
   * explicit Start is that user changing their mind. Nothing else changes:
   * the To Do / Done role gate still refuses, and the column's enter
   * automations still run.
   *
   * Passed only by a user-initiated path. A create, promote, unarchive,
   * startup, or `reconcileAutoSpawnChange` caller never sets it, or a column
   * flip would silently un-pause a task the user paused.
   */
  explicitStart?: boolean;
  /**
   * The user's Resume of an agent that was paused when its task entered this
   * column (`resumeTaskSession`). A move starts no agent the user paused (nor
   * an idle-paused one, unless the owner made the move: `liftsIdlePause`), so the
   * entry ran only its rows that need no agent; this start does the rest of
   * what the entry would have: the column's own session strategy (a fresh
   * conversation in a column that always starts new, the conversation resumed
   * in one that resumes) and the enter rows that need the agent. After an entry
   * out of Done the caller adds `suppressAutoCommand`, as a recovery move does.
   *
   * It lifts only the held-pause check, which is the pause this Resume ends.
   * The column's `auto_spawn` and the To Do / Done role gate still apply.
   * Passed only by `resumeTaskSession`.
   */
  resumesEntry?: boolean;
  /**
   * The owner moved a task the idle timeout paused (`handleTaskMove`, Priority
   * 4): a drag, a phone move, an agent's move in a turn the owner started, or a
   * Command Terminal's move. The idle pause was Kangentic freeing memory, not the
   * user's choice, so the move starts the agent as it would a running task's:
   * the column's session strategy, its message and its WHOLE enter group (unlike
   * `resumesEntry`, the entry ran none of it).
   *
   * It lifts the held-pause check only for a pause `isLiftableIdlePause` lifts,
   * asked again here under the task lock: a user's Pause, a paused workflow, a
   * workflow recovery or a failed launch made during the move's unlocked worktree
   * phase still holds. The column's `auto_spawn` and the To Do / Done role gate
   * still apply. Passed only by the move path.
   */
  liftsIdlePause?: boolean;
  /**
   * The agent the caller launched while the task's new worktree ran its setup
   * script (`createEarlyAgentLauncher`). The spawn adopts it in place of a
   * fresh launch when the launch it would make matches, and types the opening
   * prompt in; anything else discards it. Settled either way by the time this
   * call returns, so the caller only discards it on its own early exits.
   */
  earlyAgent?: EarlyAgentHandle;
  /**
   * The task's setup script, still running in its worktree while this agent
   * starts on its prompt (`git.holdPromptForInitScript` off). Prefixed to the
   * opening prompt as one English line, so the agent does not run the script's
   * work itself. See `setupStillRunningNote`.
   */
  setupStillRunning?: string;
}

/**
 * The line an agent's opening prompt starts with when the worktree's setup
 * script is still running (`AgentSpawnOptions.setupStillRunning`). English: an
 * agent reads it.
 */
export function setupStillRunningNote(initScript: string): string {
  return `The worktree's setup script is still running in the background: \`${initScript}\`. `
    + 'Do not run it yourself. Commands that need what it installs or builds may fail until it finishes, and you will be told if it fails.';
}

/**
 * Whether a message may follow a fresh spawn's opening template (the column's
 * first message) in the same opening (#1138). Sent after the spawn, a long one
 * waited out the agent's whole first turn, and a short one was typed into it at
 * the scheduler's fallback. A slash command runs only as a prompt's first word,
 * so it never follows anything; it goes after the spawn, or takes the opening
 * slot when the column's first message is off. Nothing follows a first message
 * that is itself a slash command, since text after it would become its
 * arguments. A `deferred` message waits for the first turn to end.
 */
function canFollowTemplate(
  message: string | undefined,
  mode: AutoCommandMode | undefined,
  template: string | undefined,
): message is string {
  return message !== undefined && message.trim() !== '' && mode === 'immediate' && !isSlashCommand(message)
    && !(template !== undefined && isSlashCommand(template));
}

/**
 * Single entry point for spawning or resuming an agent session for a task.
 *
 * Implements the "ensure" pattern: idempotent, safe to call multiple times.
 * 1. Runs configured transition actions (which may spawn via spawn_agent action)
 * 2. Verifies whether a session was created (re-reads from DB)
 * 3. If not, spawns or resumes a session as fallback
 * 4. Schedules auto_command injection when appropriate
 *
 * No-ops when: toLane.auto_spawn is false, task already has a session, or
 * task was deleted mid-operation. AbortError always propagates for cancellation.
 */
export async function spawnAgent(options: AgentSpawnOptions): Promise<void> {
  const { context, engine, tasks, sessionRepo, task, fromSwimlaneId, skipPromptTemplate, signal } = options;

  // Board Profiles: fold the task's profile over the destination column ONCE,
  // here, and shadow `toLane` with the result. Everything below then reads the
  // profile-resolved strategy without threading a parallel argument through each
  // downstream call - which is how one path ends up honoring a profile while
  // another silently ignores it.
  //
  // Only strategy fields are re-pointed; identity (id, name, role, ...) passes
  // through untouched. A task with no profile gets the lane back unchanged, so
  // a board with no profiles behaves exactly as before.
  const toLane = applyProfileToLane(
    options.toLane,
    loadTaskProfile(context, task, options.projectPath),
  ) ?? options.toLane;
  // Resolve the owning project once: used for the default-agent fallback below
  // and to tag every log this spawn emits with [projectName] (see
  // project-log-context.ts). When no project id is supplied the body runs
  // without establishing a new context, inheriting any ambient tag (e.g. from
  // an enclosing task-move).
  const project = options.projectId ? context.projectRepo.getById(options.projectId) : null;

  // NOTE: no dev-server port is reserved here, deliberately.
  //
  // An earlier version leased one per task at spawn. That was backwards: a
  // project configures its OWN ports (angular.json, vite config, a compose
  // file), often several, so a number Kangentic invents is meaningless to it -
  // and reserving one implied a server existed there when nothing had been
  // started. Ports are now RESERVED ON REQUEST, by whoever is about to bind
  // one: see kangentic_reserve_dev_ports.
  //
  // Auto_command template vars for the current task snapshot. defaultBaseBranch
  // is resolved once per spawn (board config -> project/global config ->
  // 'main') so {{baseBranch}} matches resolveDefaultBaseBranch everywhere else
  // it's used, rather than resolving empty for the ~99% of tasks with no
  // per-task base_branch override.
  const resolveAutoCommandVars = (currentTask: Task): Record<string, string> =>
    resolveTaskTemplateVars({
      task: currentTask,
      defaultBaseBranch: resolveDefaultBaseBranch(context, options.projectPath),
      attachmentPaths: options.attachments?.getPathsForTask(currentTask.id) ?? [],
      devPort: getDevPortForTask(currentTask.id),
      projectPath: options.projectPath ?? null,
      projectName: project?.name ?? null,
      // A spawn prompt is not a move; the picker does not offer the move
      // keywords in this context.
      move: null,
      workflow: readWorkflowPromptFacts(currentTask, options.projectId ?? null),
      designGuide: configuredDesignGuide(context.configManager, options.projectPath),
    });

  /**
   * Messages held for the task while no agent ran (src/main/held-messages),
   * claimed as this start begins. They go out in the agent's opening message,
   * after the column's own: on the spawn's command line where it has a prompt
   * slot, or typed with the first message otherwise.
   */
  let heldClaim: HeldClaim | null = null;
  /** The claim went to a delivery or a command-line ride, which settles it. */
  let heldHandedOff = false;
  /** The held text waits to join the next message typed at the agent. */
  let heldJoinsNextMessage = false;
  /** The held text waits for the opening message's turn to end: it is a slash command. */
  let heldAfterLeadTurn = false;
  /** A plan continuation the resume could not carry on its command line, typed after the group. */
  let unsentContinuation: string | null = null;
  /**
   * Task #952: a return recap the resume could not carry on its command line,
   * typed ahead of the next message this start sends (`return-recap.ts`).
   */
  let pendingRecap: string | null = null;
  /**
   * Task #952: set when the return recap is the resume's whole prompt ahead of
   * a slash command. Resolves once the recap's turn ends (true) or the session
   * leaves first (false). The column's message and held messages wait on it.
   * A typed opening waiting in the background (`deferredOpening`) sets it too:
   * only a fresh start has one and only a resume has a recap, so they never meet.
   */
  let recapTurnGate: Promise<boolean> | null = null;
  /** A typed opening waiting in the background. Resolves whether it landed. */
  let deferredOpening: Promise<boolean> | null = null;

  /**
   * Send now, or, behind a return recap, once its turn has ended. A move of the
   * task meanwhile (`supersedeMessageDeliveries`), or the session leaving, sends
   * nothing and calls `dropped` instead. Calls made in order send in order.
   *
   * `send` gets the session to send to: null to send now (the caller's own), or
   * the task's session once the recap's turn ended. That is another session
   * when an account continuation restarted the task on another account during
   * the recap and carried the mark to its replacement (`carryRecapAcross`,
   * task #1147). A task with no session by then sends nothing.
   */
  const afterRecapTurn = (send: (freshlySpawned: boolean, sessionId: string | null) => void, dropped: () => void): void => {
    const gate = recapTurnGate;
    if (gate === null) {
      send(true, null);
      return;
    }
    const controller = new AbortController();
    const release = trackMessageDelivery(task.id, controller);
    let settled = false;
    const settle = (proceed: boolean): void => {
      if (settled) return;
      settled = true;
      controller.signal.removeEventListener('abort', onAbort);
      release();
      if (!proceed || controller.signal.aborted) {
        dropped();
        return;
      }
      const currentSessionId = tasks.getById(task.id)?.session_id ?? null;
      // The recap's turn is over and the session idles: no first edge to wait for.
      if (currentSessionId !== null) send(false, currentSessionId);
      else dropped();
    };
    // A move drops the message at once, not when the recap's turn ends, so
    // its held messages are free for the next start.
    const onAbort = (): void => settle(false);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    void gate.then(settle);
  };

  /**
   * What the task's isolated column sessions did while its main conversation
   * was away, or null when none ran or none left anything to say. Bounded:
   * this runs under the task lock.
   */
  const readReturnRecap = async (mainRecord: SessionRecord, current: Task): Promise<ReturnRecapFacts | null> => {
    let isolatedRuns: IsolatedRunRecord[];
    let columnName: (swimlaneId: string) => string | null;
    try {
      isolatedRuns = sessionRepo.listIsolatedSince(task.id, mainConversationLeftAt(mainRecord));
      if (isolatedRuns.length === 0) return null;
      const swimlanes = getProjectRepos(context, options.projectId).swimlanes;
      columnName = (swimlaneId) => swimlanes.getById(swimlaneId)?.name ?? null;
    } catch (error) {
      // The main conversation comes back with no recap of what its column sessions did.
      handlerStepReporter.report(error, { tags: { area: 'spawn', step: 'return_recap_read' } });
      console.warn(`[spawnAgent] Could not read the column sessions task ${task.id.slice(0, 8)} ran while its conversation was away:`, error);
      return null;
    }
    const cwd = current.worktree_path ?? options.projectPath ?? mainRecord.cwd;
    return withinBudget(gatherReturnRecap(
      // A move that carries its own message usually carries this reply too.
      { cwd, isolatedRuns, includeReplies: options.moveCarriesMessage !== true },
      {
        readCommitsSince,
        readFinalReply: async (run) => {
          const reply = await readSessionFinalReply(
            { sessionId: run.id, agentSessionId: run.agent_session_id },
            sessionRepo,
            RETURN_RECAP_REPLY_TIMEOUT_MS,
          );
          return reply?.text ?? null;
        },
        columnName,
      },
    ), RETURN_RECAP_BUDGET_MS, null);
  };

  /** A message that waited on a return recap's turn and was not sent: the task moved, or the session ended. */
  const droppedAfterRecapReport = (sessionId: string, message: string): InjectionReport => ({
    taskId: task.id,
    sessionId,
    commands: [message],
    outcome: 'cancelled',
    unconfirmedCommands: [message],
    discardedDraft: null,
    interruptedTurn: false,
    escalated: false,
    reason: deferredOpening === null
      ? 'The task moved on, or its agent ended, before the recap turn was over, so the message was not sent.'
      : 'The task moved on, or its opening prompt did not land, so the message was not sent.',
    textReachedAgent: false,
  });

  /**
   * The enter group of a move whose idle-pause lift this spawn declined under
   * the lock, run as the move's held branch runs it (`agentPaused`): rows that
   * need the agent skip with that reason, so nothing is delivered and no agent
   * starts. A drag carries its source lane as `settingsSourceLane`, which is
   * the only caller here, so `{{fromColumn}}` resolves as it would on a spawn.
   */
  const runEnterRowsWithAgentPaused = async (): Promise<void> => {
    try {
      const enterSummary = await engine.executeTransition(task, toLane, 'enter', {
        signal: signal ?? new AbortController().signal,
        agentPaused: true,
        // Every row that would deliver is skipped while the agent is paused.
        deliverToAgent: async () => {},
        showNotification: (input) => showAutomationNotification(context, input),
        onProgress: createProgressCallback(context.mainWindow, task.id),
        fromColumn: options.settingsSourceLane ?? null,
        toColumn: toLane,
      });
      reportAutomationFailures(context, enterSummary, task, options.projectId, 'enter');
    } catch (error) {
      if (isAbortError(error)) throw error;
      // The runner isolates each row, so this is the list itself failing to run.
      console.error('[spawnAgent] Enter automations failed after a declined idle-pause lift:', error);
      idlePauseLiftReporter.report(error);
    }
  };

  const run = async (): Promise<void> => {
  // Guard: if the target column doesn't want agents, no-op. An explicit user
  // Start overrides the column's default, as the desktop's Resume button does.
  // And a To Do or Done column never spawns, whatever its flag says. The move
  // path branches on role before it gets here (task-move.ts), and the startup
  // and reconcile paths gate on NEVER_AUTO_SPAWN_ROLES, but this chokepoint
  // used to honor the flag for a task created, promoted, or restored straight
  // into To Do. The renderer treats a To Do task as sessionless (its card
  // opens the edit form), so a live agent there would be invisible.
  if (!laneStartsAgent(toLane, options.explicitStart)) return;

  // Guard: if the task is held paused (the user paused it, or Kangentic did
  // while it waited on the user), don't auto-resume. Only the owner restarts
  // it: the desktop's Resume button (SESSION_RESUME, which reaches here with
  // `resumesEntry` after the task changed column), a caller passing
  // `explicitStart` (the phone's start-session verb), or, for an idle pause
  // only, the owner's move (`liftsIdlePause`, re-asked here under the lock).
  const latestSession = sessionRepo.getLatestForTask(task.id);
  const ownerMoveLiftsPause = options.liftsIdlePause === true
    && options.projectId !== undefined
    && isLiftableIdlePause(task, options.projectId, latestSession);
  if (isHeldPause(latestSession) && !options.explicitStart && !options.resumesEntry && !ownerMoveLiftsPause) {
    console.log(`[spawnAgent] Skipping auto-spawn for task ${task.id.slice(0, 8)} (paused until the user resumes it)`);
    // The move kept its spawn plan because the pause read as liftable then, so
    // it armed no enter rows of its own. Something held the pause again during
    // the unlocked worktree phase (a paused workflow, a workflow recovery). Run
    // the rows as the move's held branch would have: every row that needs no
    // agent, with the rest skipped until a Resume in this column.
    if (options.liftsIdlePause === true) await runEnterRowsWithAgentPaused();
    return;
  }

  // Shared spawn preamble: lock the Advanced overrides on the task's very
  // first ever spawn, then resolve the target agent ONCE (single source of
  // truth) - a just-locked agent_override is what the resolution picks up,
  // and the in-flight spawn below already resolves against the locked values.
  const { agent: targetAgent, isHandoff } = runSpawnPreamble({
    task,
    hasSessionRecord: latestSession !== undefined,
    settingsLane: options.settingsSourceLane === undefined ? toLane : options.settingsSourceLane,
    destinationLane: toLane,
    project,
    globalPermissionMode: () => context.configManager.getEffectiveConfig(options.projectPath || undefined).agent.permissionMode,
    tasks,
  });

  /**
   * The column the task came FROM, for `{{fromColumn}}` and a webhook payload.
   * A drag move already carries it as the settings-source lane; every other
   * entry point (create, promote, MCP create, unarchive) passes the `'*'`
   * wildcard, which means there is no specific source to name.
   */
  const resolveFromColumn = (): Swimlane | null => {
    if (options.settingsSourceLane) return options.settingsSourceLane;
    if (fromSwimlaneId === '*') return null;
    try {
      return getProjectRepos(context, options.projectId).swimlanes.getById(fromSwimlaneId) ?? null;
    } catch (error) {
      // No project open is a refusal, which the reporter skips, and a database that will
      // not open was marked by the open-failure notifier. What is left is a query that
      // failed: `{{fromColumn}}` then resolves empty in the column's automations. A
      // template variable resolving empty is the right degradation here; refusing to run
      // the automations would not be.
      handlerStepReporter.report(error, { tags: { area: 'spawn', step: 'from_column_read' } });
      return null;
    }
  };

  // What a fresh start in this column opens on: the column's first message, or
  // nothing when this is not the task's first agent here, the row is off, or
  // its Condition misses this task (#1303). Decided once, on first read: its
  // Evaluation rides the enter group's Condition call when there is one.
  const firstMessageGate = createFirstMessageGate({
    lane: toLane,
    task,
    skip: skipPromptTemplate === true,
    checkAlone: (rows, limits) => engine.checkRowConditions(task, toLane, 'enter', rows, { fromColumn: resolveFromColumn(), toColumn: toLane }, limits),
    signal,
  });

  // Handoff also requires a previous session to exist, a project context,
  // and the target column's handoff_context toggle to be enabled (default: false).
  // When disabled (default), the agent change is still detected but no context
  // is packaged - the new agent starts fresh with just the task title/description.
  const hasHandoffContext = toLane.handoff_context !== false
    && isHandoff
    && options.projectId !== undefined
    && sessionRepo.getLatestForTask(task.id) !== null;

  console.log(`[spawnAgent] task=${task.id.slice(0, 8)} targetAgent=${targetAgent} isHandoff=${isHandoff} hasHandoffContext=${hasHandoffContext}`);

  // --- Handoff path: locate source session file and spawn target agent ---
  if (hasHandoffContext) {
    // Guard: hasHandoffContext implies isHandoff which implies task.agent !== null
    const sourceAgent = task.agent!;
    console.log(`[spawnAgent] Handoff: ${sourceAgent} -> ${targetAgent} for task ${task.id.slice(0, 8)}`);
    emitSpawnProgress(context.mainWindow, task.id, 'packaging-handoff');
    signal?.throwIfAborted();

    let handoffPromptPrefix: string | undefined;
    let handoffId: string | undefined;
    const handoffProjectId = options.projectId!;
    const handoffDb = getProjectDb(handoffProjectId);

    try {
      // Locate the source agent's native session history file: where the
      // agent reported writing it, else derived from agent_session_id + cwd.
      const latestSessionRecord = sessionRepo.getLatestForTask(task.id);
      let sessionFilePath: string | null = null;

      if (latestSessionRecord?.agent_session_id) {
        const sourceAdapter = agentRegistry.get(sourceAgent);
        if (sourceAdapter) {
          sessionFilePath = await sourceAdapter.locateSessionHistoryFile(
            latestSessionRecord.agent_session_id,
            latestSessionRecord.cwd,
            // A source CLI that ran in a WSL distro left its history there.
            placeOfRecord(latestSessionRecord),
            latestSessionRecord.transcript_path,
          );
        }
      }

      // Whether the target agent reaches Kangentic's MCP server in the turn this prompt starts, as its adapter declares.
      const targetAdapter = agentRegistry.get(targetAgent);
      const targetHasMcpAccess = targetAdapter?.kangenticMcp !== undefined && targetAdapter.kangenticMcpMissesFirstTurn !== true;

      handoffPromptPrefix = buildSessionHistoryReference({
        sourceAgent,
        sessionFilePath,
        targetHasMcpAccess,
      });

      // Store a handoff record for audit trail.
      try {
        const handoffRepo = new HandoffRepository(handoffDb);
        const handoffRecord = handoffRepo.insert({
          task_id: task.id,
          from_session_id: latestSessionRecord?.id ?? null,
          to_session_id: null, // Filled after target agent spawns
          from_agent: sourceAgent,
          to_agent: targetAgent,
          trigger: 'column_transition',
          session_history_path: sessionFilePath,
        });
        handoffId = handoffRecord.id;
      } catch (handoffDbError) {
        // The handoff still happens, with no row in the audit trail of which agent
        // handed the task to which.
        handlerStepReporter.report(handoffDbError, { tags: { area: 'handoff', step: 'handoff_record' } });
        console.error('[spawnAgent] Failed to store handoff record:', handoffDbError);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // The new agent starts with no pointer to the conversation the last agent had.
      handlerStepReporter.report(error, { tags: { area: 'handoff', step: 'handoff_prepare' } });
      console.error('[spawnAgent] Handoff preparation failed (continuing without context):', error);
    }

    emitSpawnProgress(context.mainWindow, task.id, 'detecting-agent');

    // Messages held for the task go to this agent with the column's message.
    heldClaim = options.projectId ? claimHeldMessages(context, options.projectId, task.id) : null;

    // The column's message now lives in its first enabled `send_message`
    // enter automation rather than in `swimlanes.auto_command`. The task's own
    // MCP-set command still outranks it, which is the precedence
    // `resolveEffectiveAutoCommand` exists to keep identical on every path.
    // A task with its automations disabled is sent no column message on a
    // handoff either; its own auto_command still goes. Read before the spawn,
    // so the message can ride the new agent's opening (#1138, below).
    const taskBeforeSpawn = tasks.getById(task.id) ?? task;
    const resolvedColumnMessage = canTaskRunAutomations(taskBeforeSpawn).ok
      ? resolveColumnMessage(getProjectRepos(context, options.projectId).automations.listForColumn(toLane.id), taskBeforeSpawn)
      : null;
    // A handoff runs no enter group, so nothing here can check a row's
    // Condition or Frequency. Sending a guarded row would skip both; it is
    // left unsent, as the runner leaves a row it cannot check. Task lines are
    // checked in code above, so the first row they match is the column's
    // message: a first message whose Condition stood aside for this task hands
    // the opening to that row, as a fresh start does (#1303).
    const columnMessage = resolvedColumnMessage && !resolvedColumnMessage.guarded ? resolvedColumnMessage : null;
    if (resolvedColumnMessage?.guarded) {
      console.log(`[spawnAgent] Handoff for task ${task.id.slice(0, 8)}: the column's message has a Condition or Frequency limit, so it is not sent.`);
    }
    const taskOverride = taskBeforeSpawn.auto_command?.trim();
    const effectiveAutoCommand = resolveEffectiveAutoCommand(taskBeforeSpawn.auto_command, columnMessage?.message);
    let columnText: string | undefined;
    if (!options.suppressAutoCommand && effectiveAutoCommand?.trim()) {
      // Which interpolator depends on which tier won, and the two genuinely
      // differ. A task's `auto_command` keeps DROP-AND-COLLAPSE, which is the
      // rule `task-template-vars-parity.md` states for it. A column's message
      // is an automation field, and every automation field substitutes
      // literally through the runner's `interpolateAutomationConfig` - which
      // is also what the field's own editor promises, in as many words:
      // "Unknown variable: nope. It will be sent as written."
      //
      // The normal path already splits them exactly here (`takeMessage`
      // swaps a drop-and-collapse task override over a literally-interpolated
      // column row). This branch is the cross-agent handoff, and it used to
      // drop-and-collapse BOTH, so the same message delivered one way on a
      // handoff and another way on every other move.
      const templateVariables = resolveAutoCommandVars(taskBeforeSpawn);
      columnText = taskOverride
        ? interpolateTaskTemplate(effectiveAutoCommand, templateVariables)
        : interpolateTemplate(effectiveAutoCommand, templateVariables);
    }
    const columnMode = columnMessage?.mode ?? 'immediate';
    // No enter group runs on a handoff, so an Evaluation is asked on its own here.
    const firstMessageTemplate = await firstMessageGate.resolve();
    // An Evaluation asked alone may have waited on a model call.
    signal?.throwIfAborted();
    // A message that may follow the template (`canFollowTemplate`) goes in the
    // new agent's opening, after the history pointer (and the task template
    // when there is one), with the held messages after it. Any other goes
    // after the spawn, below.
    const composedOpening = canFollowTemplate(columnText, columnMode, firstMessageTemplate)
      ? composeOpeningMessage(columnText, heldClaim?.text)
      : null;
    const openingInSpawn = composedOpening !== null && !composedOpening.heldAfterTurn ? composedOpening.prompt : undefined;

    let handoffRecapOnly: boolean;
    let handoffUnsentPrompt: string | null;
    try {
      const handoffOutcome = await engine.resumeSuspendedSession(
        task, toLane.permission_mode, firstMessageTemplate === undefined, openingInSpawn, signal,
        targetAgent,
        handoffPromptPrefix,
        { ...resolveSpawnOverrides(task, toLane, project), carriedMessageJoinsTemplate: openingInSpawn !== undefined, firstMessage: firstMessageTemplate },
      );
      // The target agent's own earlier conversation was resumed, and the agent
      // had deleted it: the new session opened on a recap that asks it to
      // summarize and wait, so the column's message below is not sent.
      handoffRecapOnly = handoffOutcome?.recapOnly ?? false;
      // The resume could not carry the pointer to the source agent's history on
      // its command line (`SpawnOutcome.unsentPrompt`), so it is typed in, ahead
      // of the column's message, in the same delivery.
      handoffUnsentPrompt = textLeftToType(handoffOutcome);
    } catch (error) {
      if (isAbortError(error)) throw error;
      // The task changed agents and the new one never started, with no notice on its card.
      handlerStepReporter.report(error, { tags: { area: 'handoff', step: 'handoff_start' } });
      console.error('[spawnAgent] Failed to start handoff session:', error);
      return;
    }

    // Post-spawn: link handoff record to the target session.
    const currentTask = tasks.getById(task.id);
    if (currentTask?.session_id) {
      try {
        if (handoffId) {
          const handoffRepo = new HandoffRepository(handoffDb);
          const targetSessionRecord = sessionRepo.getLatestForTask(currentTask.id);
          if (targetSessionRecord) {
            handoffRepo.updateToSession(handoffId, targetSessionRecord.id);
          }
        }
      } catch (error) {
        // The handoff's audit row never names the session the task was handed to.
        handlerStepReporter.report(error, { tags: { area: 'handoff', step: 'handoff_finalize' } });
        console.error('[spawnAgent] Failed to finalize handoff:', error);
      }

      // An expired conversation's recap withholds the column's message and the
      // held messages, in the opening or after it.
      if (handoffRecapOnly && columnText !== undefined) {
        console.log(`[spawnAgent] Handoff for task ${task.id.slice(0, 8)}: the conversation had expired and the agent is waiting on its recap, so the column's message is not sent.`);
      }
      const sentColumnText = handoffRecapOnly ? undefined : columnText;
      const handoffSessionId = currentTask.session_id;
      const heldText = handoffRecapOnly ? undefined : heldClaim?.text;
      const inOpening = openingInSpawn !== undefined && !handoffRecapOnly;

      let typedMessage: string | undefined;
      let pointerAfterTurn = false;
      let heldAfterTurn = false;
      if (inOpening) {
        // The message and the held messages are in the opening. Whatever the
        // command line could not carry came back to be typed, and it holds
        // them (`textLeftToType`); with nothing left, they rode the line.
        typedMessage = handoffUnsentPrompt ?? undefined;
        if (typedMessage === undefined && heldClaim !== null && heldText !== undefined) {
          commitWhenSessionRuns(context, heldClaim, handoffSessionId);
          heldHandedOff = true;
        }
      } else {
        // One typed delivery: the history pointer the resume could not carry,
        // the column's message, then the held messages (none after an expired
        // conversation's recap, which withholds them as it withholds the column's).
        // Text put ahead of a slash command stops it running, and text after one
        // becomes its arguments, so beside one they are pasted after its turn.
        const opening = composeOpeningMessage(sentColumnText, heldText);
        heldAfterTurn = opening.heldAfterTurn;
        typedMessage = opening.prompt;
        pointerAfterTurn = handoffUnsentPrompt !== null && typedMessage !== undefined && isSlashCommand(typedMessage);
        if (handoffUnsentPrompt !== null && !pointerAfterTurn) {
          typedMessage = typedMessage === undefined ? handoffUnsentPrompt : `${handoffUnsentPrompt}\n\n${typedMessage}`;
        }
      }
      const carried = heldClaim !== null && heldText !== undefined && !heldAfterTurn && !heldHandedOff ? heldClaim : null;
      if (typedMessage !== undefined) {
        // A queued agent's record keeps the column's message until it starts,
        // as `deliverToAgent` keeps one. In the opening, the record's own
        // prompt holds it.
        const queuedColumnText = sentColumnText !== undefined && !inOpening && oweMessagesWhileQueued(context, sessionRepo, {
          sessionId: handoffSessionId,
          swimlaneId: currentTask.swimlane_id,
          messages: [{ message: sentColumnText, mode: columnMode }],
        });
        const reportColumnText = (report: InjectionReport): void => {
          if (sentColumnText === undefined) return;
          reportAutoCommandOutcome(context, tasks, currentTask, report, options.projectId);
          holdUndeliveredOpening(context, {
            projectId: options.projectId,
            taskId: currentTask.id,
            message: sentColumnText,
            report,
            taskStayed: tasks.getById(currentTask.id)?.swimlane_id === currentTask.swimlane_id,
          });
        };
        const reportColumnOutcome = queuedColumnText
          ? unlessStillOwed(sessionRepo, tasks, currentTask.id, reportColumnText)
          : reportColumnText;
        // Keystrokes once the new agent is alive, or, for a message with line
        // breaks, a paste once its first turn ends.
        deliverAgentMessageInBackground(context, {
          taskId: currentTask.id,
          sessionId: handoffSessionId,
          message: typedMessage,
          mode: columnMode,
          verifier: resolveInjectionVerifier(targetAgent, sessionRepo, currentTask.id),
          freshlySpawned: true,
          onOutcome: (report) => {
            reportColumnOutcome(report);
            if (carried) settleClaimFromReport(carried, report, { flushOnRelease: true });
          },
        });
        if (carried) heldHandedOff = true;
      }
      // What waits out the slash command's turn goes as ONE paste, the pointer
      // first: two pastes waiting on the same turn could land in either order.
      const heldAfterLead = heldClaim !== null && heldText !== undefined && heldAfterTurn ? heldClaim : null;
      const afterTurn = [pointerAfterTurn ? handoffUnsentPrompt : null, heldAfterLead?.text ?? null]
        .filter((part): part is string => part !== null);
      if (afterTurn.length > 0) {
        // Only held text alone logs as a held message. The history pointer is
        // not one, so a paste that carries it keeps the automation label.
        const pastesHeldAlone = heldAfterLead !== null && !pointerAfterTurn;
        pasteAgentMessageInBackground(context, {
          taskId: currentTask.id,
          sessionId: handoffSessionId,
          message: afterTurn.join('\n\n'),
          source: pastesHeldAlone ? 'held-message' : 'automation',
          onOutcome: (report) => {
            if (heldAfterLead) {
              settleClaimFromReport(heldAfterLead, report, { flushOnRelease: true });
            } else if (report.outcome !== 'confirmed' && report.outcome !== 'unconfirmed') {
              console.warn(`[spawnAgent] Handoff for task ${currentTask.id.slice(0, 8)}: the history pointer was not pasted (${report.outcome}).`);
            }
          },
        });
        if (heldAfterLead) heldHandedOff = true;
      }
    }
    // A recap-only start, or one that left no session, keeps them held for the
    // next start (the `finally` around this function releases them).
    if (handoffRecapOnly) heldClaim?.release();

    return;
  }

  // --- Normal path: the column's enter automations, then the fallback spawn ---
  //
  // The automations own the ordered list; the spawn is injected into it as
  // `startAgent`, so the agent starts before the FIRST row that needs one
  // rather than at a fixed point in the list. A script row above a message row
  // therefore still runs before the agent exists, which is the order the list
  // shows the user.

  /**
   * The task's own MCP-set `auto_command` outranks the column's first message.
   * That precedence is `resolveEffectiveAutoCommand`'s rule, which exists because
   * the spawn path and the live-injection path once disagreed about it, so a
   * task carrying its own command worked on a cold spawn and was silently
   * dropped on a warm move. Consumed ONCE: a second message row belongs to the
   * column, not the task.
   */
  let pendingTaskOverride: string | null = null;
  if (!options.suppressAutoCommand && task.auto_command?.trim()) {
    pendingTaskOverride = interpolateTaskTemplate(task.auto_command.trim(), resolveAutoCommandVars(task));
  }

  const takeMessage = (message: string): string => {
    if (pendingTaskOverride === null) return message;
    const override = pendingTaskOverride;
    pendingTaskOverride = null;
    return override;
  };

  /**
   * The row whose message the spawn took as its own opening prompt, so
   * `deliverToAgent` does not then type it at the agent a second time.
   */
  let promptTakenFromRow: string | null = null;

  /**
   * Set when a legacy Start agent row opened the agent on an expired
   * conversation's recap alone. That row needs no agent, so the runner asks
   * `startAgent` at the next row that does, which finds the session already
   * there and reports the withhold the row could not.
   */
  let legacyStartReport: AgentStartReport | null = null;

  /**
   * Set once a row in the enter group has started the agent: a legacy Start
   * agent row, or the first row that needs the agent. Neither always sends the
   * task's own command (a Start agent row sends no message, and a Send message
   * row whose message is empty sends nothing), so when no row did, it still has
   * to go out once the group ends.
   */
  let startedAgentInGroup = false;

  /**
   * Type in the opening prompt a spawn's command line could not carry
   * (`SpawnOutcome.typedOpening`), and wait for it, exactly as everything waits
   * behind a prompt that rode the command line. An agent left with no first
   * prompt sits idle, so a failure is said, as a column message that did not
   * run is said; a cancel is the user's own move. Resolves whether it landed.
   *
   * Two waits can outlast a task lock, so each moves to the background. A
   * session the concurrency cap queued has no PTY to type into, and its command,
   * which has no prompt, is what the queue runs, so its opening waits for the
   * promotion, which can take hours. An agent on a boot screen needs a person to
   * answer it, and a paste's Enter would answer it for them, so its opening waits
   * for the input box, after a promotion too. Measured on real Claude, whose
   * approval of external imports held a preview's 28,000 character opening past a
   * minute. This then resolves true at once and `deferredOpening` holds the real
   * answer, for what depends on the opening landing. It is also the gate
   * `afterRecapTurn` holds every later message behind: a row's keystrokes would
   * answer the same screen, and a row's paste could land before the opening or
   * across it.
   *
   * Only the boot screen's wait is a tracked delivery. A move leaves a queued row
   * queued, and its agent still needs this prompt when its turn comes.
   */
  const deliverTypedOpening = async (typedOpening: string): Promise<boolean> => {
    const sessionId = tasks.getById(task.id)?.session_id;
    if (!sessionId) return false;
    const typeOpening = async (typingSignal: AbortSignal | undefined): Promise<boolean> => {
      const notSent = await deliverOpeningPromptAndWait(context, {
        taskId: task.id,
        sessionId,
        prompt: typedOpening,
        verifier: resolveInjectionVerifier(targetAgent, sessionRepo, task.id),
        signal: typingSignal,
      });
      if (notSent === null) return true;
      reportAutoCommandOutcome(context, tasks, task, {
        taskId: task.id,
        sessionId,
        commands: [OPENING_PROMPT_LABEL],
        outcome: notSent.outcome,
        unconfirmedCommands: [OPENING_PROMPT_LABEL],
        discardedDraft: null,
        interruptedTurn: false,
        escalated: false,
        reason: notSent.reason,
      }, options.projectId);
      return false;
    };
    const onBootScreen = async (): Promise<boolean> => {
      const atInput = await context.sessionManager.awaitInputReady(sessionId, OPENING_INPUT_WAIT_MS, signal);
      return !atInput && !signal?.aborted && context.sessionManager.getSession(sessionId)?.status === 'running';
    };
    /** A pause, or a newer session, ended the wait. Neither is a failure to report. */
    const sessionStoodDown = (): boolean => {
      const currentSessionId = tasks.getById(task.id)?.session_id;
      return context.sessionManager.getSession(sessionId)?.status === 'suspended'
        || (Boolean(currentSessionId) && currentSessionId !== sessionId);
    };
    const waitOutBootScreen = async (): Promise<boolean> => {
      // Its own controller: a create has no signal, and a move ending this session
      // is the user's choice, which must not read as an agent that exited.
      const superseded = new AbortController();
      const release = trackMessageDelivery(task.id, superseded);
      const forwardAbort = (): void => superseded.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      try {
        const atInput = await context.sessionManager.awaitInputReady(sessionId, OPENING_BOOT_SCREEN_WAIT_MS, superseded.signal);
        if (!atInput && sessionStoodDown()) return false;
        // Any other way this wait ends, `typeOpening` says so: it sends, or reports why not.
        return await typeOpening(superseded.signal);
      } finally {
        signal?.removeEventListener('abort', forwardAbort);
        release();
      }
    };
    const inBackground = (waiting: Promise<boolean>): void => {
      const opening = waiting.catch((error) => {
        // The agent started and never got its opening prompt: the task's own prompt or its
        // column's message. The reporter skips an abort.
        handlerStepReporter.report(error, { tags: { area: 'spawn', step: 'opening_prompt' } });
        console.error(`[spawnAgent] Task ${task.id.slice(0, 8)}: the deferred opening prompt failed:`, error);
        return false;
      });
      deferredOpening = opening;
      recapTurnGate = opening;
    };
    if (context.sessionManager.getSession(sessionId)?.status === 'queued') {
      inBackground(awaitQueuedSessionStart(context, sessionId, signal).then(async (started) => {
        if (!started) return false;
        if (await onBootScreen()) return waitOutBootScreen();
        return sessionStoodDown() ? false : typeOpening(signal);
      }));
      return true;
    }
    if (!(await onBootScreen())) return typeOpening(signal);
    inBackground(waitOutBootScreen());
    return true;
  };

  const startAgent = async (pendingPrompt?: PendingPrompt): Promise<AgentStartReport | void> => {
    const beforeSpawn = tasks.getById(task.id);
    if (!beforeSpawn || beforeSpawn.session_id) return legacyStartReport ?? undefined;

    console.log(`[spawnAgent] Starting ${targetAgent} for task ${task.id.slice(0, 8)}`);

    // Resume eligibility scoped to the DESTINATION session (agent type +
    // isolated swimlane), mirroring executeSpawnAgent's resolveSpawnIntent. A
    // task-level check (getLatestForTask) would treat a suspended MAIN session
    // as resumable when entering an isolated column, which would mis-route the
    // message and drop it.
    const destinationIsolatedSwimlaneId = resolveIsolatedSwimlaneId(toLane);
    const destinationAdapter = agentRegistry.get(targetAgent);
    const destinationResumeRecord = destinationAdapter
      ? sessionRepo.getLatestForTaskByTypeAndIsolation(task.id, destinationAdapter.sessionType, destinationIsolatedSwimlaneId)
      : undefined;
    const canResumeDestination = isResumeEligible(destinationResumeRecord);

    // A message takes the spawn's INITIAL PROMPT slot whenever the session has
    // no task prompt of its own to run: a resume carries it as the next
    // message, and a promptless fresh spawn (an isolated review column) would
    // otherwise sit at an empty prompt, emit no 'thinking' event, and make the
    // keystroke scheduler wait out its full 30s fallback before the message
    // appears. That reads as "the automation never ran". A column whose first
    // message is off leaves the slot to its own message, a slash command
    // included, which then opens the task's first agent. Where the slot holds
    // the column's first message, a message that may follow it
    // (`canFollowTemplate`) goes in the same opening, after it (`joinsTemplate`).
    // Settled by the enter group's Condition call when it made one, else asked here.
    const firstMessageTemplate = await firstMessageGate.resolve();
    // An Evaluation asked alone may have waited on a model call.
    signal?.throwIfAborted();
    const overrideBeforeTake = pendingTaskOverride;
    const message = takeMessage(pendingPrompt?.message ?? '');
    const promptSlotOpen = canResumeDestination || firstMessageTemplate === undefined;
    // Judged on the message the spawn sends, which a task's own command can
    // replace, with the row's mode.
    const mayFollowTemplate = firstMessageTemplate !== undefined
      && canFollowTemplate(message, pendingPrompt?.mode, firstMessageTemplate);
    const joinsTemplate = mayFollowTemplate && !promptSlotOpen;
    const takesPromptSlot = message !== '' && (promptSlotOpen || joinsTemplate);
    if (takesPromptSlot && pendingPrompt !== undefined) promptTakenFromRow = pendingPrompt.message;

    // The continuation prompt (plan-exit auto-move) says why the session
    // restarted and asks the agent to proceed. It is a resume-only fallback:
    // the column's message is the user's explicit automation and wins, and a
    // fresh spawn has no prior conversation for "proceed" to refer to. A
    // handoff drops it too. The resume check above is scoped to the TARGET
    // agent, so on a handoff it finds that agent's older conversation, which
    // never saw the plan. The handoff-context branch above already passes none.
    const continuation = !takesPromptSlot && canResumeDestination && !isHandoff ? options.continuationPrompt : undefined;
    const lead = takesPromptSlot ? message : continuation;

    // Task #952: the task returns to its main conversation after an isolated
    // column's session (Code Review, then Testing), so the conversation is told
    // what that session did. Only on a resume of the same agent's main
    // conversation: a fresh one has nothing to catch up, a handoff gets the
    // other agent's history, and a recovery move out of Done sends nothing.
    // Messages held for the task join the opening message, after the lead,
    // wherever the opening has room for them: a prompt slot, or after the
    // template when the message follows it. Claimed here, once, as the agent
    // starts; a later start finds them gone. Behind a deferred lead they wait
    // for its turn, as they do behind any slash command.
    if (heldClaim === null && options.projectId) heldClaim = claimHeldMessages(context, options.projectId, task.id);

    const recapFacts = canResumeDestination && destinationResumeRecord !== undefined
      && destinationIsolatedSwimlaneId === null && !isHandoff && !options.suppressAutoCommand && !resolveForceFresh(toLane)
      ? await readReturnRecap(destinationResumeRecord, beforeSpawn)
      : null;
    const recap = recapFacts !== null ? { facts: recapFacts, opening: returnRecapOpeningFor(lead, heldClaim !== null) } : null;
    const recapOpening = recap?.opening ?? null;
    const recapText = recap !== null ? formatReturnRecap(recap.facts, recap.opening) : null;
    // Ahead of a slash command the recap is the whole prompt, and the command
    // goes once the recap's turn ends, through `deliverToAgent`.
    const recapDefersLead = recapOpening === 'before-command';
    if (recapDefersLead) {
      promptTakenFromRow = null;
      pendingTaskOverride = overrideBeforeTake;
    }
    const hasLead = lead !== undefined && lead.trim() !== '';
    // A prefix with no lead goes ahead of the held messages, which join it below.
    const openingLead = recapText === null ? lead : (recapOpening === 'prefix' && hasLead ? `${recapText}\n\n${lead}` : recapText);
    if (recapOpening !== null) {
      console.log(`[spawnAgent] Task ${task.id.slice(0, 8)} returns to its main conversation after a column session of its own; its recap opens the resume (${recapOpening}).`);
    }

    // Behind the template, the held messages follow the column's message.
    const openingCarriesHeld = promptSlotOpen || joinsTemplate;
    const opening = recapDefersLead
      ? { prompt: openingLead, heldAfterTurn: heldClaim !== null }
      : (openingCarriesHeld ? composeOpeningMessage(openingLead, heldClaim?.text) : { prompt: openingLead, heldAfterTurn: false });
    const heldInPrompt = heldClaim !== null && openingCarriesHeld && !opening.heldAfterTurn;

    try {
      // Always pass targetAgent so the column's agent_override is respected.
      // Without it a first-time spawn would fall through to the project default.
      // An agent launched while the worktree's setup script ran is offered to
      // the engine, which adopts it in place of a fresh launch when it matches.
      // The setup note (the script still running, background mode) rides the
      // engine's prompt prefix, as a handoff's pointer does.
      // A slash command in the prompt slot runs only as the prompt's first
      // word, so the note stays off it.
      const setupNote = options.setupStillRunning
        && !(promptSlotOpen && opening.prompt && isSlashCommand(opening.prompt))
        ? options.setupStillRunning
        : undefined;
      const outcome = await engine.resumeSuspendedSession(
        beforeSpawn, toLane.permission_mode, firstMessageTemplate === undefined, opening.prompt, signal,
        targetAgent,
        setupNote,
        {
          ...resolveSpawnOverrides(beforeSpawn, toLane, project),
          earlyAgent: options.earlyAgent,
          startPath: options.startPath,
          // Also where a resume starts over or the column always starts fresh:
          // the engine puts the template in the slot, and the message follows
          // it. Never a recap, which a start-over drops.
          carriedMessageJoinsTemplate: mayFollowTemplate && recapText === null,
          firstMessage: firstMessageTemplate,
        },
      );
      startedAgentInGroup = true;
      // The spawn's command line could not carry its prompt (an adopted early
      // agent, a CLI with no starting prompt, a prompt too long for the line): it
      // goes in now, and everything below waits for it.
      const typedOpening = outcome?.typedOpening ?? null;
      const typedOpeningLanded = typedOpening === null || await deliverTypedOpening(typedOpening);
      // The agent deleted the conversation this move would have resumed, so
      // the task started over from a recap that asks the agent to summarize and
      // wait. The column's messages, the one in the prompt slot included, are
      // not sent; the runner records each as skipped with this reason. Held
      // messages wait for the next start.
      if (outcome?.recapOnly) {
        heldClaim?.release();
        return { withholdMessages: EXPIRED_CONVERSATION_SKIP_REASON };
      }
      // A message the spawn did not send goes out after it, and so does the
      // task's own command: `deliverToAgent` sends both. The spawn did not send
      // it when it did not take the prompt slot, when the engine spawned fresh
      // with the task template as the prompt (the conversation never started
      // or expired on an isolated column, or the column always spawns new) and
      // the message could not follow the template, or when the resume could not
      // carry it on its command line (`SpawnOutcome.unsentPrompt`).
      const unsentPrompt = outcome?.unsentPrompt ?? null;
      if (!takesPromptSlot || unsentPrompt !== null) {
        promptTakenFromRow = null;
        pendingTaskOverride = overrideBeforeTake;
      }
      // A continuation the recap took the prompt from (it is a slash command)
      // goes once the recap's turn ends too, with the remainder.
      const continuationDeferred = recapDefersLead && !takesPromptSlot && recapText !== null && !outcome?.startOver;
      if (continuation !== undefined && (unsentPrompt !== null || continuationDeferred)) unsentContinuation = continuation;
      const startedSessionId = tasks.getById(task.id)?.session_id;
      // A resume that started over (its conversation never began) has no
      // conversation to catch up: the recap goes nowhere, and the lead goes as
      // it would have.
      if (recapText !== null && startedSessionId && !outcome?.startOver) {
        // A recap that is the whole opening and could not ride the command
        // line is typed on its own at once, so the turn its mark names is the
        // recap's and no message of this start's goes ahead of it. If it fails,
        // nothing waits on it.
        const typeRecapAlone = (): void => {
          deliverAgentMessageInBackground(context, {
            taskId: task.id,
            sessionId: startedSessionId,
            message: recapText,
            mode: 'immediate',
            verifier: resolveInjectionVerifier(targetAgent, sessionRepo, task.id),
            freshlySpawned: true,
            onOutcome: (report) => {
              if (report.outcome !== 'confirmed' && report.outcome !== 'unconfirmed') forgetRecapSession(startedSessionId, true);
            },
          });
        };
        if (recapDefersLead) {
          markRecapSession(startedSessionId, 'return');
          recapTurnGate = whenRecapTurnEnds(startedSessionId, RETURN_RECAP_TURN_WAIT_MS);
          if (unsentPrompt !== null) typeRecapAlone();
        } else if (recapOpening === 'acknowledge') {
          // Answered in a line with nothing of this start behind it: its turn
          // is a context turn too, so a send-back's findings, which follow the
          // move once this turn ends, start the turn the rows and step judge.
          // Held for the next message instead, the mark would name that
          // message's turn, and its rows and step would not run.
          markRecapSession(startedSessionId, 'return');
          if (unsentPrompt !== null) typeRecapAlone();
        } else if (unsentPrompt !== null) {
          // A prefix goes ahead of the next message this start sends.
          pendingRecap = recapText;
        }
      }
      if (heldClaim !== null && startedSessionId) {
        if (opening.heldAfterTurn) {
          heldAfterLeadTurn = true;
        } else if (heldInPrompt && unsentPrompt === null && !typedOpeningLanded) {
          // They were in the opening prompt typed into an adopted agent, and it
          // did not land: back on hold for the next start.
          heldClaim.release({ flush: true });
          heldHandedOff = true;
        } else if (heldInPrompt && unsentPrompt === null && deferredOpening !== null) {
          // They are in an opening still waiting in the background, so they
          // settle from it. Unlike a queued command's prompt, the promotion
          // delivers nothing.
          const claim = heldClaim;
          void deferredOpening.then((landed) => {
            if (landed) claim.commit(startedSessionId);
            else claim.release({ flush: true });
          });
          heldHandedOff = true;
        } else if (heldInPrompt && unsentPrompt === null) {
          // They rode the command line (or the opening typed in its place);
          // they count as delivered once it runs.
          commitWhenSessionRuns(context, heldClaim, startedSessionId);
          heldHandedOff = true;
        } else {
          heldJoinsNextMessage = true;
        }
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // This used to be the deepest silent failure on the board path. The
      // counter stays unconditional; the Sentry report self-excludes for a user
      // configuration error such as a missing CLI, so a misconfigured machine is
      // counted and surfaced without becoming an un-actionable issue.
      console.error('[spawnAgent] Failed to start session:', error);
      trackEvent('spawn_failed', { agent: targetAgent, reason: 'resume' });
      reportPreflightFailure({ cause: 'agent_start', error, agent: targetAgent, startPath: options.startPath ?? 'board', alreadyCounted: true });
      notifySpawnBlocked(context, beforeSpawn, 'agent', error, options.projectId);
      // Rethrown, unlike the old fallback which returned: the runner records
      // the row that asked for the agent as skipped with this reason, so a
      // failed spawn is visible per automation rather than only in the log.
      throw error;
    }
  };

  const deliverToAgent = async (message: string, mode: AutoCommandMode, _signal?: AbortSignal, runId?: string): Promise<string | void> => {
    // A recovery move (out of Done) suppresses the column's messages, so
    // everything downstream degrades naturally rather than re-running work.
    if (options.suppressAutoCommand) return;
    if (promptTakenFromRow !== null && promptTakenFromRow === message) {
      promptTakenFromRow = null;
      // It rode the spawn's command line. A spawn that queued behind the
      // column's limit has not run that command, so the run log says so rather
      // than "Sent".
      const startedSessionId = tasks.getById(task.id)?.session_id;
      if (startedSessionId && context.sessionManager.getSession(startedSessionId)?.status === 'queued') return QUEUED_WITH_THE_AGENT;
      return;
    }

    const effective = takeMessage(message);
    if (!effective) return;

    const currentTask = tasks.getById(task.id);
    if (!currentTask?.session_id) return;

    // Held messages the spawn's prompt could not carry join the first message
    // typed at the agent, as one delivery. After a slash command they wait for
    // its turn instead (`deliverHeldRemainder`).
    let outgoing = effective;
    // What the message is without the held messages, which keep rows of their own.
    let owed = effective;
    let carried: HeldClaim | null = null;
    if (heldJoinsNextMessage && heldClaim !== null && !heldClaim.isSettled()) {
      heldJoinsNextMessage = false;
      const opening = composeOpeningMessage(effective, heldClaim.text);
      if (opening.heldAfterTurn) {
        heldAfterLeadTurn = true;
      } else {
        outgoing = opening.prompt ?? effective;
        carried = heldClaim;
        heldHandedOff = true;
      }
    }
    // A return recap the resume's command line could not carry goes first, in
    // the same message. Never ahead of a slash command, which it would stop:
    // that waits for the remainder instead.
    if (pendingRecap !== null && !isSlashCommand(outgoing)) {
      outgoing = `${pendingRecap}\n\n${outgoing}`;
      owed = `${pendingRecap}\n\n${owed}`;
      pendingRecap = null;
    }

    const sessionId = currentTask.session_id;
    // Typed only once the agent starts, so a start that is queued keeps it on
    // its record: a pause or a quit before then would lose it.
    const queued = oweMessagesWhileQueued(context, sessionRepo, {
      sessionId,
      swimlaneId: currentTask.swimlane_id,
      messages: [{ message: owed, mode, ...(runId !== undefined ? { runId } : {}) }],
    });
    // Keystrokes once the CLI is alive, or, for a message with line breaks, a
    // paste once the fresh agent's first turn ends, whatever the row's mode.
    // An `immediate` message on a fresh spawn rode the opening instead, after
    // the template, unless it is a slash command or the opening had no room.
    // Behind a return recap, once the recap's turn has ended.
    // The row records "Sent" as it hands the message off; a cancel or a
    // failure afterwards revises that row (`reviseSentRun`).
    const reportToRow = revisingSentRun(
      () => getProjectRepos(context, options.projectId).automationRuns,
      runId,
      (report) => reportAutoCommandOutcome(context, tasks, currentTask, report, options.projectId),
    );
    const reportUnlessOwed = queued ? unlessStillOwed(sessionRepo, tasks, currentTask.id, reportToRow) : reportToRow;
    afterRecapTurn((freshlySpawned, liveSessionId) => {
      deliverAgentMessageInBackground(context, {
        taskId: currentTask.id,
        sessionId: liveSessionId ?? sessionId,
        message: outgoing,
        mode,
        verifier: resolveInjectionVerifier(targetAgent, sessionRepo, currentTask.id),
        freshlySpawned,
        onOutcome: (report) => {
          reportUnlessOwed(report);
          if (carried) settleClaimFromReport(carried, report, { flushOnRelease: true });
        },
      });
    }, () => {
      reportUnlessOwed(droppedAfterRecapReport(sessionId, outgoing));
      carried?.release({ flush: true });
    });
    if (queued) return QUEUED_WITH_THE_AGENT;
  };

  /**
   * What the start owes the agent once the enter group is done and no row
   * carried it: held messages waiting out a slash command's turn, or held
   * messages and a plan continuation the spawn's prompt could not carry, sent
   * on their own. A move superseded meanwhile sends nothing; the `finally`
   * around this function puts the held messages back.
   */
  const deliverHeldRemainder = (): void => {
    if (signal?.aborted) return;
    const sessionId = tasks.getById(task.id)?.session_id;
    if (!sessionId) return;
    const held = heldClaim !== null && !heldClaim.isSettled() && !heldHandedOff ? heldClaim : null;
    if (held !== null && heldAfterLeadTurn) {
      // Behind a return recap, the paste is queued once the recap's turn ends,
      // after the lead, and waits out the lead's own turn as usual.
      afterRecapTurn((_freshlySpawned, liveSessionId) => pasteHeldAfterTurn(context, held, liveSessionId ?? sessionId), () => held.release({ flush: true }));
      heldHandedOff = true;
    }
    const carried = held !== null && heldJoinsNextMessage ? held : null;
    const remainder = [pendingRecap, unsentContinuation, carried?.text].filter((part): part is string => Boolean(part?.trim())).join('\n\n');
    unsentContinuation = null;
    pendingRecap = null;
    if (!remainder) return;
    if (carried) {
      heldJoinsNextMessage = false;
      heldHandedOff = true;
    }
    afterRecapTurn((freshlySpawned, liveSessionId) => {
      deliverAgentMessageInBackground(context, {
        taskId: task.id,
        sessionId: liveSessionId ?? sessionId,
        message: remainder,
        mode: 'immediate',
        verifier: resolveInjectionVerifier(targetAgent, sessionRepo, task.id),
        freshlySpawned,
        onOutcome: (report) => {
          if (carried) settleClaimFromReport(carried, report, { flushOnRelease: true });
        },
      });
    }, () => carried?.release({ flush: true }));
  };

  try {
    const enterSummary = await engine.executeTransition(task, toLane, 'enter', {
      // A caller with no signal (create, promote, MCP create) cannot be
      // superseded, so a controller that never aborts keeps the runner's
      // contract without making the parameter optional there.
      signal: signal ?? new AbortController().signal,
      startAgent,
      // The runner records the skip. `deliverToAgent`'s own early return would
      // leave `send_message` reporting "Delivered" for a message nobody got.
      suppressAgentMessages: options.suppressAutoCommand,
      // The entry this Resume completes already ran the rows that need no agent.
      onlyRowsNeedingAgent: options.resumesEntry,
      deliverToAgent,
      legacySpawnAgent: async (legacyConfig) => {
        const outcome = await engine.runLegacySpawnAgent(
          legacyConfig, task, toLane.permission_mode, signal, targetAgent,
          resolveSpawnOverrides(task, toLane, project),
        );
        startedAgentInGroup = true;
        if (outcome?.typedOpening) await deliverTypedOpening(outcome.typedOpening);
        if (outcome?.recapOnly) legacyStartReport = { withholdMessages: EXPIRED_CONVERSATION_SKIP_REASON };
      },
      showNotification: (input) => showAutomationNotification(context, input),
      onProgress: createProgressCallback(context.mainWindow, task.id),
      fromColumn: resolveFromColumn(),
      toColumn: toLane,
      // The first message's Evaluation rides the group's one Condition call.
      joinCondition: firstMessageGate.joinCondition ?? undefined,
    });
    // The runner recorded every row; this is the other sink, the one that
    // interrupts, and it is rationed per automation per minute.
    reportAutomationFailures(context, enterSummary, task, options.projectId, 'enter');
  } catch (error) {
    if (isAbortError(error)) throw error;
    // The runner isolates each row, so reaching here means the LIST itself
    // could not run (a repository read failed). The fallback below still tries
    // to start the agent, which is the behavior a column with no automations
    // would have had anyway.
    console.error('[spawnAgent] Automations failed:', error);
  }

  const afterAutomations = tasks.getById(task.id);
  if (!afterAutomations) return;
  if (afterAutomations.session_id) {
    // A row in the group started the agent and no row sent the task's own
    // command, which a message row would have taken first. It goes out now, as
    // after the fallback start below, unless a legacy Start agent row opened on
    // an expired conversation's recap, which is the session's whole prompt. (A
    // recap-only start through `startAgent` already used the command up.)
    // A superseded move sends nothing: the runner rethrows a row's own error
    // when the move was aborted, which the catch above does not read as one.
    if (startedAgentInGroup && pendingTaskOverride !== null && !signal?.aborted) {
      if (legacyStartReport) {
        console.log(`[spawnAgent] Task ${task.id.slice(0, 8)}: the conversation had expired and the agent is waiting on its recap, so the task's command is not sent.`);
      } else {
        await deliverToAgent('', 'immediate');
      }
    }
    deliverHeldRemainder();
    return;
  }

  // Nothing in the list started the agent, so the column's own "Start an agent
  // here" setting does.

  try {
    // No row asked for the agent, so the only message is the task's own
    // command, which `takeMessage` puts in place of the empty one. It has no
    // row to say otherwise, so it is `immediate` and may follow a fresh
    // spawn's template, as on a handoff. When the spawn did not send it, it
    // goes out now, as it does after a message row. An expired conversation's
    // recap-only start leaves none to send.
    await startAgent({ message: '', mode: 'immediate' });
    if (pendingTaskOverride !== null) await deliverToAgent('', 'immediate');
    deliverHeldRemainder();
  } catch (error) {
    if (isAbortError(error)) throw error;
    // startAgent has already logged, counted, and notified.
  }
  };

  // Held messages claimed for this start that nothing carried (a failed or
  // superseded spawn, a row that never sent its message) go back on hold, and
  // to the task's agent at once if one is live by now.
  const runAndSettleHeld = async (): Promise<void> => {
    try {
      await run();
    } finally {
      if (heldClaim !== null && !heldHandedOff) heldClaim.release({ flush: true });
      // An early agent nothing adopted (a guard returned, a legacy row or a
      // handoff started the agent, the spawn failed) is not this task's agent.
      await options.earlyAgent?.discard();
    }
  };

  return project?.name ? runWithProjectLogContext(project.name, runAndSettleHeld) : runAndSettleHeld();
}

/**
 * How a new worktree's setup script and the task's agent overlap for this
 * project (`ensureTaskWorktree`'s `initScript` option), or undefined to run the
 * script before the agent as before. With `git.holdPromptForInitScript` on, the
 * agent boots during the script and its prompt waits; off, the agent starts on
 * its prompt at once and the script runs on in the background.
 *
 * `launch` is `createEarlyAgentLauncher` for the spawn the caller will make.
 * A move and an auto-spawn are the callers; the others keep the full wait.
 */
export function resolveInitScriptMode(
  context: IpcContext,
  projectPath: string | null,
  launch: (worktreePath: string) => Promise<EarlyAgentHandle | null>,
): InitScriptMode | undefined {
  if (!projectPath) return undefined;
  const git = context.configManager.getEffectiveConfig(projectPath).git;
  if (!git?.initScript?.trim()) return undefined;
  return git.holdPromptForInitScript === false ? { mode: 'background' } : { mode: 'hold-prompt', launchAgent: launch };
}

/**
 * The note `spawnAgent` puts before the opening prompt when the worktree's
 * setup script runs on in the background, or undefined when it does not.
 * Read after `ensureTaskWorktree` returns, with the worktree it created (null
 * when it created none: only a NEW worktree runs its script). A script that
 * already finished gets no note.
 */
export function setupStillRunningFor(
  context: IpcContext,
  projectPath: string | null,
  mode: InitScriptMode | undefined,
  createdWorktreePath: string | null,
): string | undefined {
  if (mode?.mode !== 'background' || !createdWorktreePath || !projectPath) return undefined;
  if (!isWorktreeCreationInFlight(createdWorktreePath)) return undefined;
  const initScript = context.configManager.getEffectiveConfig(projectPath).git?.initScript?.trim();
  return initScript ? setupStillRunningNote(initScript) : undefined;
}

/**
 * Build the launcher `ensureTaskWorktree` calls, in its hold-prompt mode, once
 * a new worktree's files are in place and its setup script is starting: it
 * starts the task's agent then, with no prompt, for `spawnAgent` to adopt once
 * the script exits (`AgentSpawnOptions.earlyAgent`).
 *
 * It launches nothing (returns null) unless the spawn the caller is about to
 * make would start this agent fresh and first: the task still has no session,
 * the column would spawn (its `auto_spawn`, its role, no held pause), the
 * column's first enter row needs the agent or there is none
 * (`agentStartsFirstOnEnter`), and it is no handoff. The agent, permission
 * mode and overrides come from `previewSpawnPreamble`, which writes nothing:
 * this runs without the task lock, inside the worktree creation's hold, where
 * taking the lock could deadlock against a caller that holds it across
 * `ensureTaskWorktree`. The spawn runs the real preamble later and adopts the
 * agent only if its launch is still the same.
 *
 * Never throws: any failure launches nothing and the spawn starts the agent as
 * it always did.
 */
export function createEarlyAgentLauncher(input: {
  context: IpcContext;
  tasks: TaskRepository;
  automations: AutomationRepository;
  automationRuns: AutomationRunRepository;
  attachments: AttachmentRepository;
  taskId: string;
  toLane: Swimlane;
  /** See `AgentSpawnOptions.settingsSourceLane`. */
  settingsSourceLane?: Swimlane | null;
  projectId: string;
  projectPath: string | null;
  explicitStart?: boolean;
  /** See `AgentSpawnOptions.startPath`. The adopted session keeps it. */
  startPath?: LaunchStartPath;
  signal?: AbortSignal;
}): (worktreePath: string) => Promise<EarlyAgentHandle | null> {
  const { context, tasks } = input;
  return async (worktreePath) => {
    try {
      const task = tasks.getById(input.taskId);
      if (!task || task.session_id) return null;
      const toLane = applyProfileToLane(input.toLane, loadTaskProfile(context, task, input.projectPath)) ?? input.toLane;
      if (!laneStartsAgent(toLane, input.explicitStart)) return null;
      // Built here, for a launch that may happen, rather than by every move.
      const sessionRepo = new SessionRepository(getProjectDb(input.projectId));
      const latestSession = sessionRepo.getLatestForTask(task.id);
      // spawnAgent's held-pause check. Its `resumesEntry` lift is a Resume's,
      // which never comes through a launcher (a move and an auto-spawn do). Its
      // `liftsIdlePause` lift is not asked here: an owner's move of an idle-paused
      // task only skips the early launch, and `spawnAgent` starts the agent.
      if (isHeldPause(latestSession) && !input.explicitStart) return null;
      const engine = createTransitionEngine(
        context, input.automations, input.automationRuns, tasks, sessionRepo, input.attachments, input.projectId, input.projectPath,
      );
      if (!engine.agentStartsFirstOnEnter(toLane)) return null;
      const project = context.projectRepo.getById(input.projectId);
      const { task: previewTask, resolution } = previewSpawnPreamble({
        task,
        hasSessionRecord: latestSession !== undefined,
        settingsLane: input.settingsSourceLane === undefined ? toLane : input.settingsSourceLane,
        destinationLane: toLane,
        project,
        globalPermissionMode: () => context.configManager.getEffectiveConfig(input.projectPath || undefined).agent.permissionMode,
      });
      if (resolution.isHandoff) return null;
      return await engine.launchEarlyAgent({
        task: previewTask,
        worktreePath,
        permissionOverride: toLane.permission_mode,
        agentOverride: resolution.agent,
        spawnOverrides: resolveSpawnOverrides(previewTask, toLane, project),
        startPath: input.startPath,
        signal: input.signal,
      });
    } catch (error) {
      // report-ok: an early launch that fails or is aborted costs only its head start.
      // spawnAgent starts the agent after the setup script, and reports a start that fails
      // there (reportPreflightFailure).
      if (!isAbortError(error)) {
        console.warn(`[spawnAgent] Could not start the agent of task ${input.taskId.slice(0, 8)} during its setup script; it starts after it:`, error);
      }
      return null;
    }
  };
}

/**
 * Verifier for a fresh-spawn auto_command, or null when the agent exposes none.
 *
 * Built at SCHEDULE time but resolved at POLL time. That distinction is what
 * makes fresh-spawn injection verifiable at all: the agent's session id is
 * usually not captured yet when the spawn returns, but delivery is deferred
 * until the CLI comes alive, by which point it is. Building eagerly against
 * the id would give up on the exact path that most needed the check.
 */
export function resolveInjectionVerifier(
  agentName: string | null,
  sessionRepo: SessionRepository,
  taskId: string,
): CommandVerifier | null {
  // A task that never spawned records no agent, so there is nothing to resolve
  // and nothing to verify against. The exit-automation caller can reach that.
  if (!agentName) return null;
  const adapter = agentRegistry.get(agentName);
  if (!adapter) return null;
  return buildCommandInjectionVerifier(adapter, sessionRepo, taskId);
}

export interface AutoSpawnForTaskOptions {
  /** See `AgentSpawnOptions.explicitStart`. Forwarded, and also lifts this function's own `auto_spawn` gate. */
  explicitStart?: boolean;
  /** See `AgentSpawnOptions.startPath`. Forwarded. */
  startPath?: LaunchStartPath;
}

/**
 * The gates `autoSpawnForTask` runs under the task lock: once before its
 * unlocked git phase, to decide whether there is anything to do, and once
 * after it, as the compare-and-swap that decides the spawn. Every input is
 * re-read from the DB and the registry on each call, because the column can
 * be edited, the task moved, and a session spawned by another caller while
 * the lock was released.
 *
 * Returns the task row and the profile-folded destination, or null when the
 * spawn must not proceed. The two skips a user can cause mid-flight log; the
 * rest are the quiet "this column does not want an agent" paths. The
 * manually-paused check is NOT here: it lives in `spawnAgent`, which every
 * caller of this function reaches, so it is inherited rather than repeated.
 */
function readAutoSpawnGates(
  context: IpcContext,
  projectId: string,
  projectPath: string,
  taskId: string,
  swimlaneId: string,
  options: AutoSpawnForTaskOptions,
): { fullTask: Task; toLane: Swimlane } | null {
  const rawLane = new SwimlaneRepository(getProjectDb(projectId)).getById(swimlaneId);
  if (!rawLane) return null;

  const fullTask = getProjectRepos(context, projectId).tasks.getById(taskId);
  if (!fullTask) return null;

  // The caller's `swimlaneId` is a snapshot. Callers that batch (the
  // auto_spawn reconcile walks a whole column, awaiting a worktree and a
  // branch checkout per task) can reach this many seconds later, by which
  // time a drag may have moved the task elsewhere. Spawning would then
  // apply the ORIGINAL column's agent, model, and permission mode to a task
  // that has left it. Same re-check task-move makes before its own spawn.
  if (fullTask.swimlane_id !== swimlaneId) {
    console.log(
      `[auto-spawn] Task ${fullTask.id.slice(0, 8)} left the column before its spawn - skipping`,
    );
    return null;
  }

  // A start that races itself. A second caller (two phone Starts a second
  // apart on a slow worktree ensure) arrives to find the session already
  // registered. spawnAgent's own startAgent would bail on the session_id, but
  // the column's enter list would still run, and its message row would deliver
  // to the LIVE session: the column message typed twice. task-move's Phase 3
  // makes an analogous check before its spawn, on `task.session_id` rather
  // than the registry (a stale pointer reads as occupied there; the
  // start-session reconcile has already cleared one here). The auto_spawn
  // reconcile filters live tasks before calling here, so for it this is
  // defense in depth.
  if (context.sessionManager.findLiveSessionByTaskId(fullTask.id)) {
    console.log(
      `[auto-spawn] Task ${fullTask.id.slice(0, 8)} already has a live session - skipping`,
    );
    return null;
  }

  // Fold the task's Board Profile BEFORE the auto_spawn guard. `auto_spawn`
  // is profile-scoped (see the `auto_spawn` case in `applyProfileToLane`),
  // so a profile can turn it on for a column whose base has it off.
  // Guarding on the raw lane rejected exactly those tasks here, before
  // spawnAgent's own fold could ever see them. spawnAgent folds again
  // internally, which is idempotent.
  const toLane = applyProfileToLane(rawLane, loadTaskProfile(context, fullTask, projectPath)) ?? rawLane;
  // Same column and role gate as spawnAgent, and for the same reason: a
  // profile fold or an MCP update can leave the flag on for a To Do column.
  if (!laneStartsAgent(toLane, options.explicitStart)) return null;

  return { fullTask, toLane };
}

/**
 * Auto-spawn an agent session for a newly created task when the target
 * swimlane has `auto_spawn` enabled. Handles worktree setup, branch checkout,
 * transition engine execution, session resume fallback, and auto-command
 * injection.
 *
 * Called from both the SessionManager `task-created` event (internal MCP
 * bridge) and the external CommandBridge `onTaskCreated` callback, from the
 * auto_spawn reconcile, from the startup pass for a task that never had an
 * agent (`autoSpawnTasks`' `startFirstAgent`, wired in `handlers/projects.ts`),
 * from a workflow's Resume for a task in an agent column with none
 * (`resumeWorkflow`), and from the phone's start-session verb
 * (`handlers/session-start.ts`), which is the one caller passing `explicitStart`.
 *
 * Split-locked the way SESSION_RESUME and handleTaskMove are (see
 * `withTaskLock`'s JSDoc): Phase 1 runs the gates under the task lock, Phase 2
 * releases it for the worktree ensure and branch checkout (a fetch can take
 * many seconds, and both are already serialized per project by
 * `WorktreeManager.projectQueues`), and Phase 3 re-acquires it, re-runs the
 * gates as the CAS, and spawns. Holding the lock across the git phase made a
 * desktop Pause or move on the same task wait behind a phone Start stuck in
 * a slow fetch.
 */
export async function autoSpawnForTask(
  context: IpcContext,
  projectId: string,
  task: { id: string; title: string },
  swimlaneId: string,
  options: AutoSpawnForTaskOptions = {},
): Promise<void> {
  // Tag the worktree/checkout/spawn logs below with the project the new task
  // belongs to. This is the entry point for MCP-created-task spawns, which
  // have no enclosing move context to inherit a tag from.
  const logProjectName = context.projectRepo.getById(projectId)?.name ?? null;
  const run = async (): Promise<void> => {
    // Registered on the same per-task registry SESSION_RESUME uses, so
    // SESSION_SUSPEND, SESSION_RESET, a newer SESSION_RESUME, and a project
    // relocation cancel this spawn's git phase exactly as they cancel a
    // desktop resume's. Registered WITHOUT `abortInFlightResume` first,
    // unlike SESSION_RESUME: a phone Start must never cancel desktop work
    // (see startTaskSession in handlers/session-start.ts). The registry holds
    // every in-flight controller per task, so registering alongside an
    // in-flight desktop resume leaves that resume just as cancellable, and
    // the two converge on one session through the Phase 3 gates.
    const controller = new AbortController();
    registerResumeController(task.id, controller);
    const { signal } = controller;
    try {
      // === Phase 1 (locked, short) ===
      const plan = await withTaskLock(task.id, async () => {
        const projectPath = context.projectRepo.getById(projectId)?.path ?? null;
        if (!projectPath) return null;
        const gates = readAutoSpawnGates(context, projectId, projectPath, task.id, swimlaneId, options);
        return gates ? { ...gates, projectPath } : null;
      });
      if (!plan) return;
      const { fullTask, projectPath } = plan;
      const { tasks, automations, automationRuns, attachments } = getProjectRepos(context, projectId);

      // MCP auto-spawn used to be progress-silent end to end; the card now
      // shows the same fetch/branch/worktree phases the drag path does. The
      // finally clears the label on every exit: the blocked returns, a Phase 3
      // gate that changed during the git phase, and an abort.
      const onProgress = createProgressCallback(context.mainWindow, fullTask.id);
      // The agent started while a new worktree ran its setup script, for the
      // Phase 3 spawn to adopt. Discarded in the `finally` on every path that
      // does not reach that spawn (a no-op once adopted).
      let earlyAgent: EarlyAgentHandle | null = null;
      try {
        // === Phase 2 (unlocked, slow) ===
        // The signal cancels an in-flight fetch; an AbortError is rethrown
        // past the per-step notice, since a cancelled spawn is not a blocked
        // one, and lands in the outer catch's abort branch.
        const initScriptMode = resolveInitScriptMode(context, projectPath, createEarlyAgentLauncher({
          context,
          tasks,
          automations,
          automationRuns,
          attachments,
          taskId: fullTask.id,
          toLane: plan.toLane,
          projectId,
          projectPath,
          explicitStart: options.explicitStart,
          startPath: options.startPath,
          signal,
        }));
        const hadWorktree = Boolean(fullTask.worktree_path);
        try {
          earlyAgent = await ensureTaskWorktree(context, fullTask, tasks, projectPath, { signal, onProgress, projectId, initScript: initScriptMode });
        } catch (worktreeError) {
          if (isAbortError(worktreeError)) throw worktreeError;
          console.error('[auto-spawn] Worktree creation failed:', worktreeError);
          notifySpawnBlocked(context, fullTask, 'worktree', worktreeError, projectId, options.startPath);
          return;
        }
        const setupStillRunning = setupStillRunningFor(context, projectPath, initScriptMode, hadWorktree ? null : fullTask.worktree_path);

        // Checkout the task's branch for non-worktree tasks. ensureTaskBranchCheckout
        // decides for itself whether there is anything to check out, and refuses to
        // touch a directory another task's agent is live in. The occupancy check
        // used to be inlined here "to avoid circular import with task-move.ts";
        // that cycle never existed from task-git.ts, and the copy had drifted from
        // the original in exactly the way that let a custom-branch task through.
        try {
          await ensureTaskBranchCheckout(context, fullTask, projectPath, { signal, onProgress, projectId });
        } catch (checkoutError) {
          if (isAbortError(checkoutError)) throw checkoutError;
          console.error('[auto-spawn] Branch checkout failed:', checkoutError);
          // The explicit projectId, never the ambient current one: MCP auto-spawn
          // targets whichever project the tool named, which is often not the
          // focused one. Falling back to `context.currentProjectId` would stamp
          // the notice with the wrong project, and the renderer filters on it.
          notifySpawnBlocked(context, fullTask, 'checkout', checkoutError, projectId, options.startPath);
          return;
        }

        // === Phase 3 (locked, short) ===
        // Re-read everything: the task may have moved, another caller may have
        // spawned, and the column may have been edited during Phase 2. The
        // task row is re-read rather than reusing Phase 1's, so the worktree
        // the git phase recorded on it is what the spawn sees.
        await withTaskLock(task.id, async () => {
          signal.throwIfAborted();
          const current = readAutoSpawnGates(context, projectId, projectPath, task.id, swimlaneId, options);
          if (!current) {
            console.log(
              `[auto-spawn] Task ${task.id.slice(0, 8)}: a spawn gate changed during the git phase - skipping`,
            );
            return;
          }

          const sessionRepo = new SessionRepository(getProjectDb(projectId));
          const engine = createTransitionEngine(context, automations, automationRuns, tasks, sessionRepo, attachments, projectId, projectPath);

          await spawnAgent({
            context, engine, tasks, sessionRepo, task: current.fullTask, fromSwimlaneId: '*', toLane: current.toLane,
            projectId, projectPath, attachments, signal,
            explicitStart: options.explicitStart,
            startPath: options.startPath,
            earlyAgent: earlyAgent ?? undefined,
            setupStillRunning,
          });

          console.log(`[auto-spawn] Spawned agent for "${task.title}" in ${current.toLane.name}`);
        });
      } finally {
        await earlyAgent?.discard();
        clearSpawnProgress(context.mainWindow, fullTask.id);
      }
    } catch (error) {
      if (isAbortError(error)) {
        // A suspend, reset, newer resume, or relocation took the task over.
        // Not a spawn failure: no counter, no Sentry report, no notice. And
        // no session cleanup, deliberately: executeSpawnAgent's last abort
        // checkpoint sits before sessionManager.spawn, and the session_id
        // write plus the session-record insert follow the spawn with no
        // further checkpoint, so an abort never leaves a half-written
        // session, and the aborter reconciles a live one under its own lock.
        // (An enter-automation row that already ran stays run, as it does
        // for an aborted drag.) resumeTaskSession's abort path
        // (session-resume.ts) cleans up nothing either, for the same reason: a
        // removeByTaskId there dropped the task's paused row.
        console.log(
          `[auto-spawn] Aborted in-flight spawn for task ${task.id.slice(0, 8)} (a suspend, reset, or newer resume took over)`,
        );
        return;
      }
      console.error('[auto-spawn] Failed:', error);
      // The task row is scoped to the try, so re-read it here; its override
      // is the best approximation of the agent on this path.
      let failedAgent = 'default';
      try {
        failedAgent =
          getProjectRepos(context, projectId).tasks.getById(task.id)?.agent_override ?? 'default';
      } catch {
        // report-ok: this read only names the agent on the report below. The spawn failure
        // itself is reported there, with the placeholder agent.
      }
      trackEvent('spawn_failed', { agent: failedAgent, reason: 'auto_spawn' });
      reportPreflightFailure({ cause: 'auto_spawn', error, agent: failedAgent, startPath: options.startPath ?? 'board', alreadyCounted: true });
    } finally {
      releaseResumeController(task.id, controller);
    }
  };
  return logProjectName ? runWithProjectLogContext(logProjectName, run) : run();
}
