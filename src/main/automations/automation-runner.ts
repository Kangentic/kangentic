import { randomUUID } from 'node:crypto';
import { canColumnRun, EXIT_GROUP_BUDGET_MS } from '../../shared/automation-manifest';
import { englishText } from '../../shared/i18n/english';
import { matchFinalLine, matchUserMessage, type FinalLineMatch, type UserMessageRead } from '../../shared/final-line-match';
import type { AutomationRunStatus, AutomationType, ColumnAutomation, Swimlane } from '../../shared/types';
import type { AutomationRunRepository, RunConditionAnswer } from '../db/repositories/automation-run-repository';
import { automationRegistry, type AutomationRegistry } from './automation-registry';
import { createChokepointReporter } from '../analytics/handled-report';
import { applyParkedRevision } from './sent-message-runs';
import { userFacingDetailOf } from '../pty/paste-engine';
import type { ConditionCheckLimits } from './condition-check/condition-check';
import { interpolateAutomationConfig, interpolateTextMatch } from './interpolate-config';
import { hasCondition, hasFinalLine, hasFrequencyLimit, rowMatchesTaskFilter, textMatchSourceOf } from './row-guards';
import type { AutomationContext, PendingPrompt } from './shared/automation-adapter';
import {
  AutomationTimeoutError,
  isRetryableAutomationError,
} from './shared/automation-errors';

/**
 * Run one column's automations for one trigger.
 *
 * This is where every reliability promise actually lives, and each one exists
 * because its absence was a live defect in the action system this replaces:
 *
 * - **Every row is isolated.** One throw used to abort the rest of the list
 *   (`transition-engine.ts`'s loop had no inner try), and the throw was then
 *   swallowed while the move still reported success. Now a failure is recorded
 *   and the next row runs. The rows are independent side effects; aborting
 *   means a webhook blip silently skips the agent message.
 * - **Every row is bounded.** Nothing timed out: `withTaskLock` is a PQueue
 *   with no timeout and the move's Phase 3 holds it across the whole list, so
 *   one hung webhook wedged every later operation on that task until a restart.
 * - **Every row is recorded.** There was no run table at all, so "did my
 *   automation run" had no answer.
 *
 * The runner never throws for an automation's sake. It rethrows exactly one
 * thing: an abort of the move itself, which is the caller's business.
 */

export interface AutomationRunOutcome {
  /** The `automation_runs` row this execution wrote. */
  runId: string;
  automationId: string;
  name: string;
  /** The row's automation type, so a reader can ask the manifest about it (`automationNeedsAgent`). */
  type: AutomationType;
  columnName: string;
  status: AutomationRunStatus;
  detail: string | null;
}

export interface AutomationRunSummary {
  outcomes: AutomationRunOutcome[];
  failures: AutomationRunOutcome[];
  /** True when this run started the agent, so the caller can skip its fallback spawn. */
  startedAgent: boolean;
  /** True when a row that ends its group (Move to column) ran and stopped the list. */
  endedGroup?: boolean;
  /**
   * The row whose move was held (`RunAutomationsOptions.holdMoves`): its guards
   * passed, and the move waits. Held moves end the group as a move would.
   */
  heldMoveRowId?: string;
}

/**
 * The run log's detail for a row the move typed itself (`alreadyDelivered`).
 * Shared with the engine's held group, which records such a row the same way.
 */
export const SENT_WITH_THE_MOVE = 'Sent with the move.';

/** What starting the agent reports back to the run. */
export interface AgentStartReport {
  /**
   * Set when the agent started but this run must not message it: a resume
   * whose conversation the agent deleted started a new one from a recap of the
   * task, which asks the agent to summarize where the work stands and wait. A
   * column's command would act on a task nobody has looked at since. Every
   * row that messages the agent, the one whose message took the spawn's prompt
   * slot included, records this as its skip reason.
   */
  withholdMessages?: string;
}

export interface RunAutomationsOptions {
  automations: ColumnAutomation[];
  column: Swimlane;
  /** Everything an adapter needs except the per-run `runId` and `signal`. */
  context: Omit<AutomationContext, 'runId' | 'signal'>;
  runs: AutomationRunRepository;
  /** The move's signal. Aborting it stops the list and rethrows. */
  signal: AbortSignal;
  /**
   * Start the agent, for the first row that needs one. Present only on enter:
   * an exit row cannot start an agent for a column the task is leaving.
   *
   * `pendingPrompt` is the message the row that triggered the start would
   * rather have in the agent's own starting prompt, with its delivery mode (see
   * `AutomationAdapter.pendingPrompt`). The caller decides whether the slot is
   * free and reports back, so the row is not then delivered a second time by
   * keystroke.
   */
  startAgent?: (pendingPrompt?: PendingPrompt) => Promise<AgentStartReport | void>;
  /** Overrides the per-adapter budgets. Exit groups pass the short-lock cap. */
  groupBudgetMs?: number;
  /**
   * Rows this caller has already delivered itself, by automation id, each with
   * the run id the caller minted for it. Not sent again: recorded "Sent with
   * the move." under that id, which the caller's delivery outcome revises when
   * the message never arrives (`reviseSentRun`).
   *
   * One caller needs it: the warm live-injection path bundles the column's
   * first message into the same keystroke burst as a `/model` or `/effort`
   * change, because a live session should receive one burst rather than two.
   * It then runs the rest of the group through here, and this is what stops the
   * message going out a second time.
   */
  alreadyDelivered?: ReadonlyMap<string, string>;
  /**
   * A recovery move (out of Done) delivers nothing to the agent: restoring a
   * Done task is usually to inspect it, not to re-run the column's work, so
   * `spawnAgent`'s `suppressAutoCommand` makes `deliverToAgent` a no-op.
   *
   * The skip has to be decided HERE rather than left to that no-op, because a
   * silent `deliverToAgent` lets `send_message` return normally and the row
   * records `succeeded` / "Delivered" for a message nobody received. A run log
   * that says a thing ran when it did not is worse than no log, which is the
   * whole reason the table exists. Every other type still runs: the
   * suppression is about the agent's attention, not about the move.
   *
   * Passed by `spawnAgent` only, never by the warm path's
   * `armEnterAutomations`. That is correct rather than an omission: the Done
   * branch clears `task.session_id` on the way in, so a task coming back OUT
   * of Done has no live session and always lands on Priority 4.
   */
  suppressAgentMessages?: boolean;
  /**
   * The task's agent is paused, and this move does not start it: only the
   * user's Resume does. The owner's move of an idle-paused task is the one
   * exception, and starts it through `spawnAgent` without this flag. Rows that
   * need the agent are skipped with that reason, and every other row runs as
   * on any entry. Resume in this column then runs the skipped rows
   * (`TransitionEngine.executeTransition`'s `onlyRowsNeedingAgent`). Passed by
   * the move path for a task whose agent is held paused, and by `spawnAgent`
   * when its locked re-check declines an owner's lift.
   */
  agentPaused?: boolean;
  /**
   * Exit only: the move ends the task's agent once this group is done (To Do
   * kills it, Done and a column that starts no agent suspend it), so a message
   * typed now could never be acted on. Its rows that need the agent are
   * skipped with this reason, which the run log stores (English: agents read
   * it), and every other row runs. Skipped, not failed: the move does not wait
   * on a delivery that cannot matter, and no failure toast follows.
   */
  agentEndingReason?: string;
  /**
   * The adapters to dispatch through. Defaults to the real singleton; a test
   * passes its own so it can drive the runner's guarantees (isolation, budget,
   * retry, the agent start) without a PTY or a network.
   */
  registry?: AutomationRegistry;
  /**
   * Condition answers the caller already has, keyed by automation id. The
   * turn-end group checks before it runs anything (it has to re-verify the
   * session afterwards), so it passes its answers in. A row with a Condition
   * and no answer here is checked by `checkConditions`, or skipped.
   */
  conditionAnswers?: ReadonlyMap<string, RunConditionAnswer>;
  /**
   * Answer the group's pending Conditions with one call, for a caller that has
   * not checked them itself (enter and exit). Absent, a row with a Condition is
   * skipped with `conditionUnavailableReason`.
   */
  checkConditions?: (rows: ColumnAutomation[], limits: ConditionCheckLimits) => Promise<ConditionCheckResult>;
  /**
   * A Condition that is not one of this group's rows and rides the group's one
   * call: the column's first message Evaluation on enter (#1303). When set, the
   * runner makes its call even if no row of its own needs one, and hands this
   * row's answer back before the first row runs (null when the call failed, ran
   * late, or could not be made). The runner never reaches its call when no row
   * of the group is for this task; the caller then asks on its own.
   */
  joinCondition?: JoinedCondition;
  /** Why a Condition could not be checked, when neither of the above is given. */
  conditionUnavailableReason?: string;
  /** The call that ran without answering (a timeout), so the skips it caused
   *  link to it: it was still paid for. */
  conditionUnavailableCallId?: string | null;
  /**
   * Turn end only: the agent's final message, which a row's Text match is
   * checked against in code. Null when the read failed (the match then reads
   * as not met, with that reason). Undefined on enter and exit, which have no
   * final message; a Text match is never stored there, so none is checked.
   */
  agentReply?: string | null;
  /**
   * Turn end only: the user's messages in the turn (#1078), read for the
   * rows whose Text match is on it (`hasUserTextMatch`). Absent or unreadable,
   * such a row does not run: it fails closed.
   */
  userMessage?: UserMessageRead;
  /**
   * Turn end only: whether the agent that ended the turn can report the
   * messages a person sends it (`canReadTurnUserMessages`). False makes
   * `canColumnRun` refuse a row on the user's message with its own reason, as
   * the board does. Undefined leaves that to the read, which fails closed.
   */
  reportsUserMessages?: boolean;
  /**
   * Turn end of a running workflow's task only: why a row that moves the task
   * (its manifest's `endsGroup`) does not move it now, when its guards passed.
   * Set while background work the agent left is still open: a move suspends
   * the agent and kills nothing, so a hung command would run on with no agent
   * until the task's Done reap. The row is recorded as skipped with this
   * reason, the group ends there as a move would end it, and the caller holds
   * the move (`heldMoveRowId`) until the agent's next turn end with nothing
   * open (owner's decision, 2026-11-02).
   */
  holdMoves?: string;
  /**
   * Rows whose move was held at an earlier turn end of this visit, run now:
   * their Text match and Condition already passed then, so neither is checked
   * again. The reply they are run on is the agent's answer to the nudge, which
   * need not repeat its exit line.
   */
  releaseHeldMoves?: ReadonlySet<string>;
}

/**
 * The longest an enter or exit group waits for its Condition check when it has
 * no tighter budget of its own. The group runs inside the move's task lock; a
 * check that runs past this reads as not checked, and its rows skip.
 */
export const CONDITION_CHECK_WAIT_MS = 60_000;

/** What a Condition check hands the runner: answers by automation id, or why
 *  there are none and the call that ran without answering, if one did. */
export type ConditionCheckResult =
  | { ok: true; answers: ReadonlyMap<string, RunConditionAnswer> }
  | { ok: false; reason: string; callId?: string | null };

/** A Condition that rides a group's call without being one of its rows (`RunAutomationsOptions.joinCondition`). */
export interface JoinedCondition {
  /** The Condition, shaped as a row so the check reads it as one. Its id is never a row's. */
  row: ColumnAutomation;
  /** Its answer, or null when there is none. Called once, before the first row runs. */
  onAnswer: (answer: RunConditionAnswer | null) => void;
}

/** A row whose Frequency limit is spent on this task, with the reason, or null. */
export function frequencyLimitReason(automation: ColumnAutomation, runs: AutomationRunRepository, taskId: string): string | null {
  if (!hasFrequencyLimit(automation)) return null;
  const limit = automation.max_runs;
  if (runs.countRuns(automation.id, taskId) < limit) return null;
  return limit === 1
    ? 'Already ran once on this task, its limit.'
    : `Already ran ${limit} times on this task, its limit.`;
}

/** The run-log reason for a Condition that answered no. */
export function conditionNotMetReason(answer: RunConditionAnswer): string {
  return answer.reason ? `Condition not met: ${answer.reason}` : 'Condition not met.';
}

/** The run-log reason for a Text match that did not match. */
export function textMatchNotMetReason(match: FinalLineMatch): string {
  return `Text match not met: ${match.reason}`;
}

/** Why a Text match row was skipped when the caller had no final message to give it. */
export const TEXT_MATCH_NO_TURN_REASON = 'A text match is checked only at an agent turn end.';

/** Why a row that needs the agent did not run on a move of a task whose agent is paused (`agentPaused`). */
export const AGENT_PAUSED_REASON = 'The agent is paused. This row runs if the agent is resumed in this column.';

/**
 * One report per defect a row failed with. A start-agent failure is not reported
 * here: `spawnAgent` already reports it (the `startAgent` catch above).
 */
export const automationRunReporter = createChokepointReporter('automation_runner');

export async function runAutomations(options: RunAutomationsOptions): Promise<AutomationRunSummary> {
  const { column, context, runs, signal } = options;
  // A row whose Condition Task lines (Priority, Labels) this task does not
  // match is not for this task at all: it records no run and is never asked
  // about, so it costs nothing and leaves nothing behind (#872).
  const automations = options.automations.filter((automation) => rowMatchesTaskFilter(automation, context.task));
  const registry = options.registry ?? automationRegistry;
  const summary: AutomationRunSummary = { outcomes: [], failures: [], startedAgent: false };
  if (automations.length === 0) return summary;
  const needsAgent = (automation: ColumnAutomation): boolean =>
    registry.get(automation.type)?.manifest.needs.includes('agent') === true;
  // What `canColumnRun` reads, the same facts the board gives it.
  const columnFacts = { autoSpawn: column.auto_spawn, role: column.role, reportsUserMessages: options.reportsUserMessages };
  const rowFactsOf = (automation: ColumnAutomation) => ({ textMatchSource: textMatchSourceOf(automation) });

  const groupBudgetMs = options.groupBudgetMs
    ?? (context.trigger === 'exit' ? EXIT_GROUP_BUDGET_MS : null);
  const groupStartedAt = Date.now();

  /**
   * Whether THIS run has already dealt with the agent.
   *
   * Tracked here rather than re-read from `context.task.session_id`, which is a
   * snapshot taken before the first row: after `startAgent()` spawns, the task
   * ROW has a session but this object still says null, so a second
   * agent-needing row in the same list would spawn a second agent. A failed
   * start is remembered too, so the rows behind it skip with the same reason
   * instead of each retrying a CLI that is not there.
   */
  let agentState: 'untouched' | 'started' | 'failed' = 'untouched';
  let agentFailure = '';
  /** Why this run sends the agent nothing, once its start said so (`AgentStartReport`). */
  let agentMessagesWithheld: string | null = null;

  // The group's Conditions, answered once for every row that could run. A row
  // the column cannot run, or whose Frequency is spent, is never asked about:
  // a check costs a model call.
  const conditionAnswers = new Map<string, RunConditionAnswer>(options.conditionAnswers ?? []);
  let conditionUnavailable = options.conditionUnavailableReason ?? 'The condition was not checked.';
  let conditionUnavailableCallId = options.conditionUnavailableCallId ?? null;
  const unanswered = automations.filter((automation) => hasCondition(automation)
    && !conditionAnswers.has(automation.id)
    && registry.get(automation.type) !== undefined
    // A row a paused agent cannot take is skipped before its Condition is asked.
    && !(options.agentPaused && needsAgent(automation))
    && !(options.agentEndingReason && needsAgent(automation))
    && canColumnRun(automation.type, columnFacts, automation.trigger, rowFactsOf(automation)).ok
    && frequencyLimitReason(automation, runs, context.task.id) === null);
  // The column's first message Evaluation rides the same call, so the group
  // still makes one at most (#1303). Not on a group whose agent is paused or
  // ending: no agent starts there, so the question would be a paid call for
  // nothing. Its gate asks on its own if a start ever reads it.
  const joined = options.agentPaused || options.agentEndingReason ? undefined : options.joinCondition;
  const asked = joined ? [...unanswered, joined.row] : unanswered;
  let joinedAnswer: RunConditionAnswer | null = null;
  if (asked.length > 0 && options.checkConditions) {
    // The check is bounded: enter and exit groups run inside the move's task
    // lock, so the group's own budget, else `CONDITION_CHECK_WAIT_MS`, caps it.
    const elapsedMs = Date.now() - groupStartedAt;
    const timeoutMs = groupBudgetMs !== null
      ? Math.max(0, Math.min(groupBudgetMs - elapsedMs, CONDITION_CHECK_WAIT_MS))
      : CONDITION_CHECK_WAIT_MS;
    const checked = await options.checkConditions(asked, { signal, timeoutMs });
    if (checked.ok) {
      for (const [automationId, answer] of checked.answers) {
        if (joined && automationId === joined.row.id) joinedAnswer = answer;
        else conditionAnswers.set(automationId, answer);
      }
    } else {
      conditionUnavailable = checked.reason;
      conditionUnavailableCallId = checked.callId ?? null;
    }
  }
  joined?.onAnswer(joinedAnswer);

  for (const automation of automations) {
    signal.throwIfAborted();

    // A row the caller delivered itself is recorded under the id the caller
    // minted, so its delivery's outcome can revise it (`reviseSentRun`).
    const runId = options.alreadyDelivered?.get(automation.id) ?? randomUUID();
    const started: Parameters<AutomationRunRepository['start']>[0] = { id: runId, automation, taskId: context.task.id };
    const record = (status: AutomationRunStatus, detail: string | null): void => {
      const outcome: AutomationRunOutcome = {
        runId,
        automationId: automation.id,
        name: automation.name,
        type: automation.type,
        columnName: column.name,
        status,
        detail,
      };
      summary.outcomes.push(outcome);
      if (status === 'failed') summary.failures.push(outcome);
    };

    // Delivered by the caller already: a column's first message rides the move's
    // own keystroke burst, so sending it here would send it twice. It is still
    // RECORDED, because "it ran" is precisely what the run log exists to say,
    // and this is the one automation most boards actually have.
    //
    // "Sent", not "Delivered", for the same reason every other enter message
    // says so: the burst was handed to the scheduler, and the confirmed outcome
    // arrives separately on the task's own auto-command channel. Not "with the
    // move's keystrokes" either: a message with line breaks rides the move as a
    // paste, and this runner cannot tell which the move used.
    if (options.alreadyDelivered?.has(automation.id)) {
      runs.recordDeliveredByCaller(started, SENT_WITH_THE_MOVE);
      record('succeeded', SENT_WITH_THE_MOVE);
      applyParkedRevision(runs, runId);
      continue;
    }

    const adapter = registry.get(automation.type);
    if (!adapter) {
      // A type this build does not know. Recorded rather than thrown, matching
      // what the file reader does with a retired type: warn and skip.
      runs.recordSkipped(started, `Kangentic does not know the automation type "${automation.type}".`);
      record('skipped', `Unknown automation type "${automation.type}".`);
      continue;
    }

    const runnable = canColumnRun(automation.type, columnFacts, automation.trigger, rowFactsOf(automation));
    if (!runnable.ok) {
      // Stored for kangentic_get_automation_runs, which an agent reads: English.
      const reason = englishText(runnable.reason);
      runs.recordSkipped(started, reason);
      record('skipped', reason);
      continue;
    }

    if (options.suppressAgentMessages && adapter.manifest.needs.includes('agent')) {
      const reason = 'Restoring a task from Done does not message the agent. The next move does.';
      runs.recordSkipped(started, reason);
      record('skipped', reason);
      continue;
    }

    if (options.agentPaused && needsAgent(automation)) {
      runs.recordSkipped(started, AGENT_PAUSED_REASON);
      record('skipped', AGENT_PAUSED_REASON);
      continue;
    }

    if (options.agentEndingReason && needsAgent(automation)) {
      runs.recordSkipped(started, options.agentEndingReason);
      record('skipped', options.agentEndingReason);
      continue;
    }

    // Frequency: a row that has run its limit on this task is skipped. A skip
    // is not a run, so it never counts toward the limit itself.
    const spent = frequencyLimitReason(automation, runs, context.task.id);
    if (spent) {
      runs.recordSkipped(started, spent);
      record('skipped', spent);
      continue;
    }

    // A held move released: its guards passed when it was held.
    const released = options.releaseHeldMoves?.has(automation.id) === true;

    // Text match: the Condition kind checked here, in code, against the agent's
    // last line. Free, so it comes before anything that costs: a miss never
    // reaches an Automation agent. Like a Condition's no, a miss is not a run,
    // and what was read rides the run row either way.
    if (hasFinalLine(automation) && !released) {
      if (options.agentReply === undefined) {
        runs.recordSkipped(started, TEXT_MATCH_NO_TURN_REASON);
        record('skipped', TEXT_MATCH_NO_TURN_REASON);
        continue;
      }
      // A Text match on the user's message reads their messages in the
      // turn instead (#1078). A caller that did not read it gives nothing,
      // which fails closed: the row does not run.
      // Its template variables are filled in first, each value matched
      // literally (`interpolateTextMatch`), so "Applied {{issueKey}}" reads
      // this task's key.
      const patterns = interpolateTextMatch(automation.final_line, context.templateVars);
      const match = textMatchSourceOf(automation) === 'user'
        ? matchUserMessage(patterns, options.userMessage ?? { readable: false })
        : matchFinalLine(patterns, options.agentReply);
      started.finalLine = match;
      if (!match.met) {
        const reason = textMatchNotMetReason(match);
        runs.recordSkipped(started, reason);
        record('skipped', reason);
        continue;
      }
    }

    // Condition: a no is not a run. The answer, yes or no, rides the run row so
    // the log says why a row ran or did not.
    if (hasCondition(automation) && !released) {
      const answer = conditionAnswers.get(automation.id);
      if (!answer) {
        started.backgroundCallId = conditionUnavailableCallId;
        runs.recordSkipped(started, conditionUnavailable);
        record('skipped', conditionUnavailable);
        continue;
      }
      started.condition = answer;
      if (!answer.met) {
        const reason = conditionNotMetReason(answer);
        runs.recordSkipped(started, reason);
        record('skipped', reason);
        continue;
      }
    }

    // A move whose guards passed while background work the agent left is still
    // open: held, not run. The group ends here, as the move would have ended it.
    if (options.holdMoves && adapter.manifest.endsGroup) {
      runs.recordSkipped(started, options.holdMoves);
      record('skipped', options.holdMoves);
      summary.heldMoveRowId = automation.id;
      break;
    }

    // The agent starts before the first row that needs it, not at a fixed point
    // in the list, which is what lets a script run BEFORE the agent sees the
    // worktree it prepared.
    if (adapter.manifest.needs.includes('agent') && context.task.session_id === null && agentState !== 'started') {
      if (agentState === 'failed') {
        runs.recordSkipped(started, agentFailure);
        record('skipped', agentFailure);
        continue;
      }
      if (!options.startAgent) {
        // Worded for the FACT, not for one caller. Two groups reach here with
        // no `startAgent`: an exit group (the task is leaving, so there is
        // nothing to start it for) and a re-run (which is not a move at all).
        // Naming the exit case, as this used to, read as plainly wrong on a
        // re-run of an On enter row, which is exactly where a user meets it.
        const reason = 'The agent is not running, and only a move into this column can start one.';
        runs.recordSkipped(started, reason);
        record('skipped', reason);
        continue;
      }
      try {
        // Hand the spawn this row's preferred prompt, so a message that starts
        // the agent arrives as its opening prompt rather than as keystrokes
        // typed at a CLI that has not spoken yet.
        const config = interpolateAutomationConfig(automation.config, adapter.manifest.fields, context.templateVars);
        const startReport = await options.startAgent(adapter.pendingPrompt?.(config));
        agentState = 'started';
        summary.startedAgent = true;
        if (startReport && startReport.withholdMessages) agentMessagesWithheld = startReport.withholdMessages;
      } catch (error) {
        agentState = 'failed';
        agentFailure = `The agent could not be started: ${messageOf(error)}`;
        runs.recordSkipped(started, agentFailure);
        record('skipped', agentFailure);
        continue;
      }
    }

    // The start said not to message the agent: the row that started it (whose
    // message the spawn did not send) and every message row after it.
    if (agentMessagesWithheld && adapter.manifest.needs.includes('agent')) {
      runs.recordSkipped(started, agentMessagesWithheld);
      record('skipped', agentMessagesWithheld);
      continue;
    }

    const budgetMs = remainingBudget(adapter.manifest.timeoutMs, groupBudgetMs, groupStartedAt);
    if (budgetMs !== null && budgetMs <= 0) {
      const reason = 'Exit automations are capped so the board stays responsive.';
      runs.recordSkipped(started, reason);
      record('skipped', reason);
      continue;
    }

    runs.start(started);
    // Name the running row on the card. This closes the gap where a column with
    // "Start an agent here" OFF and a slow webhook showed the user nothing at
    // all: no spawn means no phase label, so the card sat on its old state for
    // the whole 30 seconds. `createProgressCallback` passes an unrecognized
    // phase through verbatim, which is what makes an automation's own name a
    // legal label without teaching PHASE_LABELS about automations.
    context.onProgress?.(`Running "${automation.name}"...`);
    const attemptLimit = adapter.manifest.retry?.attempts ?? 1;
    let attempt = 0;
    let lastError: unknown = null;

    while (attempt < attemptLimit) {
      attempt += 1;
      // Recomputed PER ATTEMPT, not reused from the pre-check above. Arming
      // every retry with the full budget meant a retrying row could outlast the
      // group cap it was measured against: three webhook attempts at 30s each,
      // plus backoff, against a 60s exit group. The cap is the point of the
      // exit group, so each attempt gets only what is left of it.
      const attemptBudgetMs = remainingBudget(adapter.manifest.timeoutMs, groupBudgetMs, groupStartedAt);
      if (attemptBudgetMs !== null && attemptBudgetMs <= 0) {
        lastError = new AutomationTimeoutError('Ran out of the group budget before the next attempt.');
        break;
      }
      const timeout = new AbortController();
      const timer = attemptBudgetMs === null ? null : setTimeout(() => timeout.abort(), attemptBudgetMs);
      const combined = AbortSignal.any([signal, timeout.signal]);

      try {
        const config = interpolateAutomationConfig(automation.config, adapter.manifest.fields, context.templateVars);
        const outcome = await adapter.execute(config, { ...context, runId, signal: combined, automationName: automation.name });
        runs.finish(runId, 'succeeded', outcome.detail, attempt);
        record('succeeded', outcome.detail);
        // A message handed off for delivery whose outcome came back first.
        applyParkedRevision(runs, runId);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        // The MOVE was aborted (superseded, or shutting down). That is not this
        // automation's failure and the caller has to see it.
        if (signal.aborted) {
          runs.finish(runId, 'interrupted', 'The move was superseded.', attempt);
          record('interrupted', 'The move was superseded.');
          throw error;
        }
        if (timeout.signal.aborted) {
          lastError = new AutomationTimeoutError(`Gave up after ${Math.round((attemptBudgetMs ?? 0) / 1000)}s.`);
          break;
        }
        if (attempt >= attemptLimit || !isRetryableAutomationError(error)) break;
        try {
          await delayBeforeRetry(error.retryAfterSeconds, attempt, signal);
        } catch (abortedDuringBackoff) {
          // `delayBeforeRetry` REJECTS when the move is superseded mid-backoff.
          // A throw from inside a catch block is not caught by its own try, so
          // this escaped the row loop and the function without ever closing the
          // run row that `runs.start` opened: the row sat at 'running' until the
          // next boot's sweep. Same close the abort branch above does.
          runs.finish(runId, 'interrupted', 'The move was superseded.', attempt);
          record('interrupted', 'The move was superseded.');
          throw abortedDuringBackoff;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (lastError !== null) {
      // The run log and the toast get a sentence a person can read; a paste's
      // own message names engine internals (Sentry DESKTOP-52). The main log
      // keeps that message.
      const detail = userFacingDetailOf(lastError) ?? messageOf(lastError);
      runs.finish(runId, 'failed', detail, attempt);
      record('failed', detail);
      // And the loop continues. This is the isolate-and-continue rule.
      console.error(`[automations] "${automation.name}" on ${column.name} failed: ${messageOf(lastError)}`);
      // An adapter's classified outcome (Automation*Error, the user's endpoint
      // or script) is skipped by the reporter; anything else is a defect. The
      // automation's and column's names are the user's, so only the type goes,
      // with which trigger ran the row and how many attempts it took.
      automationRunReporter.report(lastError, {
        tags: { automation_type: automation.type, automation_trigger: context.trigger },
        detailTags: { attempts: String(attempt) },
      });
      continue;
    }

    // A row that moved the task (Move to column) ends the group: the task has
    // left the column, so the rows below it no longer apply. Checked here,
    // before the next iteration's abort check, so the group's own move cannot
    // read as the move that superseded it.
    if (adapter.manifest.endsGroup) {
      summary.endedGroup = true;
      break;
    }
  }

  return summary;
}

/**
 * How long this row may take: its own budget, further capped by what is left of
 * the group's. Null means unbounded, which only the two adapters that cannot
 * hang ever get.
 */
function remainingBudget(adapterMs: number | null, groupMs: number | null, groupStartedAt: number): number | null {
  if (groupMs === null) return adapterMs;
  const left = groupMs - (Date.now() - groupStartedAt);
  if (adapterMs === null) return left;
  return Math.min(adapterMs, left);
}

/** Exponential backoff with the server's own answer preferred over ours. */
function delayBeforeRetry(retryAfterSeconds: number | null, attempt: number, signal: AbortSignal): Promise<void> {
  const backoffMs = retryAfterSeconds !== null
    ? Math.min(retryAfterSeconds * 1000, 30_000)
    : Math.min(500 * 2 ** (attempt - 1), 8_000);

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, backoffMs);
    function onAbort(): void {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : abortErrorFor(signal.reason));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * An abort whose reason is not an Error (a follow-up's controller aborts with a
 * string). Named `AbortError` so the caller's reporter skips it as the move it
 * is, rather than reporting a plain Error as a defect (Sentry DESKTOP-4X). A
 * plain Error, not a DOMException, for the reason the run-script adapter's
 * `supersededError` gives.
 */
function abortErrorFor(reason: unknown): Error {
  const error = new Error('Aborted', { cause: reason });
  error.name = 'AbortError';
  return error;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
