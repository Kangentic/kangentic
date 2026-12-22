import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { UserMessageRead } from '../../shared/automations/final-line-match';
import { recordKangenticTypedInProject } from '../automations/turn-end/typed-message-ledger';
import type {
  Task,
  ActionConfig,
  AppConfig,
  PermissionMode,
  Swimlane,
  AutomationConfig,
  AutomationTrigger,
  ColumnAutomation,
  ConversationExpiredNotice,
  LaunchStartPath,
  OpeningPromptDelivery,
  NotificationInput,
  ResumeAccountMatch,
  ResumeEvidenceSummary,
  SpawnSessionInput,
} from '../../shared/types';
import { runAutomations, SENT_WITH_THE_MOVE, type AgentStartReport, type AutomationRunSummary, type ConditionCheckResult, type JoinedCondition } from '../automations/automation-runner';
import { applyParkedRevision } from '../automations/sent-message-runs';
import { automationNeedsAgent, canTaskRunAutomations } from '../../shared/automations/automation-manifest';
import { englishText } from '../../shared/i18n/english';
import type { AutomationContext, PendingPrompt } from '../automations/shared/automation-adapter';
import type { ConditionCheckCall, ConditionCheckLimits, ConditionCheckOutcome } from '../automations/condition-check/condition-check';
import type { ConditionPromptInput } from '../automations/condition-check/condition-prompt';
import type { AutomationRepository } from '../db/repositories/automation-repository';
import type { AutomationRunRepository, RunConditionAnswer } from '../db/repositories/automation-run-repository';
import { interpolateTaskTemplate } from '../agent/shared/template-utils';
import { DEFAULT_SPAWN_PROMPT_TEMPLATE } from '../../shared/templates/task-template-vars';
import { readWorkflowPromptFacts } from '../workflows/workflow-prompt-facts';
import { SessionManager } from '../pty/session-manager';
import { releaseCommandHold } from '../pty/lifecycle/adapter-lifecycle';
import { isSlashCommand } from '../pty/slash-command';
import { conversationAccountOf, resolveSpawnAccount, resumeAccountMatch } from '../accounts/account-service';
import { buildSessionEnv } from '../accounts/account-env';
import type { TerminalSubmit } from '../pty/terminal-submit';
import { resolveTaskTemplateVars } from '../agent/shared';
import { resolveExecutionTarget } from '../agent/shared/execution-target';
import { resolveLaunchOptions } from '../agent/shared/launch-options';
import { resolveShimLaunch } from '../agent/shared/shim-launch';
import { isWindowsBatchShim } from '../agent/shared/npm-shim-target';
import { unreadShimStartOf, type UnreadShimStart } from '../pty/spawn/typed-launch-input';
import { resolveFreshAgentSessionId } from '../agent/shared/fresh-agent-session-id';
import { pullHostFilesFor, pushHostFilesForSpawn, withHostFilePull, type HostFilePull } from '../remote/host-file-sync';
import { resolveRemoteLaunch, resolveSpawnCli } from '../remote/remote-launch';
import { cliPathForTarget, isSshPlace, resolveCliTarget, serializeCliTarget, shellForTarget, toStoredCliTarget, type CliTarget } from '../agent/shared/cli-target';
import type { AgentAdapter, SpawnCommandOptions } from '../agent/agent-adapter';
import { createEarlyAgentHandle, EARLY_AGENT_INPUT_READY_BUDGET_MS, launchKeyOf, type EarlyAgentHandle } from './early-agent';
import { mapHandoffSessionPath } from '../agent/shared/prompt-xml';
import { withAttachmentsOnHost } from '../remote/host-attachments';
import { hostScriptRunner } from '../remote/host-script';
import { agentRegistry } from '../agent/agent-registry';
import { AgentCliNotFoundError } from '../agent/shared/agent-cli-not-found';
import { appendCallerSession } from '../agent/mcp-http/caller-url';
import { getDevPortForTask } from '../dev-ports/dev-port-allocator';
import { retireRecord } from './session-lifecycle';
import { keepsSessionPermissionMode, resolveEffectivePermissionMode } from './spawn-preamble';
import { resolveSpawnIntent } from './spawn-intent';
import { agentCwdFor, automationTaskView } from './agent-cwd';
import { migrateResumeCwdIfRenamed } from './resume-cwd-migration';
import { freshPromptRidesCommandLine, promptMayBeTypedInstead, promptRidesCommandLine } from './resume-prompt-delivery';
import { reconcileResumeAgentSessionId } from './resume-id-reconcile';
import { assessResumeConversationWithEvidence, owedPromptOf, resolveResumeLineage, type StartOverReason } from './resume-conversation-guard';
import { commandLineLength } from '../agent/shared/prompt-budget';
import { markRecapSession } from '../automations/turn-end/recap-turns';
import {
  buildExpiredConversationRecap,
  type ExpiredConversationRecapSources,
} from '../agent/shared/expired-conversation-recap';
import { sessionOutputPaths } from './session-paths';
import { notePlanApprovalSpawn, planSpawnNeedsBypass } from '../plan-approval/plan-approval-spawns';
import type { TaskRepository } from '../db/repositories/task-repository';
import type { SessionRepository } from '../db/repositories/session-repository';
import type { AttachmentRepository } from '../db/repositories/attachment-repository';

interface TransitionEngineConfig {
  permissionMode: string;
  projectPath: string | null;
  projectId: string;
  /**
   * The open project's display name. Carried so `{{projectName}}` can resolve
   * and so a webhook payload can say which project it came from. The factory
   * already reads the project row for `default_agent` and used to drop the rest.
   */
  projectName: string | null;
  /** The design guide a column's `{{design_guide}}` resolves to (`configuredDesignGuide`), read by the factory. */
  designGuide: string;
  gitConfig: AppConfig['git'];
  mcpServerEnabled?: boolean;
  /** The Agent Browser switch, resolved (`CommandOptions.browserAutomationEnabled`). */
  browserAutomationEnabled?: boolean;
  /** Project-scoped URL for the in-process MCP HTTP server. */
  mcpServerUrl?: string;
  /** Per-launch MCP server token (X-Kangentic-Token header). */
  mcpServerToken?: string;
  defaultAgent: string;
  cliPathOverrides: Record<string, string | null>;
  /** Global, agent-keyed remote-server identity (url + auth). */
  executionServers: AppConfig['agent']['executionServers'];
  /** Per-project, agent-keyed local/remote choice + server working directory. */
  execution: AppConfig['agent']['execution'];
  /** Global, agent-keyed boolean launch-option toggles (agent name -> option id -> enabled). */
  launchOptions: AppConfig['agent']['launchOptions'];
}

/**
 * Column-resolved spawn knobs. `model`/`effort` are passed through to
 * `CommandOptions` and translated to CLI flags by the resolved adapter (e.g.
 * Claude `--model` / `--effort`); empty/null values are forwarded as undefined,
 * leaving the agent default in place. `isolatedSwimlaneId` is consumed by the
 * spawn-intent resolver and persistence (not the CLI): it selects which session to
 * resume (null = the task's main session, a swimlane id = that column's isolated
 * session).
 */
export interface SpawnOverrides {
  /**
   * The agent `model` and `effort` were resolved for (`resolveSpawnOverrides`).
   * The spawn runs it when the caller passes no `agentOverride`, ahead of the
   * project default, so a column's model never reaches another agent (#821).
   */
  agent?: string;
  model?: string | null;
  effort?: string | null;
  /**
   * Run on this agent account instead of the top account with room (task #1057). Set only by the
   * continuation at a usage limit, which moves a session to the next account.
   */
  accountId?: string | null;
  /**
   * What the agent is told as it starts, with no turn (`CommandOptions.sessionStartContext`): set
   * only by a move to another account, to name the account (task #1248).
   */
  sessionStartContext?: string;
  /** Isolated swimlane to resume/persist. Defaults to null (main session). */
  isolatedSwimlaneId?: string | null;
  /**
   * Force a fresh spawn on the target track (retiring any prior session), set by
   * an 'always_spawn_new' column. Defaults to false (resume if one exists).
   */
  forceFresh?: boolean;
  /**
   * An agent launched while the task's worktree ran its setup script
   * (`launchEarlyAgent`). A fresh spawn whose launch matches it adopts it
   * instead of starting another, and hands its prompt back in
   * `SpawnOutcome.typedOpening`. Any other spawn discards it first.
   */
  earlyAgent?: EarlyAgentHandle;
  /**
   * What started this, when it is not what the spawn can tell for itself (a phone,
   * or the automatic retry). Defaults to `resume` for a resume, else `board`.
   */
  startPath?: LaunchStartPath;
  /**
   * Start only by resuming the conversation as it stands. A spawn that would go
   * fresh instead (no id to resume, a conversation that never started or that
   * the agent deleted) sends a prompt, which is a paid turn nobody asked for, so
   * it declines (`SpawnOutcome.declined`) with the record left suspended. For a
   * start Kangentic makes on the user's behalf (`resumeTaskSession`'s
   * `plainResume`).
   */
  resumeOnly?: boolean;
  /**
   * This start resumes the session in the column it was paused in (a Resume, a
   * restart of the app, an in-place restart), so the agent keeps the permission
   * mode its conversation was last in where its CLI can restore it
   * (`keepsSessionPermissionMode`). Never set by a move into a column, or by a
   * Resume after the task entered its column while paused: those apply the
   * column's mode.
   */
  keepSessionMode?: boolean;
  /**
   * The Resume button only (`resumeTaskSession`'s own engine call). When the
   * conversation check proves from the session row alone that the conversation
   * never ran (`ResumeConversationAssessment.promptOwed`), the fresh start
   * opens on what this returns for the prompt the lineage still owes
   * (`owedPromptOf`, null when it owes none), with no task template. That is
   * where the failed launch's heal ended before the check could decide without
   * the dead launch, and where a `launch_failed_at` record's Resume ends today.
   *
   * Called at most once, and only when its result becomes that start's prompt,
   * so the caller reads "it was called" as "this is what the agent opened on".
   * Returning nothing starts the agent with no prompt.
   *
   * Never set by a move: a move into a column keeps that column's prompt.
   */
  owedPromptOpening?: (owedPrompt: string | null) => string | undefined;
  /**
   * The carried message (`resumePrompt`) may follow the task template when the
   * template takes the prompt slot: a fresh spawn, a forced-fresh entry, a
   * conversation that never started. The opening is then the template, a blank
   * line, and the message, so the agent's first turn has it, and
   * `SpawnOutcome.unsentPrompt` is null. Set by `spawnAgent` for a column
   * message that is `immediate` and not a slash command, which runs only as a
   * prompt's first word (#1138). Unset, or when the joined opening could not
   * reach the agent, the message is handed back unsent as before.
   */
  carriedMessageJoinsTemplate?: boolean;
  /**
   * The column's first message (`firstMessageTemplateFor`), which a fresh start
   * opens on in place of the default task template. Unset is the default.
   */
  firstMessage?: string;
}

/** What an agent spawn takes: the same list on the wrapper that holds its host file pull and on the spawn. */
type SpawnAgentArguments = [
  config: ActionConfig,
  task: Task,
  vars: Record<string, string>,
  permissionOverride?: PermissionMode | null,
  resumePrompt?: string,
  signal?: AbortSignal,
  agentOverride?: string,
  handoffPromptPrefix?: string,
  spawnOverrides?: SpawnOverrides,
];

/** What a spawn passes `resolveLaunch`: its decisions so far, the ids, and the command-line prompt. */
interface LaunchInput {
  task: Task;
  agentName: string;
  adapter: AgentAdapter;
  detectionPath: string;
  cliTarget: CliTarget | null;
  permissionMode: PermissionMode;
  cwd: string;
  canResume: boolean;
  ptySessionId: string;
  agentSessionId: string | null;
  prompt: string | undefined;
  /**
   * A column message that follows a fresh spawn's task template in its opening
   * (`SpawnOverrides.carriedMessageJoinsTemplate`). Joined after `prompt` only
   * when the joined opening still reaches the agent: typed in, or within the
   * command line. Otherwise the launch keeps `prompt` alone
   * (`ResolvedLaunch.followUpJoined`).
   */
  promptFollowUp?: string;
  nonInteractive: boolean;
  spawnOverrides: SpawnOverrides | undefined;
  /** The mode on the session row a resume retires (`SpawnIntent.retiredPermissionMode`). */
  retiredPermissionMode?: string | null;
}

/** The launch a spawn makes, short of building the command and starting the PTY. */
interface ResolvedLaunch {
  sessionDir: string;
  statusOutputPath: string;
  eventsOutputPath: string;
  bypassAvailable: boolean;
  shell: string;
  commandOptions: SpawnCommandOptions;
  /**
   * The prompt kept off the command line, to be typed in: a resume's that
   * cannot ride it (`resumePromptRidesCommandLine`), handed back as
   * `unsentPrompt`, or a fresh spawn's on an adapter whose CLI takes no starting
   * prompt (`freshPromptDelivery: 'typed'`) or too long for the line
   * (`freshPromptTypedForLength`), handed back as `typedOpening`. Final once
   * the command is built, which can still set it (`stepAroundUnreadShim`).
   */
  promptKeptOff: boolean;
  /**
   * The prompt this launch opens on, before any flattening a shim launch needs:
   * `LaunchInput.prompt`, with `promptFollowUp` after it when that was joined.
   */
  prompt: string | undefined;
  /** Whether `LaunchInput.promptFollowUp` is in `prompt`. False when there was none. */
  followUpJoined: boolean;
  /**
   * The same launch without its follow-up, for a command whose `.cmd` shim turns
   * out to refuse the two together. Resolved ahead, since building is synchronous.
   * Null when nothing was joined, or nothing would be left to open on.
   */
  withoutFollowUp: { prompt: string; agentPath: string; commandPrompt: string | undefined } | null;
  /** How the opening prompt reaches the agent, for the session-id report. */
  openingPrompt: OpeningPromptDelivery;
  /**
   * The adapter may take this launch's first prompt typed
   * (`firstPromptMayBeTyped`): it draws its input box in the alternate screen
   * and any screen before it outside, so a background paste waits for the box
   * (`SessionManager.awaitInputReady`), and an early launch is worth making.
   */
  inputInAlternateScreen: boolean;
  /**
   * Whether this launch runs on the account its resumed conversation was written
   * on (`resumeAccountMatch`), for the launch report. `none` on a fresh launch.
   */
  resumeAccount: ResumeAccountMatch;
}

/**
 * Change a launch whose built command sits at a `.cmd` shim that cannot be read
 * past, and say whether it changed, so the command is built again. The prompt
 * comes off the line where it can be typed in. Otherwise a joined follow-up does,
 * and only from a line the spawn would refuse: one that runs as it is loses
 * nothing. Neither, and the spawn decides.
 */
function stepAroundUnreadShim(launch: ResolvedLaunch, shimStart: UnreadShimStart): boolean {
  const { commandOptions } = launch;
  if (promptMayBeTypedInstead({
    prompt: launch.prompt ?? '',
    resuming: commandOptions.resume === true,
    // Print mode has no input box to type into.
    mayBeTyped: launch.inputInAlternateScreen && !commandOptions.nonInteractive,
  })) {
    commandOptions.prompt = undefined;
    launch.promptKeptOff = true;
    launch.openingPrompt = 'typed';
    return true;
  }
  if (shimStart !== 'refused' || launch.withoutFollowUp === null) return false;
  commandOptions.agentPath = launch.withoutFollowUp.agentPath;
  commandOptions.prompt = launch.withoutFollowUp.commandPrompt;
  launch.prompt = launch.withoutFollowUp.prompt;
  launch.followUpJoined = false;
  return true;
}

/**
 * What the engine borrows from the app for automations, injected so the engine
 * stays free of the IPC context. `checkConditions` answers Conditions on the
 * Automation agent (`automations/condition-check/`); absent, a row with a
 * Condition is skipped with the reason.
 */
export interface TransitionEngineServices {
  checkConditions?: (
    input: ConditionPromptInput,
    limits?: ConditionCheckLimits,
    call?: ConditionCheckCall,
  ) => Promise<ConditionCheckOutcome>;
  /**
   * Where the recap of an expired conversation reads the task's summary, the
   * old conversation's last turns and the branch. Absent, the recap carries the
   * task alone.
   */
  recapSources?: ExpiredConversationRecapSources;
  /** Told once a session has started fresh because the agent deleted its conversation. */
  onConversationExpired?: (notice: ConversationExpiredNotice) => void;
  /**
   * The HEAD commit of the checkout an isolated column's session starts in, or
   * null when it cannot be read (`SessionRecord.start_head_sha`). Absent, no
   * start HEAD is recorded.
   */
  readStartHead?: (cwd: string) => Promise<string | null>;
}

/**
 * What a spawn did with the resume it was asked for. A caller that put a
 * column's message in the resume's prompt slot reads it to record that message
 * as not sent.
 */
export interface SpawnOutcome {
  /**
   * Why a resume became a fresh spawn: the conversation never had a turn, or
   * the agent deleted it. Null when the spawn ran as resolved.
   */
  startOver: StartOverReason | null;
  /**
   * True when the new session's only prompt is the recap (an expired main
   * session): it asks the agent to summarize and wait, so nothing else is sent
   * to it on this move.
   */
  recapOnly: boolean;
  /**
   * The text the caller handed this spawn that is not in its command, for the
   * caller to type in once the agent is ready. Null when nothing was left out.
   *
   * Set in two cases. A fresh spawn takes the task template over the resume's
   * prompt (a resume that started over, a forced-fresh spawn), so the carried
   * message is left out. And a resume whose prompt cannot ride its command
   * line (`resumePromptRidesCommandLine`: an adapter whose CLI takes no prompt
   * on resume, a launch that would flatten its lines, a prompt over the cap)
   * keeps the whole prompt off it, the handoff pointer included. Several CLIs
   * once dropped a resume prompt while the spawn reported it sent, so the
   * caller skipped its typed fallback and the column's message never arrived.
   */
  unsentPrompt: string | null;
  /**
   * The opening prompt a fresh session's command line could not carry. Set when
   * the spawn adopted an agent launched while the task's worktree ran its setup
   * script (`SpawnOverrides.earlyAgent`), before the prompt was ready, on a
   * fresh spawn of an adapter whose CLI takes no starting prompt
   * (`freshPromptDelivery: 'typed'`), and on one too long for the line it would
   * have ridden (`freshPromptTypedForLength`). The caller types it in, and waits
   * for it to land, before it sends the agent anything else. It is the spawn's
   * whole command-line prompt, so the caller treats it exactly as a prompt that
   * rode the command line. Null or absent otherwise.
   */
  typedOpening?: string | null;
  /**
   * A `resumeOnly` spawn found it could not resume, and started nothing: no
   * record was retired and no session exists. Absent otherwise.
   */
  declined?: boolean;
}

/** A `resumeOnly` spawn that could not resume, and started nothing. */
const DECLINED_SPAWN: SpawnOutcome = { startOver: null, recapOnly: false, unsentPrompt: null, declined: true };

/** Options shared by every way into an automation group. */
interface AutomationGroupOptions {
  signal: AbortSignal;
  startAgent?: (pendingPrompt?: PendingPrompt) => Promise<AgentStartReport | void>;
  // `signal` is the automation run's own, so a caller that WAITS for
  // delivery (the exit hook does; see `deliverExitMessage`) is bounded by
  // the same budget that bounds every other row. A caller that only
  // schedules delivery ignores it. A returned string is the run's detail
  // (`AutomationContext.deliverToAgent`).
  deliverToAgent: AutomationContext['deliverToAgent'];
  legacySpawnAgent?: (config: AutomationConfig) => Promise<void>;
  showNotification: (input: NotificationInput) => void;
  onProgress?: (phase: string) => void;
  fromColumn?: Swimlane | null;
  toColumn?: Swimlane | null;
  /** Rows the caller delivered itself, with their run ids. See `RunAutomationsOptions`. */
  alreadyDelivered?: ReadonlyMap<string, string>;
  /** A recovery move out of Done. See `RunAutomationsOptions`. */
  suppressAgentMessages?: boolean;
  /** The task's agent is paused. See `RunAutomationsOptions`. */
  agentPaused?: boolean;
  /** Exit only: the move ends the agent, so rows that need it skip with this reason. See `RunAutomationsOptions`. */
  agentEndingReason?: string;
  groupBudgetMs?: number;
  /** Turn end only: the agent's final message of the turn, for `{{agentReply}}` and Conditions. */
  agentReply?: string | null;
  /** Turn end only: the user's messages in the turn, for a Text match on it (see `RunAutomationsOptions`). */
  userMessage?: UserMessageRead;
  /** Turn end only: whether the turn's agent reports the user's messages (see `RunAutomationsOptions`). */
  reportsUserMessages?: boolean;
  /** Turn end only: Conditions the caller already answered (see `RunAutomationsOptions`). */
  conditionAnswers?: ReadonlyMap<string, RunConditionAnswer>;
  /** Enter only: the column first message Evaluation, asked in the group call. See RunAutomationsOptions. */
  joinCondition?: JoinedCondition;
  /** Turn end only: why a Condition without an answer could not be checked. */
  conditionUnavailableReason?: string;
  /** Turn end only: the call that ran without answering (a timeout), so its skips link to it. */
  conditionUnavailableCallId?: string | null;
  /** Turn end only: move the task, for a Move to column row (`AutomationContext.moveTask`). */
  moveTask?: AutomationContext['moveTask'];
  /** Turn end of a running workflow only: why a move is held. See `RunAutomationsOptions`. */
  holdMoves?: string;
  /** Turn end of a running workflow only: held moves run now. See `RunAutomationsOptions`. */
  releaseHeldMoves?: ReadonlySet<string>;
}

/**
 * A fresh spawn's opening with a carried message after its template
 * (`SpawnOverrides.carriedMessageJoinsTemplate`): the two separated by a blank
 * line, or the message alone when there is no template text.
 */
function joinFollowUp(prompt: string | undefined, followUp: string): string {
  return prompt?.trim() ? `${prompt}\n\n${followUp}` : followUp;
}

export class TransitionEngine {
  constructor(
    private sessionManager: SessionManager,
    private terminalSubmit: TerminalSubmit,
    private taskRepo: TaskRepository,
    private getConfig: () => TransitionEngineConfig,
    private sessionRepo?: SessionRepository,
    private attachmentRepo?: AttachmentRepository,
    private automationRepo?: AutomationRepository,
    private automationRunRepo?: AutomationRunRepository,
    private services: TransitionEngineServices = {},
  ) {}

  /**
   * Resume a suspended session for a task, or start one. A fresh start opens on
   * the column's first message (`SpawnOverrides.firstMessage`, the default
   * task template when the caller names none), unless `skipPromptTemplate`: the
   * start is not the task's first agent here, or the column's first message is off.
   */
  async resumeSuspendedSession(task: Task, permissionOverride?: PermissionMode | null, skipPromptTemplate?: boolean, resumePrompt?: string, signal?: AbortSignal, agentOverride?: string, handoffPromptPrefix?: string, spawnOverrides?: SpawnOverrides): Promise<SpawnOutcome> {
    signal?.throwIfAborted();
    const attachmentPaths = this.attachmentRepo?.getPathsForTask(task.id) ?? [];
    // {{task_xml}} wraps title/description in a <task> envelope (Anthropic +
    // OpenAI guidance for clear data/instruction boundaries). The XML body
    // uses the RAW description so multi-line markdown content survives end
    // to end - quoteArg's `multiline: true` opt-in keeps newlines through
    // shell delivery. The legacy `{{description}}` prose var stays sanitized
    // so user-customized single-line templates don't break.
    const templateVars = resolveTaskTemplateVars({
      task,
      defaultBaseBranch: this.getConfig().gitConfig.defaultBaseBranch,
      attachmentPaths,
      devPort: getDevPortForTask(task.id),
      projectPath: this.getConfig().projectPath,
      projectName: this.getConfig().projectName ?? null,
      // A spawn prompt is not a move, so the four move keywords resolve empty
      // here and the picker does not offer them in this context.
      move: null,
      // A workflow task's <workflow> block; null for every other task.
      workflow: readWorkflowPromptFacts(task, this.getConfig().projectId),
      designGuide: this.getConfig().designGuide,
    });
    return this.executeSpawnAgent({
      promptTemplate: skipPromptTemplate ? undefined : (spawnOverrides?.firstMessage ?? DEFAULT_SPAWN_PROMPT_TEMPLATE),
    }, task, templateVars, permissionOverride, resumePrompt, signal, agentOverride, handoffPromptPrefix, spawnOverrides);
  }

  /**
   * Run one column's automations for one trigger.
   *
   * This replaced a `switch` over seven action types. The dispatch now goes
   * through `automationRegistry`, and the per-row guarantees (isolation,
   * timeouts, the run record, retry) live in `runAutomations`, which is where
   * they can be tested once instead of being re-implemented per type.
   *
   * Kept named `executeTransition` deliberately: it is one of the two call
   * sites `spawn-entry-point-parity.test.ts` classifies, and renaming it would
   * quietly take the board path out of that guard's sight.
   */
  async executeTransition(
    task: Task,
    column: Swimlane,
    trigger: AutomationTrigger,
    options: AutomationGroupOptions & {
      /**
       * Run only these rows of the group, in the group's order. The turn-end
       * group passes the rows still pending this visit; every other caller
       * runs the whole group.
       */
      onlyIds?: ReadonlySet<string>;
      /**
       * Run only the rows that need the agent, and record nothing for the
       * rest: the Resume of an agent that was paused when its task entered this
       * column, whose other rows ran at that entry (`agentPaused`). A recovery
       * entry out of Done ran none, and its Resume sends the agent nothing.
       */
      onlyRowsNeedingAgent?: boolean;
    },
  ): Promise<AutomationRunSummary> {
    const empty: AutomationRunSummary = { outcomes: [], failures: [], startedAgent: false };
    if (!this.automationRepo || !this.automationRunRepo) return empty;

    const all = this.automationRepo.getForTrigger(column.id, trigger);
    const automations = all.filter((row) => (!options.onlyIds || options.onlyIds.has(row.id))
      && (!options.onlyRowsNeedingAgent || automationNeedsAgent(row.type)));
    if (automations.length === 0) return empty;

    // The task's own switch, read fresh rather than from the caller's object:
    // a turn end's object predates its paint wait and Condition check.
    const runnable = canTaskRunAutomations(this.taskRepo.getById(task.id) ?? task);
    if (!runnable.ok) return this.recordTaskHeld(automations, task, column, englishText(runnable.reason), options.alreadyDelivered);

    return this.runAutomationGroup(automations, task, column, trigger, options);
  }

  /**
   * Whether the agent is the first thing a column's enter group starts: the
   * column has no enter row, or its first one needs the agent (and starts it).
   * False when a row that needs no agent (a script, a webhook, a legacy Start
   * agent row) runs first: such a row may prepare what the agent reads at
   * launch, so an agent may not start ahead of it (`launchEarlyAgent`'s caller).
   */
  agentStartsFirstOnEnter(column: Pick<Swimlane, 'id'>): boolean {
    if (!this.automationRepo) return true;
    const first = this.automationRepo.getForTrigger(column.id, 'enter')[0];
    return first === undefined || automationNeedsAgent(first.type);
  }

  /**
   * Every row of a group skipped because the task's automations are disabled,
   * one record each with the reason, so the run log says why the task did not
   * move. Nothing runs and no agent starts here: a cold spawn's own fallback
   * still starts the agent as the column's Start an agent setting says.
   *
   * A row the move already typed went out before the switch was thrown, so it
   * is recorded as sent, the way the runner records it, not as skipped.
   */
  private recordTaskHeld(
    automations: ColumnAutomation[],
    task: Task,
    column: Swimlane,
    reason: string,
    alreadyDelivered: ReadonlyMap<string, string> | undefined,
  ): AutomationRunSummary {
    const summary: AutomationRunSummary = { outcomes: [], failures: [], startedAgent: false };
    for (const automation of automations) {
      const runId = alreadyDelivered?.get(automation.id) ?? randomUUID();
      if (alreadyDelivered?.has(automation.id)) {
        this.automationRunRepo?.recordDeliveredByCaller({ id: runId, automation, taskId: task.id }, SENT_WITH_THE_MOVE);
        if (this.automationRunRepo) applyParkedRevision(this.automationRunRepo, runId);
        summary.outcomes.push({ runId, automationId: automation.id, name: automation.name, type: automation.type, columnName: column.name, status: 'succeeded', detail: SENT_WITH_THE_MOVE });
        continue;
      }
      this.automationRunRepo?.recordSkipped({ id: runId, automation, taskId: task.id }, reason);
      summary.outcomes.push({ runId, automationId: automation.id, name: automation.name, type: automation.type, columnName: column.name, status: 'skipped', detail: reason });
    }
    return summary;
  }

  /**
   * Re-run ONE automation against the task's CURRENT state.
   *
   * Separate from `executeTransition` because there is no transition: the task
   * is wherever it is now, which may not be this automation's column at all.
   * That is deliberate and is what the toast and the row both say, because a
   * task can have moved twice since a failure and replaying a stale context
   * would be a worse lie than not offering the button.
   *
   * No `startAgent`: a re-run is not a move, so it must not spawn. A row that
   * needs an agent the task does not have records the skip with the reason,
   * exactly as an exit row does.
   */
  async executeSingleAutomation(
    task: Task,
    column: Swimlane,
    automation: ColumnAutomation,
    options: {
      signal: AbortSignal;
      deliverToAgent: AutomationContext['deliverToAgent'];
      showNotification: (input: NotificationInput) => void;
      onProgress?: (phase: string) => void;
      /**
       * The caller's own budget. Without it the runner falls back to the
       * trigger default, which caps a re-run of an EXIT row at the 60s
       * short-lock budget the re-run path explicitly does not inherit.
       */
      groupBudgetMs?: number;
      /**
       * A re-run of a Move to column row moves the task through this. Run again
       * passes it only for such a row, which it runs outside the task lock.
       */
      moveTask?: AutomationContext['moveTask'];
      /**
       * A re-run of a turn-end row: the session's latest final message, so its
       * Text match and its Condition judge the text a turn end would. Omitted
       * for an enter or exit row, which has none.
       */
      agentReply?: string | null;
    },
  ): Promise<AutomationRunSummary> {
    const empty: AutomationRunSummary = { outcomes: [], failures: [], startedAgent: false };
    if (!this.automationRepo || !this.automationRunRepo) return empty;

    return this.runAutomationGroup([automation], task, column, automation.trigger, {
      ...options,
      // A re-run has no move to name, so the two move keywords resolve empty
      // rather than to whatever the task's last move happened to be.
      fromColumn: null,
      toColumn: null,
    });
  }

  /**
   * The template variables a group's rows resolve against, built once per
   * group. Public so the turn-end group can resolve a Condition's own
   * variables before it checks, with exactly what its rows will see.
   */
  resolveGroupTemplateVars(
    task: Task,
    column: Swimlane,
    trigger: AutomationTrigger,
    options: { fromColumn?: Swimlane | null; toColumn?: Swimlane | null; agentReply?: string | null },
  ): Record<string, string> {
    const config = this.getConfig();
    // task_xml gets the RAW description so multi-line markdown survives;
    // {{description}} stays sanitized for legacy single-line prose templates.
    return resolveTaskTemplateVars({
      task,
      defaultBaseBranch: config.gitConfig.defaultBaseBranch,
      attachmentPaths: this.attachmentRepo?.getPathsForTask(task.id) ?? [],
      devPort: getDevPortForTask(task.id),
      projectPath: config.projectPath,
      projectName: config.projectName ?? null,
      // `column` is the column this automation BELONGS to, which is the same
      // column either end of the move names, but a row should be able to say so
      // without knowing which end it is on. `fromColumn` is legitimately empty
      // for a task born into a column rather than moved into one.
      move: {
        column: column.name,
        fromColumn: options.fromColumn?.name ?? null,
        toColumn: options.toColumn?.name ?? null,
        trigger,
      },
      agentReply: options.agentReply ?? null,
      workflow: readWorkflowPromptFacts(task, config.projectId),
      designGuide: config.designGuide,
    });
  }

  /**
   * Build the Condition check's input for these rows, each Condition's own
   * template variables resolved. Null when nothing can check them.
   */
  conditionCheckInput(
    task: Task,
    column: Swimlane,
    trigger: AutomationTrigger,
    rows: ColumnAutomation[],
    templateVars: Record<string, string>,
    options: { fromColumn?: Swimlane | null; toColumn?: Swimlane | null; agentReply?: string | null },
  ): ConditionPromptInput {
    return {
      task: {
        title: task.title,
        description: task.description,
        labels: task.labels,
        prUrl: task.pr_url,
        prState: task.pr_state,
        prMergeReadiness: task.pr_merge_readiness,
      },
      column: column.name,
      trigger,
      move: trigger === 'turn_end'
        ? null
        : { fromColumn: options.fromColumn?.name ?? null, toColumn: options.toColumn?.name ?? null },
      agentReply: options.agentReply ?? null,
      rows: rows.map((row) => ({
        automationId: row.id,
        name: row.name,
        condition: interpolateTaskTemplate(row.condition ?? '', templateVars),
      })),
    };
  }

  /** Who a column's Condition check is for, so its call is recorded against
   *  this project's ledger with the task and column it judged. */
  conditionCheckCall(task: Task, column: Swimlane): ConditionCheckCall {
    return { projectId: this.getConfig().projectId, taskId: task.id, swimlaneId: column.id, job: 'condition_check' };
  }

  /** Answer Conditions on the Automation agent, or say why that cannot happen. */
  async checkConditions(input: ConditionPromptInput, limits?: ConditionCheckLimits, call?: ConditionCheckCall): Promise<ConditionCheckOutcome> {
    if (!this.services.checkConditions) {
      return { ok: false, reason: 'Set up an Automation agent in Settings > Workflows to check this condition.', cause: 'unavailable' };
    }
    return this.services.checkConditions(input, limits, call);
  }

  /**
   * Answer some rows' Conditions with one call outside any group, each
   * Condition's variables resolved as an enter row's would be. The column's
   * first message asks its Evaluation here when no enter group made a call it
   * could ride (#1303).
   */
  async checkRowConditions(
    task: Task,
    column: Swimlane,
    trigger: AutomationTrigger,
    rows: ColumnAutomation[],
    options: { fromColumn?: Swimlane | null; toColumn?: Swimlane | null },
    limits: ConditionCheckLimits,
  ): Promise<ConditionCheckResult> {
    // The same view of the task the group itself gets (`automationTaskView`).
    const groupTask = automationTaskView(task, column, trigger);
    const templateVars = this.resolveGroupTemplateVars(groupTask, column, trigger, options);
    const outcome = await this.checkConditions(
      this.conditionCheckInput(groupTask, column, trigger, rows, templateVars, options),
      limits,
      this.conditionCheckCall(task, column),
    );
    return outcome.ok
      ? { ok: true, answers: outcome.answers }
      : { ok: false, reason: outcome.reason, callId: outcome.callId ?? null };
  }

  /** The shared body: template variables, the adapter context, and the runner. */
  private async runAutomationGroup(
    automations: ColumnAutomation[],
    task: Task,
    column: Swimlane,
    trigger: AutomationTrigger,
    options: AutomationGroupOptions,
  ): Promise<AutomationRunSummary> {
    const empty: AutomationRunSummary = { outcomes: [], failures: [], startedAgent: false };
    if (!this.automationRunRepo) return empty;

    const config = this.getConfig();
    // Done's enter rows run as a task with no worktree, in the project checkout.
    // Every part of the group reads this view: the variables, the folder, the
    // Condition check and the adapters' `context.task`.
    const groupTask = automationTaskView(task, column, trigger);
    const templateVars = this.resolveGroupTemplateVars(groupTask, column, trigger, options);
    const cwd = agentCwdFor(groupTask, config.projectPath);

    return runAutomations({
      automations,
      column,
      runs: this.automationRunRepo,
      signal: options.signal,
      startAgent: options.startAgent,
      alreadyDelivered: options.alreadyDelivered,
      suppressAgentMessages: options.suppressAgentMessages,
      agentPaused: options.agentPaused,
      agentEndingReason: options.agentEndingReason,
      groupBudgetMs: options.groupBudgetMs,
      conditionAnswers: options.conditionAnswers,
      joinCondition: options.joinCondition,
      conditionUnavailableReason: options.conditionUnavailableReason,
      conditionUnavailableCallId: options.conditionUnavailableCallId,
      // A Text match reads it in code. Left undefined, not null, on enter and
      // exit: there is no final message there, rather than one that failed to read.
      agentReply: options.agentReply,
      userMessage: options.userMessage,
      reportsUserMessages: options.reportsUserMessages,
      holdMoves: options.holdMoves,
      releaseHeldMoves: options.releaseHeldMoves,
      // Enter and exit check their Conditions here, once for the group. The
      // turn-end group checked before it ran anything and passes its answers.
      // Each answer names the call that gave it, so the run rows link to it.
      checkConditions: options.conditionAnswers
        ? undefined
        : async (rows, limits) => {
          const outcome = await this.checkConditions(
            this.conditionCheckInput(groupTask, column, trigger, rows, templateVars, options),
            limits,
            this.conditionCheckCall(task, column),
          );
          return outcome.ok
            ? { ok: true, answers: outcome.answers }
            : { ok: false, reason: outcome.reason, callId: outcome.callId ?? null };
        },
      context: {
        task: groupTask,
        column,
        fromColumn: options.fromColumn ?? null,
        toColumn: options.toColumn ?? null,
        trigger,
        // A script always runs task-relative now: its worktree, or the project
        // checkout when it has none (always, on Done's enter). The old
        // `workingDir` setting existed to opt INTO the worktree, which is what
        // happens by default here.
        cwd,
        runOnHost: hostScriptRunner(config.projectPath, cwd),
        projectId: config.projectId,
        projectPath: config.projectPath,
        projectName: config.projectName ?? null,
        templateVars,
        sessionHost: this.sessionManager,
        deliverToAgent: options.deliverToAgent,
        showNotification: options.showNotification,
        legacySpawnAgent: options.legacySpawnAgent,
        moveTask: options.moveTask,
        onProgress: options.onProgress,
      },
    });
  }

  /**
   * The legacy `spawn_agent` automation's body, reached only through
   * `AutomationContext.legacySpawnAgent`. Public because the adapter cannot
   * carry it: spawning needs CLI detection, trust, permission resolution and
   * the PTY, none of which belongs behind the adapter contract.
   */
  async runLegacySpawnAgent(
    config: AutomationConfig,
    task: Task,
    permissionOverride?: PermissionMode | null,
    signal?: AbortSignal,
    agentOverride?: string,
    spawnOverrides?: SpawnOverrides,
  ): Promise<SpawnOutcome> {
    const engineConfig = this.getConfig();
    const templateVars = resolveTaskTemplateVars({
      task,
      defaultBaseBranch: engineConfig.gitConfig.defaultBaseBranch,
      attachmentPaths: this.attachmentRepo?.getPathsForTask(task.id) ?? [],
      devPort: getDevPortForTask(task.id),
      projectPath: engineConfig.projectPath,
      projectName: engineConfig.projectName ?? null,
      move: null,
      workflow: readWorkflowPromptFacts(task, engineConfig.projectId),
      designGuide: engineConfig.designGuide,
    });
    return this.executeSpawnAgent(config, task, templateVars, permissionOverride, undefined, signal, agentOverride, undefined, spawnOverrides);
  }

  /**
   * The launch a spawn makes for these ids and this command-line prompt, short
   * of building the command: the session's output paths, the shell, the CLI
   * path the shell can run, and the command options. It starts nothing, so an
   * adoption can compute the launch it would make and compare it with the one
   * an early agent made (`launchKeyOf`). Resolving the account may refresh the
   * account folder and copy a resumed conversation's plan file into it; both
   * leave the same files however often they run.
   */
  private async resolveLaunch(input: LaunchInput): Promise<ResolvedLaunch> {
    const appConfig = this.getConfig();
    const { adapter, cliTarget, permissionMode, cwd, task } = input;
    // Directory is named by ptySessionId (internal), NOT agentSessionId (CLI-specific).
    const projectRoot = appConfig.projectPath || cwd;
    const sessionDir = path.join(projectRoot, '.kangentic', 'sessions', input.ptySessionId);
    const { statusOutputPath, eventsOutputPath } = sessionOutputPaths(sessionDir);
    // A plan Kangentic approves into a bypass column can switch to bypass only
    // in a session launched with it available. The writer reads both facts.
    const bypassAvailable = planSpawnNeedsBypass({
      permissionMode,
      agentApprovesPlans: adapter.supportsPlanAutoApproval === true,
      projectId: appConfig.projectId,
      taskId: task.id,
    });

    const shell = shellForTarget(cliTarget) ?? await this.sessionManager.getShell();
    // A `.cmd` head under a PowerShell or Git Bash host hands the multi-line
    // prompt to cmd.exe, which keeps only its first line (#353). Swap in the
    // sibling shim the host can run, else flatten the prompt. Sits after
    // ensureTrust and before buildCommand (spawn-entry-point-parity). The
    // session row persists the ORIGINAL prompt: flattening is a delivery
    // detail, not what the user wrote.
    const followUp = input.promptFollowUp?.trim() ? input.promptFollowUp : undefined;
    let prompt = followUp === undefined ? input.prompt : joinFollowUp(input.prompt, followUp);
    let launch = await resolveShimLaunch({ agentPath: input.detectionPath, shell, prompt });
    const executionTarget = resolveExecutionTarget(input.agentName, appConfig.executionServers, appConfig.execution) ?? undefined;
    const launchOptions = resolveLaunchOptions(adapter, appConfig.launchOptions);
    // The account this session runs on (task #1057). A WSL CLI keeps its single login: an account
    // folder cannot link into a distro's home.
    // A resume names the account its conversation was written on, for an agent that needs it.
    // A WSL CLI has no accounts, so there is nothing to look up.
    const conversationAccountId = cliTarget ? undefined : conversationAccountOf(
      input.canResume ? this.sessionRepo?.listForTaskNewestFirst(task.id) ?? [] : [],
      input.agentSessionId,
      input.canResume,
    );
    // A resume also hands over its conversation, whose plan file may sit in another account's home.
    const resumeConversation = input.canResume && input.agentSessionId ? { agentSessionId: input.agentSessionId, cwd } : undefined;
    const account = cliTarget ? null : await resolveSpawnAccount(input.agentName, input.spawnOverrides?.accountId, conversationAccountId, resumeConversation);
    const commandOptions: SpawnCommandOptions = {
      agentPath: launch.agentPath,
      taskId: task.id,
      prompt: launch.prompt,
      cwd,
      permissionMode,
      projectRoot: appConfig.projectPath || undefined,
      sessionId: input.agentSessionId ?? undefined,
      resume: input.canResume,
      nonInteractive: input.nonInteractive,
      statusOutputPath,
      eventsOutputPath,
      shell,
      mcpServerEnabled: appConfig.mcpServerEnabled,
      browserAutomationEnabled: appConfig.browserAutomationEnabled,
      // Carries this session's own id so the MCP server can identify the caller
      // (see appendCallerSession). Stamped, never looked up, so it cannot drift.
      mcpServerUrl: appendCallerSession(appConfig.mcpServerUrl, input.ptySessionId),
      mcpServerToken: appConfig.mcpServerToken,
      model: input.spawnOverrides?.model ?? undefined,
      effort: input.spawnOverrides?.effort ?? undefined,
      executionTarget,
      launchOptions,
      taskProcessTag: task.id,
      // The session's own id, which a folder-shared adapter file is held under.
      ptySessionId: input.ptySessionId,
      bypassAvailable,
      // A resume in the column the session was paused in keeps the mode its
      // conversation was last in; the rule lives in keepsSessionPermissionMode.
      keepSessionPermissionMode: keepsSessionPermissionMode({
        isResume: input.canResume,
        sameColumnResume: input.spawnOverrides?.keepSessionMode === true,
        adapterRestores: adapter.restoresPermissionModeOnResume === true,
        columnMode: permissionMode,
        lastLaunchedMode: input.retiredPermissionMode,
      }),
      cliTarget,
      account,
      ...(input.spawnOverrides?.sessionStartContext ? { sessionStartContext: input.spawnOverrides.sessionStartContext } : {}),
    };
    const inputInAlternateScreen = adapter.firstPromptMayBeTyped?.(commandOptions) === true;
    // Kept off the line, the prompt is handed back, and the caller types it in.
    // Print mode has no input box to type into.
    const onHost = isSshPlace(cliTarget);
    const keptOffLine = (text: string | null): boolean => text !== null && !promptRidesCommandLine({
      prompt: text,
      resuming: input.canResume,
      adapter,
      launchStrategy: launch.strategy,
      agentPath: launch.agentPath,
      shell,
      mayBeTyped: inputInAlternateScreen && !input.nonInteractive,
      onHost,
    });
    let promptText = prompt?.trim() ? prompt : null;
    let promptKeptOff = keptOffLine(promptText);
    let followUpJoined = followUp !== undefined;
    // A follow-up that left the opening on a line it no longer fits would make
    // the spawn refuse a launch that starts without it (`launchRefusal`). The
    // opening goes without it, and the caller sends it after the spawn.
    if (followUpJoined && promptText !== null && !promptKeptOff
      && !freshPromptRidesCommandLine({ prompt: promptText, agentPath: launch.agentPath, shell, platform: onHost ? 'linux' : process.platform })) {
      followUpJoined = false;
      prompt = input.prompt;
      launch = await resolveShimLaunch({ agentPath: input.detectionPath, shell, prompt });
      commandOptions.agentPath = launch.agentPath;
      commandOptions.prompt = launch.prompt;
      promptText = prompt?.trim() ? prompt : null;
      promptKeptOff = keptOffLine(promptText);
    }
    if (promptKeptOff) commandOptions.prompt = undefined;
    let withoutFollowUp: ResolvedLaunch['withoutFollowUp'] = null;
    if (followUpJoined && !promptKeptOff && !onHost && input.prompt?.trim() && isWindowsBatchShim(launch.agentPath)) {
      const alone = await resolveShimLaunch({ agentPath: input.detectionPath, shell, prompt: input.prompt });
      withoutFollowUp = { prompt: input.prompt, agentPath: alone.agentPath, commandPrompt: alone.prompt };
    }
    return {
      sessionDir,
      statusOutputPath,
      eventsOutputPath,
      bypassAvailable,
      shell,
      commandOptions,
      promptKeptOff,
      prompt,
      followUpJoined,
      withoutFollowUp,
      openingPrompt: promptText === null ? 'none' : promptKeptOff ? 'typed' : 'command_line',
      inputInAlternateScreen,
      resumeAccount: resumeAccountMatch(conversationAccountId, account),
    };
  }

  private executeSpawnAgent(...args: SpawnAgentArguments): Promise<SpawnOutcome> {
    return withHostFilePull((hostFilePull) => this.spawnAgentWithPull(hostFilePull, ...args));
  }

  private async spawnAgentWithPull(hostFilePull: HostFilePull, ...[config, task, vars, permissionOverride, resumePrompt, signal, agentOverride, handoffPromptPrefix, spawnOverrides]: SpawnAgentArguments): Promise<SpawnOutcome> {
    const appConfig = this.getConfig();

    // Resolve which agent adapter to use.
    // agentOverride is the board path's resolved agent (resolveTargetAgent).
    // An in-place restart (a Resume, a settings change) passes none, and runs
    // spawnOverrides.agent, the agent its model and effort were resolved for,
    // so a column's model never reaches another agent (#821).
    // config.agent is a legacy field kept for user-customized actions.
    // appConfig.defaultAgent is the project-level fallback.
    const agentName = agentOverride ?? spawnOverrides?.agent ?? config.agent ?? appConfig.defaultAgent ?? 'claude';
    const adapter = agentRegistry.getOrThrow(agentName);
    const cliPathOverride = appConfig.cliPathOverrides[agentName] ?? null;

    const cwd = agentCwdFor(task, appConfig.projectPath);
    // A remote project runs its agent on a host (#913): the CLI is not detected here, it is the host's
    // own, named by the adapter. The launch is the path map to the host and the descriptor performSpawn
    // takes. Null for a project on this computer, which goes on exactly as before.
    // Where the CLI runs (a WSL distro, for a CLI installed in one), resolved
    // once for this spawn. A distro CLI runs in that distro's shell, whatever
    // the Terminal setting says.
    const spawnCli = await resolveSpawnCli({ projectPath: appConfig.projectPath, cwd, adapter, cliPathOverride });
    // Detection can wait seconds for a CLI an update is replacing, and a cancelled start writes no trust
    // entry and shows no "not found".
    signal?.throwIfAborted();
    if (!spawnCli) throw new AgentCliNotFoundError(agentName, adapter.displayName);
    const { remoteLaunch, cliTarget } = spawnCli;
    const detectedCliPath = spawnCli.cliPath;
    console.log(remoteLaunch
      ? `[spawnAgent] ${agentName} runs on host ${remoteLaunch.remote.hostId.slice(0, 8)} as ${detectedCliPath}`
      : `[spawnAgent] ${agentName} CLI found at ${detectedCliPath} (v${spawnCli.version})`);
    // A handoff points the receiving agent at the prior session's file; a CLI
    // in a WSL distro opens it by the path the distro sees.
    if (cliTarget && handoffPromptPrefix) {
      handoffPromptPrefix = mapHandoffSessionPath(handoffPromptPrefix, (hostPath) => cliPathForTarget(hostPath, cliTarget));
    }
    // A prompt names a remote task's attachments where its agent reads them, so they go there first.
    if (remoteLaunch) {
      vars = await withAttachmentsOnHost(appConfig.projectPath, this.attachmentRepo?.getPathsForTask(task.id) ?? [], vars, signal);
    }

    // permissionOverride carries the destination lane's mode; the "plan
    // always wins, else task -> lane -> global" rule lives in
    // resolveEffectivePermissionMode (spawn-preamble.ts).
    const permissionMode = resolveEffectivePermissionMode(
      task.permission_mode, permissionOverride, appConfig.permissionMode as PermissionMode,
    );

    // Pre-populate trust so the agent doesn't block on the trust dialog.
    // This covers both worktree paths and the main project path (important
    // for demo mode where the project has never been opened in Claude Code).
    // A CLI on a host edits its trust and hook files there: pulled into the folders the adapter edits
    // before it runs, pushed back after the command is built (#913). Null for any other spawn.
    const hostFiles = await pullHostFilesFor(adapter, cwd, cliTarget);
    hostFilePull.sync = hostFiles;
    await adapter.ensureTrust(cwd, cliTarget);
    console.log(`[spawnAgent] Trust ensured for ${cwd}`);

    // Which session this spawn belongs to: null = the task's main session, the
    // swimlane id for an 'isolated'-strategy column.
    const isolatedSwimlaneId = spawnOverrides?.isolatedSwimlaneId ?? null;

    // Resolve whether to resume an existing session or spawn fresh.
    // The intent resolver queries by adapter.sessionType AND isolated_swimlane_id,
    // so cross-agent and main-vs-isolated resume mismatches are structurally
    // impossible (no guard needed). Resume is only attempted when agent_session_id
    // is non-null (real CLI session ID has been captured or pre-specified).
    const spawnIntentOptions = {
      taskId: task.id,
      sessionType: adapter.sessionType,
      isolatedSwimlaneId,
      sessionRepo: this.sessionRepo,
      promptTemplate: config.promptTemplate,
      templateVars: vars,
      resumePrompt,
      forceFresh: spawnOverrides?.forceFresh,
    };
    let intent = resolveSpawnIntent(spawnIntentOptions);
    if (spawnOverrides?.resumeOnly && intent.mode !== 'resume') return DECLINED_SPAWN;

    // The id a resume would hand the CLI: the captured/specified ID from the DB
    // record, reconciled against the retiring record's own status.json (a
    // /clear-style fork in the final seconds before suspend can leave the DB
    // one id behind - see resume-id-reconcile.ts). Runs BEFORE the cwd
    // migration so the migration keys on the id actually being resumed, and
    // both run before the conversation check below, which needs that id and
    // the migrated file.
    const resumedAgentSessionId = intent.mode === 'resume'
      ? await reconcileResumeAgentSessionId({
          adapter,
          recordId: intent.retireRecordId,
          storedAgentSessionId: intent.agentSessionId,
          cwd: intent.resumeFromCwd,
          projectPath: appConfig.projectPath || cwd,
          sessionRepo: this.sessionRepo,
          // The conversation resumes where this spawn's CLI runs.
          place: cliTarget,
          // Stops the CLI's own background session holding the conversation, if any. Not for a host's
          // CLI: that would run a command on this computer, where the session is not.
          cliPath: remoteLaunch ? undefined : detectedCliPath,
        })
      : null;

    // If the task's worktree was renamed since the session last ran, its history
    // lives under the OLD cwd's slug and `--resume` would look under the new cwd
    // and find nothing. Migrate it to the new cwd before the check and the
    // command. Best-effort; on failure the resume proceeds unchanged.
    if (intent.mode === 'resume') {
      await migrateResumeCwdIfRenamed({
        adapter,
        agentSessionId: resumedAgentSessionId,
        canResume: true,
        oldCwd: intent.resumeFromCwd,
        newCwd: cwd,
        projectPath: appConfig.projectPath,
        place: cliTarget,
      });
    }

    // A resume the CLI cannot serve would spawn `--resume <id>`, get "No
    // conversation found", and leave the user on a bare shell. Two cases are
    // decided here (resume-conversation-guard.ts); anything the check cannot
    // prove resumes as before.
    let startOver: SpawnOutcome['startOver'] = null;
    let recapOnly = false;
    // The fresh start opens on the prompt the lineage owed (`owedPromptOpening`).
    let owedPromptReplayed = false;
    let expiredNotice: ConversationExpiredNotice | null = null;
    // What the check read, for a launch report if this resume fails anyway.
    let resumeEvidence: ResumeEvidenceSummary | null = null;
    if (intent.mode === 'resume' && resumedAgentSessionId) {
      const { lineage, lastActiveAt } = resolveResumeLineage({
        taskRecords: this.sessionRepo?.listForTaskNewestFirst(task.id) ?? [],
        retiringRecordId: intent.retireRecordId,
        resumedAgentSessionId,
      });
      const { verdict, evidence, promptOwed } = await assessResumeConversationWithEvidence({
        adapter,
        agentSessionId: resumedAgentSessionId,
        records: lineage,
        cwd,
        projectPath: appConfig.projectPath || cwd,
        place: cliTarget,
        resumeFromCwd: intent.resumeFromCwd,
      });
      resumeEvidence = evidence;
      // Either verdict below starts fresh with a prompt or a recap.
      if (spawnOverrides?.resumeOnly && verdict !== 'unknown') return DECLINED_SPAWN;

      if (verdict === 'never-started') {
        console.log(
          `[spawnAgent] Resume downgraded to fresh for task ${task.id.slice(0, 8)}:`
          + ` agent session ${resumedAgentSessionId.slice(0, 8)} never wrote a conversation`
          + ` (session ended before its first turn)`,
        );
        startOver = 'never-started';
        // Re-RESOLVE, rather than just clearing a boolean. The two branches of
        // resolveSpawnIntent do not carry the same prompt: resume takes
        // `resumePrompt` (undefined for an ordinary task spawn) while fresh
        // interpolates `promptTemplate`. Flipping a flag would therefore boot a
        // brand-new `--session-id` with NO task prompt - and a promptless
        // session suspended before the user types is precisely the zero-turn
        // conversation this guard detects, so the downgrade would seed its own
        // next false positive. `forceFresh` takes the fresh branch whole: the
        // interpolated prompt, a null agentSessionId, and the same poisoned
        // record still retired.
        intent = resolveSpawnIntent({ ...spawnIntentOptions, forceFresh: true });
        // The Resume button, on a conversation the row alone proves never ran:
        // it opens on the prompt the lineage owes instead, as startup recovery
        // does and as the failed launch's heal did. The lineage is this
        // check's own, the one the verdict was decided on. A move passes no
        // `owedPromptOpening` and keeps the column's prompt above.
        const owedPromptOpening = promptOwed ? spawnOverrides?.owedPromptOpening : undefined;
        if (owedPromptOpening) {
          owedPromptReplayed = true;
          intent = { ...intent, prompt: owedPromptOpening(owedPromptOf(lineage)) };
        }
      } else if (verdict === 'expired') {
        startOver = 'expired';
        // The task's main session starts from the recap alone: a conversation
        // old enough for the agent to delete belongs to a stale task, so the
        // carried message (a column's message, a plan-exit continuation) and
        // the column's task template are not sent, and the agent summarizes
        // where the work stands and waits. An isolated column set to keep its
        // own conversation runs its normal fresh pass, with the recap as
        // context: its conversation being old says nothing about the task.
        const onMainSession = isolatedSwimlaneId === null;
        console.log(
          `[spawnAgent] Resume replaced by a fresh session for task ${task.id.slice(0, 8)}:`
          + ` the ${adapter.displayName} conversation ${resumedAgentSessionId.slice(0, 8)} is gone`
          + ` (last active ${lastActiveAt ?? 'unknown'})`,
        );
        // `forceFresh` retires the old record (kept, marked exited) and
        // resolves a fresh intent; only the prompt differs between the cases.
        const freshIntent = resolveSpawnIntent({ ...spawnIntentOptions, forceFresh: true });
        // The recap shares the command line with the column's own prompt (an
        // isolated column) and a handoff pointer, so it fits in what they leave.
        const besideRecap = [onMainSession ? null : freshIntent.prompt, handoffPromptPrefix]
          .filter((text): text is string => Boolean(text));
        const recap = await buildExpiredConversationRecap({
          task,
          agentDisplayName: adapter.displayName,
          previousAgentSessionId: resumedAgentSessionId,
          lastActiveAt,
          cwd,
          baseBranch: vars.baseBranch || 'main',
          mode: onMainSession ? 'whole-prompt' : 'context',
          // Each joins the recap with a blank line.
          reservedChars: besideRecap.reduce((total, text) => total + commandLineLength(text) + 2, 0),
        }, this.services.recapSources);
        if (onMainSession) {
          recapOnly = true;
          intent = { ...freshIntent, prompt: recap };
        } else {
          // An empty recap left no room beside the column's prompt.
          intent = { ...freshIntent, prompt: [recap, freshIntent.prompt].filter(Boolean).join('\n\n') };
        }
        expiredNotice = {
          projectId: appConfig.projectId,
          taskId: task.id,
          taskTitle: task.title,
          lastActiveAt,
        };
      }
    }
    const canResume = intent.mode === 'resume';
    // A fresh spawn takes the template over `resumePrompt` (resolveSpawnIntent),
    // so a resume that started over, or a forced-fresh spawn, left the carried
    // message out. A recap-only start withholds it on purpose instead. A start
    // that replays the owed prompt has no template in its slot: its caller built
    // the whole opening, the carried message included, so nothing is left out.
    const templateTookSlot = !canResume && !recapOnly && !owedPromptReplayed
      && Boolean(resumePrompt?.trim()) && Boolean(spawnIntentOptions.promptTemplate);
    // A carried message the caller lets follow the template goes in the opening,
    // after it, so the agent's first turn has it (#1138). Left out, it waited
    // out that whole turn.
    const carriedFollowUp = templateTookSlot && spawnOverrides?.carriedMessageJoinsTemplate === true
      ? resumePrompt
      : undefined;
    // The handoff pointer or setup note that leads the prompt. A prompt that is
    // a slash command (a column's first message can be one) runs only as the
    // prompt's first word, so it gets none, and a setup note left off it does
    // not cost the early agent its adoption below.
    const opensOnSlashCommand = Boolean(intent.prompt && isSlashCommand(intent.prompt));
    const promptPrefix = opensOnSlashCommand ? undefined : handoffPromptPrefix;
    if (handoffPromptPrefix && opensOnSlashCommand) {
      console.log(`[spawnAgent] Task ${task.id.slice(0, 8)} opens on a slash command, so its prompt prefix is not sent.`);
    }
    // What every launch this spawn resolves shares; an adoption's and the
    // fresh one's differ only in their ids, prompt and resume.
    const launchBase = {
      task,
      agentName,
      adapter,
      detectionPath: detectedCliPath,
      cliTarget,
      permissionMode,
      cwd,
      nonInteractive: config.nonInteractive ?? false,
      spawnOverrides,
    };

    // An agent launched while the task's worktree ran its setup script. A fresh
    // spawn with the same launch takes it over and types its prompt in; any
    // other spawn discards it before starting its own, so the task never has
    // two agents.
    const earlyAgent = spawnOverrides?.earlyAgent;
    if (earlyAgent && !earlyAgent.isSettled()) {
      const adopted = canResume || startOver !== null || recapOnly || promptPrefix
        ? null
        : await this.adoptEarlyAgent(earlyAgent, {
          ...launchBase,
          canResume: false,
          ptySessionId: earlyAgent.sessionId,
          agentSessionId: earlyAgent.agentSessionId,
          prompt: undefined,
        }, {
          intent,
          isolatedSwimlaneId,
          // Typed in, so a follow-up always fits.
          openingPrompt: carriedFollowUp === undefined ? intent.prompt : joinFollowUp(intent.prompt, carriedFollowUp),
          // Handed back as a launch hands it back, so the caller sends it after
          // the opening, as it does after a template on the command line.
          unsentPrompt: templateTookSlot && carriedFollowUp === undefined ? resumePrompt ?? null : null,
          signal,
        });
      if (adopted) return adopted;
      await earlyAgent.discard();
    }

    let prompt = intent.prompt;

    // Session history reference overlay (separate from the resume/fresh decision).
    // Prepends a pointer to the source agent's native session file.
    if (promptPrefix) {
      prompt = prompt
        ? promptPrefix + '\n\n' + prompt
        : promptPrefix;
    }

    // Generate PTY session ID upfront (used for directory naming, DB primary key).
    // This is Kangentic's internal ID, separate from the agent CLI's session ID.
    const ptySessionId = randomUUID();

    // Resolved before a fresh conversation's id, which depends on the prompt the
    // command ends up carrying: the handoff and a follow-up are in it by now, and
    // one that will be typed in is not. So nothing it decides may depend on that
    // id, which the command options get below. It starts nothing, so an abort
    // below leaves nothing behind, and a spawn aborted already resolves nothing.
    signal?.throwIfAborted();
    const launch = await this.resolveLaunch({
      ...launchBase, canResume, ptySessionId, agentSessionId: canResume ? resumedAgentSessionId : null, prompt,
      promptFollowUp: carriedFollowUp,
      retiredPermissionMode: canResume ? intent.retiredPermissionMode : null,
    });

    // agent_session_id: the agent CLI's real session ID for --resume/--session-id.
    // - Resume: the reconciled id above.
    // - Fresh: an id the CLI accepts, or one it creates before launch when this
    //   start will not report its own (Cursor's session screen). Otherwise null,
    //   and hooks or the print stream fill it in after launch.
    const freshId = canResume
      ? null
      : await resolveFreshAgentSessionId(adapter, {
          cliPath: detectedCliPath,
          workingDirectory: cwd,
          permissionMode,
          nonInteractive: config.nonInteractive,
          prompt: launch.commandOptions.prompt,
          signal,
          place: cliTarget,
          executionTarget: launch.commandOptions.executionTarget,
        });
    const agentSessionId = canResume ? resumedAgentSessionId : freshId?.agentSessionId ?? null;
    // This launch minted the id, so its record names a conversation only once
    // its CLI runs (`SessionRecord.agent_never_ran_at`).
    const mintedAgentSessionId = !canResume && agentSessionId !== null;
    launch.commandOptions.sessionId = agentSessionId ?? undefined;
    // A conversation made on an agent server for this spawn is dropped when the
    // spawn stops before its terminal starts: the adapter may have started its
    // first turn there (`abandonFreshSession`).
    const abandonFreshSession = (): void => {
      const serverTarget = launch.commandOptions.executionTarget;
      if (mintedAgentSessionId && agentSessionId && serverTarget) adapter.abandonFreshSession?.(agentSessionId, serverTarget);
    };
    // A move that aborted this spawn while the chat was being created stops
    // here, before the session directory and the command exist.
    if (signal?.aborted) abandonFreshSession();
    signal?.throwIfAborted();

    console.log(
      // Reports the mode actually spawned, not the resolver's proposal: a
      // conversation that never started or was deleted becomes fresh above.
      `[spawnAgent] task=${task.id.slice(0, 8)} intent=${canResume ? 'resume' : 'fresh'} session=${isolatedSwimlaneId ?? 'main'}`
      + ` agent=${agentName} ptySessionId=${ptySessionId.slice(0, 8)}`
      + (agentSessionId ? ` agentSessionId=${agentSessionId.slice(0, 8)}` : '')
      + (intent.retireRecordId ? ` retiring=${intent.retireRecordId.slice(0, 8)}` : '')
      + (startOver ? ` startOver=${startOver}` : ''),
    );

    const { statusOutputPath, eventsOutputPath, shell } = launch;
    let preparedLaunch: ReturnType<TransitionEngine['prepareLaunch']>;
    try {
      preparedLaunch = this.prepareLaunch(adapter, launch, ptySessionId, cwd, signal);
      // A push that fails means this command never reaches spawn() to own its hold.
      await pushHostFilesForSpawn(hostFiles, ptySessionId, () => releaseCommandHold(adapter, cwd, ptySessionId));
    } catch (error) {
      abandonFreshSession();
      throw error;
    }
    const { command, extraEnv, rebuildCommand } = preparedLaunch;
    // Read only now: building the command can still take the prompt, or the
    // follow-up, off it. The opening as launched, the follow-up in it when it fit.
    const { promptKeptOff } = launch;
    prompt = launch.prompt;

    // Where an isolated column's pass begins, so the main conversation, resumed
    // after it, can be told the commits it made. Read before the spawn: the
    // agent may commit within its first seconds. Never fails the spawn.
    let startHeadSha: string | null = null;
    if (isolatedSwimlaneId !== null && this.services.readStartHead) {
      try {
        startHeadSha = await this.services.readStartHead(cwd);
      } catch {
        startHeadSha = null;
      }
    }

    console.log(`[spawnAgent] Spawning PTY session for ${agentName}...`);
    const session = await this.sessionManager.spawn({
      id: ptySessionId,
      taskId: task.id,
      projectId: appConfig.projectId,
      command,
      rebuildCommand,
      cwd,
      startPath: spawnOverrides?.startPath ?? (canResume ? 'resume' : 'board'),
      openingPrompt: launch.openingPrompt,
      sessionIdCreation: freshId?.sessionIdCreation ?? 'not_asked',
      mintedAgentSessionId,
      agentCliVersion: spawnCli.version,
      agentCliPath: launch.commandOptions.agentPath,
      resumeEvidence: canResume && resumeEvidence ? { ...resumeEvidence, account: launch.resumeAccount } : null,
      env: extraEnv ?? undefined,
      statusOutputPath,
      eventsOutputPath,
      resuming: canResume,
      agentParser: adapter,
      agentName: adapter.name,
      accountId: launch.commandOptions.account?.id ?? null,
      accountKind: launch.commandOptions.account?.kind ?? null,
      agentSessionId,
      isolatedSwimlaneId,
      permissionMode,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      // An adapter that may take its first prompt typed draws its input box in
      // the alternate screen and any screen before it outside, so a later
      // background paste waits for the box (SessionManager.awaitInputReady).
      inputInAlternateScreen: launch.inputInAlternateScreen,
      // The grid recorded on the record this spawn retires. Only used when no
      // in-memory predecessor speaks for it (a resume after a desktop restart).
      ...(intent.restoredGrid ? { restoredGrid: intent.restoredGrid } : {}),
      // The shell the command was built for, and where its CLI runs.
      shell,
      cliTarget: toStoredCliTarget(cliTarget),
      // A remote project's agent runs on its host: the PTY, its cwd and its environment are the host's.
      ...(remoteLaunch ? { remote: remoteLaunch.remote } : {}),
    }).catch((error: unknown) => {
      // No session record will name the conversation, so nothing would reach it again.
      abandonFreshSession();
      throw error;
    });

    console.log(`[spawnAgent] PTY session created: id=${session.id.slice(0, 8)} status=${session.status}`);

    // Persist session record for resume capability
    this.commitSessionRecord({
      task,
      agentName,
      adapter,
      // The id the spawn was given, which `sessionManager.spawn` keeps.
      sessionId: ptySessionId,
      status: session.status as 'running' | 'queued',
      // Queued, or a terminal that failed to start: the CLI has not run.
      agentNotRunYet: mintedAgentSessionId && session.status !== 'running',
      retireRecordId: intent.retireRecordId,
      isolatedSwimlaneId,
      agentSessionId: agentSessionId ?? null,
      command,
      cwd,
      permissionMode,
      prompt: prompt ?? null,
      cliTarget,
      spawnOverrides,
      startHeadSha,
      accountId: launch.commandOptions.account?.id ?? null,
      // A queued resume whose command carries the column's message: until it is
      // promoted, that message exists nowhere else (`prompt_owed_swimlane_id`).
      promptOwedSwimlaneId: canResume && session.status === 'queued' && !promptKeptOff && prompt ? task.swimlane_id : null,
    });

    // Told only once the new session exists: a spawn that failed or was
    // cancelled above started nothing to announce. A recap-only session's
    // first turn is a summary for the user, so it runs no turn-end rows.
    if (recapOnly) markRecapSession(session.id);
    if (expiredNotice) this.services.onConversationExpired?.(expiredNotice);
    // A spawn whose prompt was kept off its command line opens idle, and the
    // caller types the prompt in once the agent is ready. Claude's resume
    // reloads its context with no hook, which the status heartbeat would read as
    // thinking for 30 s, holding that delivery back; the restart path asserts
    // idle for the same reason. A fresh spawn whose prompt waits to be typed has
    // no turn running either. Any real turn hook clears it.
    if (promptKeptOff) this.sessionManager.markIdleAuthoritative(session.id);
    const carriedMessage = templateTookSlot && !launch.followUpJoined ? resumePrompt ?? null : null;
    // A fresh spawn's prompt is the session's opening, whatever it holds (the
    // task template, a column's message), so it goes as an adopted early agent's
    // does: typed first, then treated as a prompt that rode the command line.
    if (promptKeptOff && !canResume) {
      return { startOver, recapOnly, unsentPrompt: carriedMessage, typedOpening: prompt ?? null };
    }
    return { startOver, recapOnly, unsentPrompt: promptKeptOff ? prompt ?? null : carriedMessage };
  }

  /**
   * Ready a resolved launch for its PTY: the session directory, the command,
   * the plan approval note and the environment. Shared by a spawn and an early
   * launch. It changes `launch` when the built line sits at a `.cmd` shim that
   * cannot be read past (`stepAroundUnreadShim`), so read `prompt`,
   * `promptKeptOff` and `followUpJoined` off it after this. A failure after the
   * command was built releases the hold the build took, since no
   * `sessionManager.spawn` follows to own it.
   */
  private prepareLaunch(
    adapter: AgentAdapter,
    launch: ResolvedLaunch,
    ptySessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): {
    command: string;
    extraEnv: Record<string, string> | null;
    rebuildCommand: NonNullable<SpawnSessionInput['rebuildCommand']>;
  } {
    try {
      fs.mkdirSync(launch.sessionDir, { recursive: true });
    } catch (error) {
      console.error(`[spawnAgent] Failed to create session directory: ${launch.sessionDir}`, error);
      throw new Error(`Cannot create session directory at ${launch.sessionDir}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const buildFrom = (options: SpawnCommandOptions): string => adapter.buildCommand(options);
    let command = buildFrom(launch.commandOptions);
    // What a queued session's settings change calls. Only the two flags move, so
    // the prompt, the session id and the hold the build took stay this launch's.
    const rebuildCommand: NonNullable<SpawnSessionInput['rebuildCommand']> = ({ model, effort }) => buildFrom({
      ...launch.commandOptions,
      model: model ?? undefined,
      effort: effort ?? undefined,
    });
    notePlanApprovalSpawn(ptySessionId, { sessionDir: launch.sessionDir, bypassAvailable: launch.bypassAvailable });
    try {
      const extraEnv = buildSessionEnv(adapter, launch.commandOptions);
      const shimStart = launch.commandOptions.prompt === undefined ? null : unreadShimStartOf({
        command,
        shell: launch.shell,
        env: extraEnv ?? undefined,
        statusOutputPath: launch.statusOutputPath,
        eventsOutputPath: launch.eventsOutputPath,
        agentParser: adapter,
        onHost: isSshPlace(launch.commandOptions.cliTarget),
      });
      if (shimStart !== null && stepAroundUnreadShim(launch, shimStart)) command = buildFrom(launch.commandOptions);
      console.log(`[spawnAgent] agent=${adapter.name} Command: ${command.slice(0, 120)}...`);
      // Last chance to abort before creating a PTY process
      signal?.throwIfAborted();
      return { command, extraEnv, rebuildCommand };
    } catch (error) {
      // The built command never reached spawn() (an abort or a buildEnv
      // failure), so release the hold it took. From the spawn() call on,
      // spawn() releases a spawn that never runs and a session owns its own.
      releaseCommandHold(adapter, cwd, ptySessionId);
      throw error;
    }
  }

  /**
   * Make a started session the task's: its `session_id` and agent, then the
   * session record a resume reads, retiring the one it replaces, with the model
   * and effort its command applied. Shared by a spawn and an adoption.
   */
  private commitSessionRecord(record: {
    task: Task;
    agentName: string;
    adapter: AgentAdapter;
    sessionId: string;
    status: 'running' | 'queued';
    /**
     * A fresh launch that minted its agent session id and whose CLI has not run
     * yet: it is queued, or its terminal failed to start. Its record is marked
     * (`agent_never_ran_at`) until the CLI starts. Absent for an adoption.
     */
    agentNotRunYet?: boolean;
    retireRecordId: string | null;
    isolatedSwimlaneId: string | null;
    agentSessionId: string | null;
    command: string;
    cwd: string;
    permissionMode: PermissionMode;
    prompt: string | null;
    cliTarget: CliTarget | null;
    spawnOverrides: SpawnOverrides | undefined;
    /** Where an isolated column's pass begins (`SessionRecord.start_head_sha`); null when unread. */
    startHeadSha: string | null;
    /**
     * The agent account the session runs on (`SessionRecord.account_id`): the `default` row's id
     * for the agent's own login. Null only when no account was resolved (an agent without
     * accounts, a CLI in WSL).
     */
    accountId?: string | null;
    /**
     * The column a queued resume owes its command-line prompt in
     * (`SessionRecord.prompt_owed_swimlane_id`), or null. Absent for an adoption.
     */
    promptOwedSwimlaneId?: string | null;
  }): void {
    this.taskRepo.update({
      id: record.task.id,
      session_id: record.sessionId,
      agent: record.agentName,
    });
    if (!this.sessionRepo) return;
    // Retire the old same-type record if resuming (suspended/orphaned -> exited).
    // Type-scoped: only retires the matching agent's record, preserving
    // other agents' suspended sessions for future resume.
    if (record.retireRecordId) retireRecord(this.sessionRepo, record.retireRecordId);
    this.sessionRepo.insert({
      id: record.sessionId,
      task_id: record.task.id,
      session_type: record.adapter.sessionType,
      isolated_swimlane_id: record.isolatedSwimlaneId,
      agent_session_id: record.agentSessionId,
      command: record.command,
      cwd: record.cwd,
      permission_mode: record.permissionMode,
      prompt: record.prompt,
      status: record.status,
      exit_code: null,
      started_at: new Date().toISOString(),
      suspended_at: null,
      exited_at: null,
      suspended_by: null,
      cli_target: serializeCliTarget(record.cliTarget),
      start_head_sha: record.startHeadSha,
      account_id: record.accountId ?? null,
      // What the agent has already said about its transcript. A session this
      // spawn just started has said nothing yet, and its reports are written as
      // they arrive. An adopted early agent started while it was hidden, so its
      // SessionStart hook fired with no record to write to, and that hook does
      // not fire again.
      transcript_path: this.sessionManager.getAgentReportedTranscriptPath?.(record.sessionId) ?? null,
    });
    // A quit or a crash can end it before its CLI starts, and a resume of the
    // minted id would print "No conversation found" (Sentry DESKTOP-2M).
    if (record.agentNotRunYet) this.sessionRepo.markAgentNeverRan(record.sessionId);
    // A quit, a crash or a pause before its promotion would otherwise resume it
    // with nothing to do, its column's message lost with the command line.
    if (record.promptOwedSwimlaneId) this.sessionRepo.markPromptOwed(record.sessionId, record.promptOwedSwimlaneId);
    // The prompt is Kangentic's own text, whether it rides the command line or
    // is typed in later (#1078). A resume's first turn is anchored, so without
    // this its prompt (a column message naming "signed off") would read as the
    // user's message. Recorded as the original, before any shim flattening.
    if (record.prompt) recordKangenticTypedInProject(this.getConfig().projectId, record.sessionId, record.prompt);
    // A fresh spawn's seeded first turn was announced inside the spawn, before
    // this row existed, so its open turn found no row to land on. Announced
    // again now, a restart in the first turn still carries it (#173).
    this.sessionManager.reannounceOpenTurn?.(record.sessionId);
    // Record the model/effort this spawn/resume actually applied via the CLI
    // flags (the same `spawnOverrides` that fed `commandOptions`). This is the
    // ground truth a later column transition diffs against, so a move into a
    // same-valued column never restarts the session. null = agent default
    // (no flag).
    this.sessionRepo.updateAppliedSettings(record.sessionId, {
      model: record.spawnOverrides?.model ?? null,
      effort: record.spawnOverrides?.effort ?? null,
    });
  }

  /**
   * Take over an agent launched while the task's worktree ran its setup script,
   * in place of the fresh launch this spawn would make. Only when it is still
   * running and hidden, and the launch this spawn would make with its ids and no
   * command-line prompt is the one it was started with (`launchKey`). Commits it
   * the way a spawn commits a new session (the task's `session_id`, the session
   * record) and hands the opening prompt back as `typedOpening`, and a carried
   * message the template left out as `unsentPrompt`, as a launch would. Returns
   * null to have the caller discard it and launch as usual.
   */
  private async adoptEarlyAgent(
    earlyAgent: EarlyAgentHandle,
    launchInput: LaunchInput,
    adoption: {
      intent: ReturnType<typeof resolveSpawnIntent>;
      isolatedSwimlaneId: string | null;
      /** The prompt the launch's command line would have carried, typed in instead. */
      openingPrompt: string | undefined;
      /** The carried message the opening left out (`SpawnOutcome.unsentPrompt`). */
      unsentPrompt: string | null;
      signal?: AbortSignal;
    },
  ): Promise<SpawnOutcome | null> {
    const { task, agentName, adapter, cwd, permissionMode } = launchInput;
    const taskLabel = task.id.slice(0, 8);
    if (earlyAgent.taskId !== task.id || earlyAgent.cwd !== cwd || earlyAgent.agentName !== agentName) {
      console.log(`[spawnAgent] Early agent for task ${taskLabel} not adopted: started for another task, folder or agent`);
      return null;
    }
    if (!this.sessionManager.isHiddenUntilAdopted(earlyAgent.sessionId)) {
      console.log(`[spawnAgent] Early agent for task ${taskLabel} not adopted: it is no longer running`);
      return null;
    }
    const { commandOptions: adoptedOptions } = await this.resolveLaunch(launchInput);
    if (launchKeyOf(agentName, adoptedOptions) !== earlyAgent.launchKey) {
      console.log(`[spawnAgent] Early agent for task ${taskLabel} not adopted: the spawn now launches it differently`);
      return null;
    }
    // Its input box is in the alternate screen; a screen it shows first (an
    // MCP server approval) is not, and typing there would answer it. Such an
    // agent is relaunched as before, so the user answers that screen.
    const inputReadyBudgetMs = earlyAgent.launchedAt + EARLY_AGENT_INPUT_READY_BUDGET_MS - Date.now();
    const atInput = await this.sessionManager.awaitAltScreen(earlyAgent.sessionId, inputReadyBudgetMs, adoption.signal);
    // A move that superseded this one ended the wait: no relaunch either.
    adoption.signal?.throwIfAborted();
    if (!atInput) {
      console.log(`[spawnAgent] Early agent for task ${taskLabel} not adopted: it is not at its input box (a screen it shows first, or no fullscreen renderer)`);
      return null;
    }
    adoption.signal?.throwIfAborted();
    if (!this.sessionManager.adoptSession(earlyAgent.sessionId)) {
      console.log(`[spawnAgent] Early agent for task ${taskLabel} not adopted: it exited before the spawn took it over`);
      return null;
    }
    earlyAgent.markAdopted();
    // An agent that reports its own id (no `--session-id`) may have reported it
    // while hidden, when no listener could record it; the live row has it.
    const agentSessionId = this.sessionManager.getSession(earlyAgent.sessionId)?.agentSessionId ?? earlyAgent.agentSessionId;
    // Where an isolated column's pass begins. The adopted agent has had no
    // prompt, so it has made no commit yet. Never fails the adoption.
    let startHeadSha: string | null = null;
    if (adoption.isolatedSwimlaneId !== null && this.services.readStartHead) {
      try {
        startHeadSha = await this.services.readStartHead(cwd);
      } catch {
        startHeadSha = null;
      }
    }

    this.commitSessionRecord({
      task,
      agentName,
      adapter,
      sessionId: earlyAgent.sessionId,
      status: 'running',
      retireRecordId: adoption.intent.retireRecordId,
      isolatedSwimlaneId: adoption.isolatedSwimlaneId,
      agentSessionId: agentSessionId ?? null,
      command: earlyAgent.command,
      cwd,
      permissionMode,
      prompt: adoption.openingPrompt ?? null,
      cliTarget: launchInput.cliTarget,
      spawnOverrides: launchInput.spawnOverrides,
      startHeadSha,
      accountId: adoptedOptions.account?.id ?? null,
    });
    console.log(
      `[spawnAgent] task=${taskLabel} adopted the agent started during its setup script:`
      + ` agent=${agentName} ptySessionId=${earlyAgent.sessionId.slice(0, 8)}`
      + (adoption.openingPrompt?.trim() ? ', its opening prompt goes in now' : ', with no opening prompt'),
    );
    return {
      startOver: null,
      recapOnly: false,
      unsentPrompt: adoption.unsentPrompt,
      typedOpening: adoption.openingPrompt?.trim() ? adoption.openingPrompt : null,
    };
  }

  /**
   * Launch a task's agent while its new worktree's setup script runs, before
   * the prompt can be sent. Nothing is written to the database, and the session
   * is hidden until the task's spawn adopts it after the script exits
   * (`SpawnOverrides.earlyAgent`), so a script that fails or a move that
   * supersedes this one leaves only a process to discard.
   *
   * Returns null, launching nothing, unless the spawn would be fresh (no
   * conversation to resume on the target track), the adapter can take this
   * launch's first prompt typed (`firstPromptMayBeTyped`), a concurrency slot is
   * free, and the task has no session row. The caller has already decided the agent, the
   * permission mode and the overrides the spawn will use; an adoption that
   * finds any of them changed discards this agent.
   */
  async launchEarlyAgent(input: {
    task: Task;
    /** The new worktree, which is not yet recorded on the task. */
    worktreePath: string;
    permissionOverride?: PermissionMode | null;
    agentOverride: string;
    spawnOverrides?: SpawnOverrides;
    /** What started this. Omitted: the board. */
    startPath?: LaunchStartPath;
    signal?: AbortSignal;
  }): Promise<EarlyAgentHandle | null> {
    const appConfig = this.getConfig();
    const { task, signal } = input;
    const taskLabel = task.id.slice(0, 8);
    const agentName = input.agentOverride;
    const adapter = agentRegistry.get(agentName);
    if (!adapter?.firstPromptMayBeTyped) return null;
    // A remote project's agent starts through the main path only: its files must reach the host before
    // it runs, and an agent started ahead of its worktree's setup script would have neither. A resolve
    // that fails (an agent no host can run, a host that did not answer) starts nothing early either:
    // the main path then reports it.
    let remoteProject: boolean;
    try {
      remoteProject = (await resolveRemoteLaunch({ projectPath: appConfig.projectPath, cwd: input.worktreePath, adapter })) !== null;
    } catch {
      remoteProject = true;
    }
    if (remoteProject) return null;
    if (this.sessionManager.getFreeAgentSlots() <= 0 || this.sessionManager.hasSessionForTask(task.id)) return null;
    if (this.sessionManager.columnBlocks({ taskId: task.id, projectId: appConfig.projectId })) return null;

    const intent = resolveSpawnIntent({
      taskId: task.id,
      sessionType: adapter.sessionType,
      isolatedSwimlaneId: input.spawnOverrides?.isolatedSwimlaneId ?? null,
      sessionRepo: this.sessionRepo,
      promptTemplate: undefined,
      templateVars: {},
      resumePrompt: undefined,
      forceFresh: input.spawnOverrides?.forceFresh,
    });
    if (intent.mode === 'resume') return null;

    const detection = await adapter.detect(appConfig.cliPathOverrides[agentName] ?? null);
    // As in `spawnAgentWithPull`: the wait for an update can outlast the start.
    signal?.throwIfAborted();
    if (!detection.found || !detection.path) return null;
    const cliTarget = await resolveCliTarget(detection.path, adapter.supportsWslCli === true);
    const permissionMode = resolveEffectivePermissionMode(
      task.permission_mode, input.permissionOverride, appConfig.permissionMode as PermissionMode,
    );
    const cwd = input.worktreePath;
    await adapter.ensureTrust(cwd, cliTarget);
    signal?.throwIfAborted();

    const earlyPtySessionId = randomUUID();
    const agentSessionId = adapter.supportsCallerSessionId ? randomUUID() : null;
    const launch = await this.resolveLaunch({
      task: { ...task, worktree_path: cwd },
      agentName,
      adapter,
      detectionPath: detection.path,
      cliTarget,
      permissionMode,
      cwd,
      canResume: false,
      ptySessionId: earlyPtySessionId,
      agentSessionId,
      prompt: undefined,
      nonInteractive: false,
      spawnOverrides: input.spawnOverrides,
    });
    // A launch that will not draw its input box in the alternate screen (Claude
    // on its classic renderer) could never be adopted. Asked before the command
    // is built, so nothing is held for a launch that does not happen.
    if (!launch.inputInAlternateScreen) {
      console.log(`[spawnAgent] task=${taskLabel} not started during its setup script: its launch draws no input box in the alternate screen`);
      return null;
    }
    const { command, extraEnv } = this.prepareLaunch(adapter, launch, earlyPtySessionId, cwd, signal);

    const launchedAt = Date.now();
    const session = await this.sessionManager.spawn({
      id: earlyPtySessionId,
      taskId: task.id,
      projectId: appConfig.projectId,
      command,
      cwd,
      startPath: input.startPath ?? 'board',
      // An early agent takes a caller id or none: it never asks the CLI to create one.
      sessionIdCreation: 'not_asked',
      // A fresh launch: an id it was given is minted for it, so once adopted, an
      // end before its CLI ran marks its record (`agent_never_ran_at`).
      mintedAgentSessionId: agentSessionId !== null,
      agentCliVersion: detection.version,
      agentCliPath: launch.commandOptions.agentPath,
      env: extraEnv ?? undefined,
      statusOutputPath: launch.statusOutputPath,
      eventsOutputPath: launch.eventsOutputPath,
      resuming: false,
      seedIdle: true,
      hiddenUntilAdopted: true,
      inputInAlternateScreen: launch.inputInAlternateScreen,
      agentParser: adapter,
      agentName: adapter.name,
      accountId: launch.commandOptions.account?.id ?? null,
      accountKind: launch.commandOptions.account?.kind ?? null,
      agentSessionId,
      isolatedSwimlaneId: input.spawnOverrides?.isolatedSwimlaneId ?? null,
      permissionMode,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      shell: launch.shell,
      cliTarget: toStoredCliTarget(cliTarget),
    });
    if (session.status !== 'running') return null;
    // It sits at its input box with no prompt until adopted. Without this the
    // status heartbeat (Claude's, while it boots) reads it as thinking, and the
    // opening prompt's quiet wait would sit out its timeout after the script.
    this.sessionManager.markIdleAuthoritative(session.id);
    console.log(
      `[spawnAgent] task=${taskLabel} started ${agentName} during its setup script:`
      + ` ptySessionId=${earlyPtySessionId.slice(0, 8)}, its prompt waits for the script`,
    );

    const sessionManager = this.sessionManager;
    return createEarlyAgentHandle({
      sessionId: earlyPtySessionId,
      taskId: task.id,
      agentName,
      agentSessionId,
      command,
      cwd,
      launchKey: launchKeyOf(agentName, launch.commandOptions),
      launchedAt,
      teardown: async () => {
        // pty-teardown-grace: kill, take the exit wait while the row exists,
        // remove, then wait, so the folder is free once this resolves.
        sessionManager.kill(earlyPtySessionId);
        const exited = sessionManager.awaitExit(earlyPtySessionId);
        sessionManager.remove(earlyPtySessionId);
        await exited;
        console.log(`[spawnAgent] task=${taskLabel} discarded the agent started during its setup script`);
      },
    });
  }

}
