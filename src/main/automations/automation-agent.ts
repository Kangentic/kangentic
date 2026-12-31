import { answerSetupGap, automationAgentChoice, resolveAnswerAgent } from '../../shared/retrieval/answer-agent';
import { effortLevelsForModel } from '../../shared/agent/effort-levels';
import { agentCliNotFoundMessage } from '../agent/shared/agent-cli-not-found';
import { ensureAnswerHomeDirectory, withAnswerRunDirectory } from '../agent/shared/answer-run-directory';
import { startRecordedCall, type BackgroundCallSink } from '../background-calls/record-background-call';
import type { AgentAdapter } from '../agent/agent-adapter';
import type { AppConfig, BackgroundCallJob } from '../../shared/types';
import { getAccountService, type BackgroundRunAccount } from '../accounts/account-service';
import { isAbortError } from '../shared/abort-utils';

/**
 * Which agent the Automation agent setting (`AppConfig.automation`) resolves to,
 * with the CLI path, model and effort a headless run on it takes.
 *
 * Three jobs run on it: answering a column's Conditions (and a workflow step's
 * check), naming a task or a Command Terminal, and drafting a commit message or
 * a pull request description. All resolve here, so the detection cache and the
 * effort rule exist once. There is no fallback to any
 * other agent: nothing spends on an agent nobody chose.
 *
 * Detection and effort levels are cached for a few minutes rather than probed
 * on every call, because checks run at turn ends, which a busy board produces
 * many of.
 */

/** The dependencies a resolution needs, so callers test without Electron. */
export interface AutomationAgentDeps {
  loadConfig: () => AppConfig;
  listAgents: () => Promise<ReadonlyArray<{ name: string; adapter: AgentAdapter }>>;
  /**
   * The account a run of `agent` goes on: the top account with room, as a session's spawn picks it
   * (task #1278). Absent, or null: the agent's own login, as before accounts.
   */
  resolveAccount?: (agent: string, cliPath: string) => Promise<AutomationRunAccount | null>;
}

/** The account a background run goes on, and the variables that select it. */
export type AutomationRunAccount = BackgroundRunAccount;

/** What the agent is resolved for: a Condition check and a draft run
 *  `answerFromContext`, naming runs `summarize`. */
export type AutomationAgentJob = 'check' | 'naming' | 'drafting';

/**
 * Why a job cannot run: `'unavailable'` is a setup gap a person fixes in
 * Settings (no agent, no model, an agent that cannot do the job, a CLI not
 * found), `'failed'` a setup step that threw and may work on a later try.
 */
export type AutomationAgentGapCause = 'unavailable' | 'failed';

export type ResolvedAutomationAgent =
  | {
      ok: true;
      adapter: AgentAdapter;
      agentName: string;
      cliPath: string;
      model: string | null;
      effort: string | null;
      /** The account the run goes on, or null for the agent's own login (task #1278). */
      account: AutomationRunAccount | null;
    }
  | AutomationAgentGap;

/** Why a job cannot run, as the sentence to show and the kind of gap it is. */
export interface AutomationAgentGap {
  ok: false;
  reason: string;
  cause: AutomationAgentGapCause;
}

const DETECTION_TTL_MS = 5 * 60_000;
/** A discovery that threw (a probe timeout) is retried this soon, so one
 *  failure does not drop effort from every call for the full TTL. */
const FAILED_DISCOVERY_TTL_MS = 30_000;

interface CachedCli {
  path: string;
  effortLevels: string[];
  /** Levels per model, for a CLI that reports them that way (`effortLevelsForModel`). */
  effortLevelsByModel?: Record<string, string[]>;
  at: number;
  ttlMs: number;
}

// Keyed by agent name plus its CLI path override, so changing the override
// finds the new CLI at once.
const cliCache = new Map<string, CachedCli>();

/** The sentence each way a job cannot run says, per job. */
const REASONS: Record<AutomationAgentJob, {
  agent: string;
  model: string;
  unsupported: (agentName: string) => string;
  notFound: (displayName: string) => string;
  setupFailed: (detail: string) => string;
}> = {
  check: {
    agent: 'Set up an Automation agent in Settings > Workflows to check this condition.',
    model: 'Choose a model for the Automation agent in Settings > Workflows to check this condition.',
    unsupported: (agentName) => `The Automation agent "${agentName}" cannot answer checks.`,
    notFound: (displayName) => `${displayName} CLI not found, so the condition could not be checked.`,
    setupFailed: (detail) => `The Automation agent could not be set up, so the condition was not checked: ${detail}`,
  },
  naming: {
    agent: 'Set up an Automation agent in Settings > Workflows to name tasks.',
    model: 'Choose a model for the Automation agent in Settings > Workflows to name tasks.',
    unsupported: (agentName) => `The Automation agent "${agentName}" cannot name tasks.`,
    notFound: (displayName) => agentCliNotFoundMessage(displayName),
    setupFailed: (detail) => `The Automation agent could not be set up, so the task was not named: ${detail}`,
  },
  drafting: {
    agent: 'Set up an Automation agent in Settings > Workflows to draft commit and pull request text.',
    model: 'Choose a model for the Automation agent in Settings > Workflows to draft commit and pull request text.',
    unsupported: (agentName) => `The Automation agent "${agentName}" cannot draft commit and pull request text.`,
    notFound: (displayName) => agentCliNotFoundMessage(displayName),
    setupFailed: (detail) => `The Automation agent could not be set up, so nothing was drafted: ${detail}`,
  },
};

/**
 * Which agent runs `job`, and with what. A setup step that throws (a CLI probe
 * that fails to spawn) is a job that could not run, never a throw.
 */
export async function resolveAutomationAgent(deps: AutomationAgentDeps, job: AutomationAgentJob): Promise<ResolvedAutomationAgent> {
  try {
    return await resolveAutomationAgentOrThrow(deps, job);
  } catch (error) {
    // report-ok: returned to the caller as a 'failed' gap, which carries the error's text.
    return setupFailedGap(job, error);
  }
}

/**
 * What keeps `job` from running, or null when an agent is ready. It is the first
 * half of `resolveAutomationAgent`, so the two never disagree. It skips effort
 * discovery, which starts the CLI (7 s measured for Claude on Windows), so a
 * caller that runs nothing does not wait for it.
 */
export async function automationAgentGap(deps: AutomationAgentDeps, job: AutomationAgentJob): Promise<AutomationAgentGap | null> {
  try {
    const located = await locateAutomationAgent(deps, job);
    return located.ok ? null : located;
  } catch (error) {
    // report-ok: nothing runs on this answer. The job's own run repeats the setup, and a workflow
    // step whose setup fails there records it as a failed check.
    return setupFailedGap(job, error);
  }
}

function setupFailedGap(job: AutomationAgentJob, error: unknown): AutomationAgentGap {
  const detail = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: REASONS[job].setupFailed(detail), cause: 'failed' };
}

/** The chosen agent, able to do the job, with its CLI found. */
interface LocatedAutomationAgent {
  ok: true;
  adapter: AgentAdapter;
  agentName: string;
  choice: ReturnType<typeof automationAgentChoice>;
  cacheKey: string;
  cliPath: string;
  /** What is cached for this CLI, or null when nothing is or it went stale. */
  cached: CachedCli | null;
}

/** The checks that decide whether `job` can run at all. */
async function locateAutomationAgent(deps: AutomationAgentDeps, job: AutomationAgentJob): Promise<LocatedAutomationAgent | AutomationAgentGap> {
  const reasons = REASONS[job];
  const config = deps.loadConfig();
  const choice = automationAgentChoice(config.automation);
  const registered = await deps.listAgents();
  const candidates = registered.map(({ name, adapter }) => ({
    name,
    displayName: adapter.displayName,
    supportsAnswerFromContext: typeof adapter.answerFromContext === 'function',
    answerCapabilities: adapter.answerCapabilities,
  }));
  const gap = answerSetupGap({ agents: candidates, configured: choice.agent, configuredModel: choice.model });
  if (gap) return { ok: false, reason: gap === 'agent' ? reasons.agent : reasons.model, cause: 'unavailable' };
  const agentName = resolveAnswerAgent({ agents: candidates, configured: choice.agent })?.name ?? '';
  const adapter = registered.find((entry) => entry.name === agentName)?.adapter;
  const canRun = job === 'naming' ? typeof adapter?.summarize === 'function' : typeof adapter?.answerFromContext === 'function';
  if (!adapter || !canRun) return { ok: false, reason: reasons.unsupported(agentName), cause: 'unavailable' };

  const override = config.agent.cliPaths[agentName] ?? null;
  const cacheKey = `${agentName}\n${override ?? ''}`;
  const known = cliCache.get(cacheKey);
  if (known && Date.now() - known.at <= known.ttlMs) {
    return { ok: true, adapter, agentName, choice, cacheKey, cliPath: known.path, cached: known };
  }
  const info = await adapter.detect(override);
  if (!info.found || !info.path) return { ok: false, reason: reasons.notFound(adapter.displayName), cause: 'unavailable' };
  return { ok: true, adapter, agentName, choice, cacheKey, cliPath: info.path, cached: null };
}

async function resolveAutomationAgentOrThrow(deps: AutomationAgentDeps, job: AutomationAgentJob): Promise<ResolvedAutomationAgent> {
  const located = await locateAutomationAgent(deps, job);
  if (!located.ok) return located;
  const { adapter, agentName, choice, cacheKey, cliPath } = located;
  let cached = located.cached;
  if (!cached) {
    let effortLevels: string[] = [];
    let effortLevelsByModel: Record<string, string[]> | undefined;
    let discoveryFailed = false;
    if (adapter.answerCapabilities?.effort && adapter.discoverCapabilities) {
      const discovered = await adapter.discoverCapabilities(cliPath).catch(() => {
        discoveryFailed = true;
        return undefined;
      });
      effortLevels = discovered?.effortLevels ?? [];
      effortLevelsByModel = discovered?.effortLevelsByModel;
    }
    cached = { path: cliPath, effortLevels, effortLevelsByModel, at: Date.now(), ttlMs: discoveryFailed ? FAILED_DISCOVERY_TTL_MS : DETECTION_TTL_MS };
    cliCache.set(cacheKey, cached);
  }

  // Effort only when the CLI reports it right now, for the chosen model: the
  // chosen level, else the adapter's recommended one. A stale level fails every
  // run on the CLIs that exit on an unknown one (Grok, Copilot, Antigravity).
  let effort: string | null = null;
  const capabilities = adapter.answerCapabilities;
  if (capabilities?.effort) {
    const levels = effortLevelsForModel(cached, choice.model);
    if (choice.effort && levels.includes(choice.effort)) effort = choice.effort;
    else if (capabilities.defaultEffort && levels.includes(capabilities.defaultEffort)) effort = capabilities.defaultEffort;
  }
  return { ok: true, adapter, agentName, cliPath: cached.path, model: choice.model, effort, account: await runAccountFor(deps, adapter, agentName, cached.path) };
}

/**
 * The account a background run of an agent with folder accounts goes on: the top account with
 * room (task #1278). Before this every run started on the agent's own login, so a refused or full
 * account #1 failed every name, check and draft while sessions ran fine elsewhere. Key-file agents
 * keep their own login: a key file's variables are keys. A lookup that throws is the own login.
 */
async function runAccountFor(deps: AutomationAgentDeps, adapter: AgentAdapter, agentName: string, cliPath: string): Promise<AutomationRunAccount | null> {
  if (adapter.accounts?.kind !== 'folder' || !deps.resolveAccount) return null;
  try {
    return await deps.resolveAccount(agentName, cliPath);
  } catch (error) {
    // report-ok: the app's resolver (`resolveBackgroundRunAccount`) reports a lookup it could not
    // make (`spawn-account-unresolved`) and never throws; the run goes on the agent's own login.
    console.warn('[AUTOMATION] Could not pick an account for a background run:', error instanceof Error ? error.name : String(error));
    return null;
  }
}

/**
 * A background run on `account` failed. The provider may have refused the account itself, which a
 * run's own error text cannot be trusted to say, so the account service runs one check turn on it
 * (rate-limited there): a refusal costs nothing and marks the account, so the next run goes to the
 * next account with room (task #1278). A run that was stopped (an abort) says nothing about its
 * account, so it asks for nothing: an answered check is a short paid turn.
 */
export function noteBackgroundRunFailed(account: AutomationRunAccount | null, error: unknown): void {
  // A DOMException abort, or Node's own `AbortError` (`fs`, `fetch`, a child process's signal).
  const stopped = isAbortError(error) || (error instanceof Error && error.name === 'AbortError');
  if (!account || stopped) return;
  void getAccountService()?.checkPlanWhenInDoubt(account.id, 'failed-run');
}

/** Where a naming call is recorded: the project whose ledger takes it, and for what. */
export interface NamingCall {
  projectId: string | null;
  job: Extract<BackgroundCallJob, 'task_title' | 'terminal_name'>;
  taskId: string | null;
}

/**
 * A title from the agent resolved for naming: `summarize` on its model and
 * effort, run in the shared answer home (a title needs nothing from the
 * repository, and a project root loads its agent instructions into every
 * call), and recorded in `call.projectId`'s ledger when the CLI settles. The
 * caller resolves the agent and takes its rate-limit slot first, so a refusal
 * spends nothing.
 */
export async function runNamingCall(
  agent: Extract<ResolvedAutomationAgent, { ok: true }>,
  prompt: string,
  sink: BackgroundCallSink | undefined,
  call: NamingCall,
): Promise<string> {
  const summarize = agent.adapter.summarize?.bind(agent.adapter);
  if (!summarize) throw new Error(REASONS.naming.unsupported(agent.agentName));
  const answerHome = await ensureAnswerHomeDirectory();
  return startRecordedCall(sink, {
    projectId: call.projectId,
    job: call.job,
    taskId: call.taskId,
    swimlaneId: null,
    agent: agent.agentName,
    requestedModel: agent.model,
    effort: agent.effort,
  }, (onUsage) => withAnswerRunDirectory((runDirectory) => summarize(
    prompt,
    agent.cliPath,
    answerHome,
    { model: agent.model, effort: agent.effort, runDirectory, onUsage, accountEnv: agent.account?.env },
  ))).done.catch((error: unknown) => {
    noteBackgroundRunFailed(agent.account, error);
    throw error;
  });
}

/** For tests: forget cached CLI detections. */
export function resetAutomationAgentCacheForTests(): void {
  cliCache.clear();
}
