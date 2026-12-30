/**
 * The Design agent (src/main/artifacts/design-agent.ts): a hidden transient agent session
 * that receives notes from the Artifacts view. These tests run the real module against a
 * fake session manager and mocked launch helpers, and pin what a start hands to the spawn,
 * the reuse and single-flight rules, the Done refusal, every way an end settles, and when
 * the next start carries the last conversation on.
 *
 * The module keeps module-level maps, so each test resets the module registry and imports
 * a fresh copy.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, SpawnSessionInput } from '../../src/shared/types';
import { sessionOutputPaths } from '../../src/main/transition-engine/session-paths';

const mocks = vi.hoisted(() => ({
  agentGet: vi.fn(),
  resolveSpawnCli: vi.fn(),
  buildSessionEnv: vi.fn(),
  pullHostFilesFor: vi.fn(),
  pushHostFilesForSpawn: vi.fn(),
  resolveShimLaunch: vi.fn(),
  getProjectRepos: vi.fn(),
  resolveFreshAgentSessionId: vi.fn(),
  reportPreflightFailure: vi.fn(),
  releaseCommandHold: vi.fn(),
  resolveSpawnAccount: vi.fn(),
  isSameCliPlace: vi.fn(),
  mayReadPlaceUnattended: vi.fn(),
  getExistingProjectDb: vi.fn(),
  reportHandled: vi.fn(),
  reportResumeRejected: vi.fn(),
  retrievalCall: vi.fn(),
  recordSessionUsage: vi.fn(),
  collectRemoteTargets: vi.fn(),
  ensureDesignServe: vi.fn(),
  stopDesignServe: vi.fn(),
  stopDesignServesOfProject: vi.fn(),
  registerDesignServe: vi.fn(),
  closeDesignBrowser: vi.fn(),
}));

/** The canvas sheet writes the starts have fired, which no start awaits. */
const canvasSheetWrites = vi.hoisted((): Array<Promise<unknown>> => []);

// The real write, with its promise kept for `afterEach` to wait on.
vi.mock('../../src/main/artifacts/local/canvas-sheet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/artifacts/local/canvas-sheet')>();
  return {
    ...actual,
    writeTaskCanvasSheet: (...writeArguments: Parameters<typeof actual.writeTaskCanvasSheet>) => {
      const write = actual.writeTaskCanvasSheet(...writeArguments);
      canvasSheetWrites.push(write);
      return write;
    },
  };
});

// The Designer's hidden page has its own suite (design-browser.test.ts); here only when it is closed.
vi.mock('../../src/main/browser/design-browser', () => ({ closeDesignBrowser: mocks.closeDesignBrowser }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: mocks.agentGet } }));
vi.mock('../../src/main/agent/shared/shim-launch', () => ({ resolveShimLaunch: mocks.resolveShimLaunch }));
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>(),
  shellForTarget: () => null,
  toStoredCliTarget: () => null,
  serializeCliTarget: () => null,
  isSameCliPlace: mocks.isSameCliPlace,
  mayReadPlaceUnattended: mocks.mayReadPlaceUnattended,
}));
vi.mock('../../src/main/agent/shared/fresh-agent-session-id', () => ({ resolveFreshAgentSessionId: mocks.resolveFreshAgentSessionId }));
vi.mock('../../src/main/browser/browser-automation-config', () => ({ resolveBrowserAutomationConfig: () => ({ enabled: false }) }));
vi.mock('../../src/main/accounts/account-service', () => ({ resolveSpawnAccount: mocks.resolveSpawnAccount }));
vi.mock('../../src/main/analytics/handled-report', () => ({ createChokepointReporter: () => ({ report: mocks.reportHandled }) }));
vi.mock('../../src/main/artifacts/design-agent-resume-report', () => ({ reportDesignAgentResumeRejected: mocks.reportResumeRejected }));
vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: mocks.getExistingProjectDb }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    setDesignAgentConversation(taskId: string, conversation: string | null): void {
      conversationWrites += 1;
      if (conversation === null) conversations.delete(taskId);
      else conversations.set(taskId, conversation);
    }
  },
}));
vi.mock('../../src/main/db/repositories/design-agent-usage-repository', () => ({
  DesignAgentUsageRepository: class {
    record(input: UsageWrite): void {
      // What was still registered when the write ran: an end must write before it removes.
      usageWrites.push({ ...input, sessionStillRegistered: sessions.has(input.sessionId) });
    }
  },
}));
vi.mock('../../src/main/db/repositories/usage-history-repository', () => ({
  UsageHistoryRepository: class {
    recordSessionUsage = mocks.recordSessionUsage;
  },
}));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: mocks.retrievalCall } }));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: mocks.collectRemoteTargets }));
vi.mock('../../src/main/accounts/account-env', () => ({ buildSessionEnv: mocks.buildSessionEnv }));
vi.mock('../../src/main/remote/remote-launch', () => ({ resolveSpawnCli: mocks.resolveSpawnCli }));
vi.mock('../../src/main/remote/host-file-sync', () => ({
  pullHostFilesFor: mocks.pullHostFilesFor,
  pushHostFilesForSpawn: mocks.pushHostFilesForSpawn,
}));
vi.mock('../../src/main/pty/lifecycle/adapter-lifecycle', () => ({ releaseCommandHold: mocks.releaseCommandHold }));
vi.mock('../../src/main/pty/agent-launch-report', () => ({ reportPreflightFailure: mocks.reportPreflightFailure }));
vi.mock('../../src/main/pty/lifecycle/agent-output-tracker', () => ({ AGENT_READY_CEILING_MS: 15_000 }));
vi.mock('../../src/main/automations/turn-end/agent-message-delivery', () => ({
  OPENING_INPUT_WAIT_MS: 20_000,
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos: mocks.getProjectRepos }));
// The served build (#1495) has its own lifecycle test (design-serve.test.ts); here only when the agent starts and stops it.
vi.mock('../../src/main/design-serve/design-serve', () => ({
  ensureDesignServe: mocks.ensureDesignServe,
  stopDesignServe: mocks.stopDesignServe,
  stopDesignServesOfProject: mocks.stopDesignServesOfProject,
  registerDesignServe: mocks.registerDesignServe,
}));

type DesignAgentModule = typeof import('../../src/main/artifacts/design-agent');
type Context = Parameters<DesignAgentModule['designAgentSessionFor']>[0];

interface TaskRow {
  id: string;
  swimlane_id: string;
  worktree_path: string | null;
}

const PROJECT_ID = 'project-1';
const MCP_TOKEN = 'mcp-token';

let projectRoot: string;
let sessions: Map<string, Session>;
let spawnInputs: SpawnSessionInput[];
let spawnStatus: Session['status'];
let tasks: Map<string, TaskRow>;
let laneRoles: Map<string, string>;
/** Each task's `design_agent_conversation`. */
let conversations: Map<string, string>;
let conversationWrites: number;
let listeners: Map<string, Array<(sessionId: string) => void>>;
let designAgentConfig: { agent: string | null; permissionMode?: string | null; model?: string | null; effort?: string | null } | undefined;

interface UsageWrite {
  sessionId: string;
  taskId: string;
  conversationId: string | null;
  effort: string | null;
  cumulativeCostUsd: number;
  toolCallCount: number;
  sessionStillRegistered?: boolean;
}
/** Every row the Design agent usage writer was handed. */
let usageWrites: UsageWrite[];
/** What each session's CLI last reported, as the session manager caches it. */
let usageCache: Record<string, { cost: { totalCostUsd: number; totalDurationMs: number }; contextWindow: { totalInputTokens: number; totalOutputTokens: number }; model: { id: string; displayName: string; effort?: string } }>;

const kill = vi.fn();
const awaitExit = vi.fn();
const remove = vi.fn();
const awaitAgentReady = vi.fn();
const awaitInputReady = vi.fn();
const awaitStartupDrawn = vi.fn();
const setStartStalled = vi.fn();
const listSessions = vi.fn();
const getRawScrollback = vi.fn();
const markIdleAuthoritative = vi.fn();
const isTaskOpen = vi.fn();
const getPendingDraft = vi.fn();
const getOpenWork = vi.fn();
const hasAgentLeft = vi.fn();
const awaitLateLaunchLine = vi.fn();
const isLaunchLinePending = vi.fn();
const noteDesignAgentExitedAtStart = vi.fn();
const noteDesignAgentStalledAtStart = vi.fn();
/** The agent queue: slots left, and sessions waiting for one. */
let freeSlots: number;
let waitingForSlot: number;
let activity: Record<string, string>;
const locateSessionHistoryFile = vi.fn();
const buildCommand = vi.fn();
const getSessionAgentName = vi.fn();
const getSessionCliTarget = vi.fn();
const getReportedTranscriptPath = vi.fn();

function makeContext(): Context {
  const sessionManager = {
    getShell: async () => 'bash',
    spawn: vi.fn(async (input: SpawnSessionInput) => {
      spawnInputs.push(input);
      const session = {
        id: input.id,
        taskId: input.taskId,
        projectId: input.projectId,
        designAgentFor: input.designAgentFor,
        status: spawnStatus,
        cwd: input.cwd,
        agentSessionId: input.agentSessionId ?? null,
        accountId: input.accountId ?? null,
        hasUserInput: input.hasUserInput ?? false,
        designAgentLastTurnMs: input.designAgentLastTurnMs ?? undefined,
      } as Session;
      sessions.set(input.id, session);
      return session;
    }),
    getSession: (sessionId: string) => sessions.get(sessionId),
    listSessions,
    kill,
    awaitExit,
    remove,
    awaitAgentReady,
    awaitInputReady,
    awaitStartupDrawn,
    hasAgentLeft,
    awaitLateLaunchLine,
    isLaunchLinePending,
    noteDesignAgentExitedAtStart,
    noteDesignAgentStalledAtStart,
    setStartStalled,
    getRawScrollback,
    markIdleAuthoritative,
    isTaskOpen,
    getFreeAgentSlots: () => freeSlots,
    get waitingForSlotCount() { return waitingForSlot; },
    getActivityCache: () => activity,
    getPendingDraft,
    getOpenWork,
    getSessionAgentName,
    getUsageCache: () => usageCache,
    getToolCallCount: () => 7,
    getCompactionCount: () => 0,
    getSessionCliTarget,
    getReportedTranscriptPath,
    on: (event: string, listener: (sessionId: string) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
  };
  return {
    projectRepo: {
      getById: (projectId: string) => (projectId.startsWith('project-') ? { id: projectId, path: projectRoot, remote: null } : undefined),
    },
    configManager: {
      getEffectiveConfig: () => ({
        artifacts: designAgentConfig ? { designAgent: designAgentConfig } : {},
        mcpServer: { enabled: true },
        agent: { cliPaths: {} },
        browserAutomation: {},
        git: { worktreesEnabled: true },
      }),
    },
    mcpServerHandle: {
      urlForProject: (projectId: string) => `http://127.0.0.1:5555/mcp/${projectId}`,
      token: MCP_TOKEN,
    },
    sessionManager,
  } as unknown as Context;
}

/** A task in a lane of that role: a working column unless the test says To Do or Done. */
function addTask(taskId: string, worktreePath: string | null = null, laneRole = 'planning'): void {
  tasks.set(taskId, { id: taskId, swimlane_id: `lane-${taskId}`, worktree_path: worktreePath });
  laneRoles.set(`lane-${taskId}`, laneRole);
}

function addStaleRow(sessionId: string, taskId: string, status: Session['status']): void {
  sessions.set(sessionId, { id: sessionId, taskId: 'old-design-task', projectId: PROJECT_ID, designAgentFor: taskId, status } as Session);
}

/** Fire a session manager event, as the real one does. */
function emit(event: string, sessionId: string): void {
  for (const listener of listeners.get(event) ?? []) listener(sessionId);
}

/** The person's message reaches the session. */
function message(sessionId: string | null): void {
  const session = sessions.get(sessionId ?? '');
  if (!session) throw new Error('no such session');
  session.hasUserInput = true;
  emit('session-changed', session.id);
}

function keepConversation(taskId: string, overrides: Record<string, unknown> = {}): void {
  conversations.set(taskId, JSON.stringify({ agentName: 'claude', agentSessionId: 'conversation-1', sessionId: 'session-1', cwd: projectRoot, cliTarget: null, accountId: 'account-1', ...overrides }));
}

async function freshModule(): Promise<DesignAgentModule> {
  vi.resetModules();
  return import('../../src/main/artifacts/design-agent');
}

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'design-agent-test-'));
  sessions = new Map();
  spawnInputs = [];
  spawnStatus = 'running';
  tasks = new Map();
  laneRoles = new Map();
  designAgentConfig = { agent: 'claude', permissionMode: null };
  conversations = new Map();
  conversationWrites = 0;
  listeners = new Map();
  usageWrites = [];
  usageCache = {};

  for (const mock of [kill, awaitExit, remove, awaitAgentReady, awaitInputReady, awaitStartupDrawn, setStartStalled, listSessions, buildCommand, getRawScrollback, markIdleAuthoritative, locateSessionHistoryFile, isTaskOpen, getPendingDraft, getOpenWork, hasAgentLeft, awaitLateLaunchLine, isLaunchLinePending, noteDesignAgentExitedAtStart, noteDesignAgentStalledAtStart, getSessionAgentName, getSessionCliTarget, getReportedTranscriptPath]) mock.mockReset();
  for (const mock of Object.values(mocks)) mock.mockReset();

  getSessionAgentName.mockReturnValue('claude');
  getSessionCliTarget.mockReturnValue(null);
  getReportedTranscriptPath.mockReturnValue(null);
  mocks.collectRemoteTargets.mockReturnValue({});

  listSessions.mockImplementation(() => [...sessions.values()]);
  kill.mockImplementation(() => undefined);
  awaitExit.mockResolvedValue(undefined);
  remove.mockImplementation((sessionId: string) => { sessions.delete(sessionId); });
  awaitAgentReady.mockResolvedValue(true);
  awaitInputReady.mockResolvedValue(true);
  awaitStartupDrawn.mockResolvedValue(undefined);
  hasAgentLeft.mockResolvedValue(false);
  awaitLateLaunchLine.mockResolvedValue(false);
  isLaunchLinePending.mockReturnValue(false);
  setStartStalled.mockImplementation((sessionId: string, stalled: boolean) => {
    const session = sessions.get(sessionId);
    if (session) session.startStalled = stalled;
  });
  buildCommand.mockReturnValue('claude --fake');

  mocks.agentGet.mockReturnValue({
    name: 'claude',
    displayName: 'Claude',
    permissions: [{ mode: 'bypassPermissions' }, { mode: 'acceptEdits' }],
    defaultPermission: 'default',
    supportsCallerSessionId: true,
    ensureTrust: async () => undefined,
    buildCommand,
    locateSessionHistoryFile,
    namesMissingConversation: (output: string) => output.includes('No conversation found'),
  });
  getRawScrollback.mockResolvedValue('');
  activity = {};
  freeSlots = 2;
  waitingForSlot = 0;
  isTaskOpen.mockReturnValue(false);
  getPendingDraft.mockReturnValue(null);
  getOpenWork.mockReturnValue({ backgroundShells: [], toolCalls: [] });
  locateSessionHistoryFile.mockResolvedValue('/home/dev/conversation-1.jsonl');
  mocks.resolveSpawnAccount.mockResolvedValue(null);
  mocks.isSameCliPlace.mockReturnValue(true);
  mocks.mayReadPlaceUnattended.mockResolvedValue(true);
  mocks.getExistingProjectDb.mockReturnValue({});
  mocks.retrievalCall.mockResolvedValue({ outcome: 'indexed' });
  mocks.resolveSpawnCli.mockResolvedValue({ cliPath: '/bin/claude', cliTarget: null, remoteLaunch: null, version: '1.0.0' });
  mocks.buildSessionEnv.mockReturnValue(null);
  mocks.pullHostFilesFor.mockResolvedValue(null);
  mocks.pushHostFilesForSpawn.mockResolvedValue(undefined);
  mocks.resolveShimLaunch.mockResolvedValue({ agentPath: '/bin/claude' });
  mocks.resolveFreshAgentSessionId.mockResolvedValue(null);
  mocks.getProjectRepos.mockReturnValue({
    tasks: {
      getById: (taskId: string) => tasks.get(taskId),
      getDesignAgentConversation: (taskId: string) => conversations.get(taskId) ?? null,
    },
    swimlanes: { getById: (laneId: string) => (laneRoles.has(laneId) ? { id: laneId, role: laneRoles.get(laneId) } : undefined) },
  });
});

afterEach(async () => {
  // A write still running when its folder goes fails, and its `canvas_sheet` warning
  // reaches the shared `reportHandled` inside a later test.
  await Promise.allSettled(canvasSheetWrites.splice(0));
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

describe('designAgentSessionFor', () => {
  it('answers null and spawns nothing when no Design agent is set', async () => {
    designAgentConfig = undefined;
    addTask('task-none');
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-none');

    expect(sessionId).toBeNull();
    expect(spawnInputs).toHaveLength(0);
    expect(mocks.resolveSpawnCli).not.toHaveBeenCalled();
  });

  it('starts a transient session in the task worktree under a made-up task id', async () => {
    // Under the temp root: the start writes the canvas sheet into this worktree's drawing folder.
    const worktree = path.join(projectRoot, 'trees', 'task-wt');
    addTask('task-wt', worktree);
    designAgentConfig = { agent: 'claude', permissionMode: 'acceptEdits' };
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-wt');

    expect(spawnInputs).toHaveLength(1);
    const input = spawnInputs[0];
    expect(sessionId).toBe(input.id);
    expect(input.transient).toBe(true);
    expect(input.processTag).toBe('task-wt');
    expect(input.designAgentFor).toBe('task-wt');
    expect(input.taskId).not.toBe('task-wt');
    expect(input.taskId).toBeTruthy();
    expect(input.permissionMode).toBe('acceptEdits');
    expect(input.cwd).toBe(worktree);
    expect(input.openingPrompt).toBe('none');

    expect(buildCommand).toHaveBeenCalledTimes(1);
    const options = buildCommand.mock.calls[0][0] as Record<string, unknown>;
    expect(options.taskProcessTag).toBe('task-wt');
    expect(options.ptySessionId).toBe(input.id);
    expect(options.mcpServerEnabled).toBe(true);
    expect(options.taskId).toBe(input.taskId);
    expect(options.cwd).toBe(worktree);
    const drawingFolder = path.join(worktree, '.kangentic', 'drawings', 'task-wt');
    expect(options.editFolders).toEqual([drawingFolder]);
    // The session tools read a session's files by these names, so its agent writes them.
    const outputPaths = sessionOutputPaths(path.join(projectRoot, '.kangentic', 'sessions', input.id ?? ''));
    expect(input).toMatchObject(outputPaths);
    expect(options).toMatchObject(outputPaths);
    // The canvas framing is there before the first board, though nothing was saved or captured (#1488).
    // The start does not wait for the write, so this does.
    await vi.waitFor(() => expect(fs.readFileSync(path.join(drawingFolder, 'kangentic-canvas.css'), 'utf8')).toContain('.kng-board'));
  });

  it('tells an agent that takes system prompt text its job at the start, so a message only reminds it', async () => {
    addTask('task-prompted');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), takesSystemPrompt: true });
    const { designAgentSessionFor } = await freshModule();
    const { DESIGN_AGENT_PROMPT, DESIGN_AGENT_REMINDER, designAgentBrief } = await import('../../src/main/artifacts/design-agent-prompt');

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-prompted');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ systemPrompt: DESIGN_AGENT_PROMPT });
    expect(designAgentBrief(sessionId ?? '')).toBe(DESIGN_AGENT_REMINDER);
  });

  // Sentry DESKTOP-2J on 0.73.1: Kangentic picks this agent's mode, so a bypass start must not
  // stop at Claude's bypass warning, which no one is watching for.
  it('asks to skip the bypass warning only when it runs in bypass', async () => {
    addTask('task-bypass');
    addTask('task-accept');
    const { designAgentSessionFor } = await freshModule();

    designAgentConfig = { agent: 'claude' };
    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-bypass');
    designAgentConfig = { agent: 'claude', permissionMode: 'acceptEdits' };
    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-accept');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ permissionMode: 'bypassPermissions', skipBypassWarning: true });
    expect(buildCommand.mock.calls[1][0]).toMatchObject({ permissionMode: 'acceptEdits', skipBypassWarning: false });
  });

  it('runs the adapter\'s drawing model when Settings names none, and the chosen one when it does', async () => {
    addTask('task-default-model');
    addTask('task-chosen-model');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), designModel: 'opus' });
    const { designAgentSessionFor } = await freshModule();

    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-default-model');
    designAgentConfig = { agent: 'claude', model: 'sonnet' };
    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-chosen-model');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ model: 'opus' });
    expect(buildCommand.mock.calls[0][0]).toMatchObject({ effort: undefined });
    expect(buildCommand.mock.calls[1][0]).toMatchObject({ model: 'sonnet' });
  });

  it('runs at the adapter\'s drawing effort when Settings names none, and at the chosen one when it does', async () => {
    addTask('task-default-effort');
    addTask('task-chosen-effort');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), designEffort: 'high' });
    const { designAgentSessionFor } = await freshModule();

    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-default-effort');
    designAgentConfig = { agent: 'claude', effort: 'medium' };
    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-chosen-effort');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ effort: 'high' });
    expect(buildCommand.mock.calls[1][0]).toMatchObject({ effort: 'medium' });
  });

  it('writes what the session spent as it ends, while its readings are still held', async () => {
    addTask('task-spent');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), designEffort: 'high' });
    const { designAgentSessionFor, endDesignAgentSession } = await freshModule();
    const context = makeContext();
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-spent') ?? '';
    const session = sessions.get(sessionId);
    if (!session) throw new Error('no session');
    session.agentSessionId = 'conversation-spent';
    usageCache[sessionId] = {
      cost: { totalCostUsd: 10.04, totalDurationMs: 936_000 },
      contextWindow: { totalInputTokens: 363_000, totalOutputTokens: 1200 },
      // No effort from the status line, so the one it was started with is written.
      model: { id: 'opus-id', displayName: 'Opus' },
    };

    await endDesignAgentSession(context, sessionId);

    expect(usageWrites).toEqual([expect.objectContaining({
      sessionId,
      taskId: 'task-spent',
      conversationId: 'conversation-spent',
      effort: 'high',
      cumulativeCostUsd: 10.04,
      toolCallCount: 7,
      sessionStillRegistered: true,
    })]);
    // The ledger the Usage page reads gets the same session, on the conversation's lineage.
    expect(mocks.recordSessionUsage).toHaveBeenCalledWith(expect.objectContaining({
      sessionRecordId: sessionId,
      conversationId: 'conversation-spent',
      cumulativeCostUsd: 10.04,
      effort: 'high',
    }));
    expect(sessions.has(sessionId)).toBe(false);
  });

  it('writes its turns to the token ledger with no task, at each turn end and as it ends', async () => {
    addTask('task-turns');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), sessionType: 'claude_agent' });
    const { designAgentSessionFor, endDesignAgentSession, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-turns') ?? '';
    const session = sessions.get(sessionId);
    if (!session) throw new Error('no session');
    session.agentSessionId = 'conversation-turns';
    const turnEnded = listeners.get('transient-turn-ended') ?? [];
    expect(turnEnded).toHaveLength(1);

    // Another transient session's turn (a Command Terminal) is not this one's to write.
    sessions.set('session-other', { id: 'session-other', designAgentFor: null } as Session);
    (turnEnded[0] as unknown as (payload: { sessionId: string; turnStartedAt: number }) => void)({ sessionId: 'session-other', turnStartedAt: 0 });
    expect(mocks.retrievalCall).not.toHaveBeenCalled();

    (turnEnded[0] as unknown as (payload: { sessionId: string; turnStartedAt: number }) => void)({ sessionId, turnStartedAt: 0 });
    await endDesignAgentSession(context, sessionId);

    expect(mocks.retrievalCall).toHaveBeenCalledTimes(2);
    expect(mocks.retrievalCall).toHaveBeenLastCalledWith('index.offTaskAgentTurns', expect.objectContaining({
      projectId: PROJECT_ID,
      sessionId,
      agentSessionId: 'conversation-turns',
      sessionType: 'claude_agent',
    }));
  });

  it('writes nothing for a session whose agent reported no usage', async () => {
    addTask('task-silent');
    const { designAgentSessionFor, endDesignAgentSession } = await freshModule();
    const context = makeContext();
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-silent') ?? '';

    await endDesignAgentSession(context, sessionId);

    expect(usageWrites).toEqual([]);
    expect(mocks.reportHandled).not.toHaveBeenCalled();
  });

  it('leaves any other agent its job in the first message, and only until the session ends', async () => {
    addTask('task-told');
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const { DESIGN_AGENT_PROMPT, DESIGN_AGENT_REMINDER, designAgentBrief } = await import('../../src/main/artifacts/design-agent-prompt');
    const context = makeContext();

    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-told');

    expect(buildCommand.mock.calls[0][0]).not.toHaveProperty('systemPrompt');
    expect(designAgentBrief(sessionId ?? '')).toBe(DESIGN_AGENT_PROMPT);
    await endDesignAgentFor(context, PROJECT_ID, 'task-told');
    expect(designAgentBrief(sessionId ?? '')).toBe(DESIGN_AGENT_REMINDER);
  });

  it('falls back to the default permission mode and the project root without a worktree', async () => {
    addTask('task-root', null);
    const { designAgentSessionFor } = await freshModule();

    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-root');

    expect(spawnInputs[0].cwd).toBe(projectRoot);
    expect(spawnInputs[0].permissionMode).toBe('bypassPermissions');
  });

  it('reuses a live session on a second call', async () => {
    addTask('task-reuse');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();

    const first = await designAgentSessionFor(context, PROJECT_ID, 'task-reuse');
    const second = await designAgentSessionFor(context, PROJECT_ID, 'task-reuse');

    expect(second).toBe(first);
    expect(spawnInputs).toHaveLength(1);
  });

  it('starts again, once, on its conversation when its agent exited and left its shell open', async () => {
    addTask('task-agent-left');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();
    const first = await designAgentSessionFor(context, PROJECT_ID, 'task-agent-left');
    sessions.get(first ?? '')!.hasUserInput = true;
    keepConversation('task-agent-left');
    hasAgentLeft.mockImplementation(async (sessionId: string) => sessionId === first);

    const [second, third] = await Promise.all([
      designAgentSessionFor(context, PROJECT_ID, 'task-agent-left'),
      designAgentSessionFor(context, PROJECT_ID, 'task-agent-left'),
    ]);

    expect(second).not.toBe(first);
    expect(third).toBe(second);
    expect(kill).toHaveBeenCalledWith(first);
    expect(spawnInputs).toHaveLength(2);
    expect(spawnInputs[1]).toMatchObject({ resuming: true, agentSessionId: 'conversation-1' });
  });

  it('shares one start between concurrent calls', async () => {
    addTask('task-concurrent');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();

    const [first, second] = await Promise.all([
      designAgentSessionFor(context, PROJECT_ID, 'task-concurrent'),
      designAgentSessionFor(context, PROJECT_ID, 'task-concurrent'),
    ]);

    expect(spawnInputs).toHaveLength(1);
    expect(first).toBe(second);
    expect(first).toBe(spawnInputs[0].id);
  });

  it('keeps a start stuck on a screen of its own running, and refuses every send until that screen is answered', async () => {
    addTask('task-stuck');
    awaitInputReady.mockResolvedValue(false);
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();
    const waiting = { name: 'RefusalError', message: expect.stringContaining('waiting for an answer') };

    await expect(designAgentSessionFor(context, PROJECT_ID, 'task-stuck')).rejects.toMatchObject(waiting);
    const startedId = spawnInputs[0].id as string;
    expect(sessions.get(startedId)?.startStalled).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    // Judged at the stall, once (DESKTOP-2J), not at a kill minutes later.
    expect(noteDesignAgentStalledAtStart).toHaveBeenCalledExactlyOnceWith(startedId, false);
    await expect(designAgentSessionFor(context, PROJECT_ID, 'task-stuck')).rejects.toMatchObject(waiting);
    expect(noteDesignAgentStalledAtStart).toHaveBeenCalledTimes(1);

    awaitInputReady.mockResolvedValue(true);
    expect(await designAgentSessionFor(context, PROJECT_ID, 'task-stuck')).toBe(startedId);
    expect(sessions.get(startedId)?.startStalled).toBe(false);
    expect(spawnInputs).toHaveLength(1);
  });

  // Sentry DESKTOP-93: Claude takes the renderer from its settings files' `env` block over the
  // spawn's own variable, so this Claude draws classic and never enters the alternate screen.
  it.each<[string, () => string, 'folder' | null]>([
    ['the project\'s settings', () => path.join(projectRoot, '.claude'), null],
    ['the user\'s settings', () => path.join(projectRoot, 'home', '.claude'), null],
    ['a folder account\'s settings', () => path.join(projectRoot, 'accounts', '2'), 'folder'],
  ])('starts without a stall when %s turn the fullscreen renderer off', async (_label, settingsFolder, accountKind) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(projectRoot, 'home', '.claude'));
    vi.stubEnv('CLAUDECODE', undefined);
    vi.stubEnv('CLAUDE_CODE_NO_FLICKER', undefined);
    vi.stubEnv('CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN', undefined);
    vi.stubEnv('CLAUDE_AX_SCREEN_READER', undefined);
    fs.mkdirSync(settingsFolder(), { recursive: true });
    fs.writeFileSync(path.join(settingsFolder(), 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_NO_FLICKER: '0' } }));
    if (accountKind) mocks.resolveSpawnAccount.mockResolvedValue({ id: 'account-2', agent: 'claude', kind: accountKind, env: { CLAUDE_CONFIG_DIR: settingsFolder() } });
    // The wait's own answer for a Claude that draws classic: ready, unless the launch was marked fullscreen.
    awaitInputReady.mockImplementation(async (sessionId: string) => spawnInputs.find((input) => input.id === sessionId)?.inputInAlternateScreen !== true);
    addTask('task-classic');
    const { designAgentSessionFor } = await freshModule();
    const { ClaudeAdapter } = await import('../../src/main/agent/adapters/claude/claude-adapter');
    const claude = new ClaudeAdapter();
    mocks.agentGet.mockReturnValue({
      ...mocks.agentGet(),
      firstPromptMayBeTyped: (options: Parameters<typeof claude.firstPromptMayBeTyped>[0]) => claude.firstPromptMayBeTyped(options),
      rendererChoiceSource: (options: Parameters<typeof claude.rendererChoiceSource>[0]) => claude.rendererChoiceSource(options),
    });

    try {
      const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-classic');

      expect(sessionId).toBe(spawnInputs[0].id);
      expect(spawnInputs[0]).toMatchObject({ inputInAlternateScreen: false, rendererFrom: 'settings' });
      expect(awaitStartupDrawn).toHaveBeenCalledTimes(1);
      expect(setStartStalled).not.toHaveBeenCalledWith(sessionId, true);
      expect(noteDesignAgentStalledAtStart).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['done', 'The Design agent does not run in Done. Move the task out of Done first.'],
    // It has no worktree, so the agent would draw against the project's own checkout.
    ['todo', 'The Design agent does not run in To Do. Move the task out of To Do first.'],
  ])('refuses a task in a %s lane and spawns nothing', async (laneRole, refusal) => {
    addTask('task-closed-lane', null, laneRole);
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-closed-lane')).rejects.toMatchObject({
      name: 'RefusalError',
      message: expect.stringContaining(refusal),
    });
    expect(spawnInputs).toHaveLength(0);
  });

  it('never pastes into the shell an agent left as it started, and resumes fresh after a refused resume', async () => {
    const worktree = path.join(projectRoot, 'trees', 'task-left');
    addTask('task-left', worktree);
    keepConversation('task-left', { cwd: worktree });
    // No adapter word for a missing conversation: the CLI just exits and its shell stays.
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), namesMissingConversation: undefined });
    hasAgentLeft.mockImplementation(async (sessionId: string) => sessionId === spawnInputs[0]?.id);
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-left');

    expect(spawnInputs).toHaveLength(2);
    expect(spawnInputs[0].agentSessionId).toBe('conversation-1');
    expect(sessionId).toBe(spawnInputs[1].id);
    expect(kill).toHaveBeenCalledWith(spawnInputs[0].id);
    expect(conversations.has('task-left')).toBe(false);
  });

  it('refuses a fresh start whose agent left its shell, and leaves no session', async () => {
    addTask('task-left-fresh');
    hasAgentLeft.mockResolvedValue(true);
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-left-fresh')).rejects.toMatchObject({
      name: 'RefusalError',
      message: 'The Design agent exited as it started.',
    });
    expect(sessions.size).toBe(0);
  });

  it.each([
    ['left its shell open', () => hasAgentLeft.mockResolvedValue(true)],
    ['took its shell with it', () => awaitInputReady.mockImplementation(async (sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'exited';
      return false;
    })],
  ])('tells the launch report of an agent that %s before its input box, while its row is still held', async (_how, arrange) => {
    addTask('task-exits');
    arrange();
    const heldWhenTold: boolean[] = [];
    noteDesignAgentExitedAtStart.mockImplementation((sessionId: string) => { heldWhenTold.push(sessions.has(sessionId)); });
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-exits')).rejects.toMatchObject({ name: 'RefusalError' });

    // A message waited on it, so it is not an unwatched start.
    expect(noteDesignAgentExitedAtStart).toHaveBeenCalledExactlyOnceWith(spawnInputs[0].id, false);
    expect(heldWhenTold).toEqual([true]);
  });

  // Sentry DESKTOP-4Z's slow shell, on the Design agent's own check: no agent process yet, because
  // the shell has not run the launch line.
  /** The launch line is pending until the first look, during which the shell runs it. */
  function runLineDuringLook(firstLookAnswer: boolean): void {
    let linePending = true;
    let looks = 0;
    isLaunchLinePending.mockImplementation(() => linePending);
    hasAgentLeft.mockImplementation(async () => {
      linePending = false;
      looks += 1;
      return looks === 1 && firstLookAnswer;
    });
    awaitLateLaunchLine.mockResolvedValue(true);
  }

  it.each([
    ['found no agent', true],
    ['found one', false],
  ])('waits for a slow shell to run the launch line, then hands the agent over, when the line ran during a look that %s', async (_what, agentLeft) => {
    addTask('task-slow-shell');
    runLineDuringLook(agentLeft);
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-slow-shell');

    expect(sessionId).toBe(spawnInputs[0].id);
    expect(spawnInputs).toHaveLength(1);
    expect(kill).not.toHaveBeenCalled();
    // The agent starts only now, so its input box is waited for again before the first paste.
    expect(awaitInputReady).toHaveBeenCalledTimes(2);
    expect(awaitStartupDrawn).toHaveBeenCalledTimes(2);
  });

  it('waits for a slow shell to run the launch line, then hands the agent over', async () => {
    addTask('task-slow-still-pending');
    hasAgentLeft.mockResolvedValueOnce(true).mockResolvedValue(false);
    // Still pending after the look: the line runs only during the wait.
    isLaunchLinePending.mockReturnValue(true);
    awaitLateLaunchLine.mockResolvedValue(true);
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-slow-still-pending');

    expect(sessionId).toBe(spawnInputs[0].id);
    expect(spawnInputs).toHaveLength(1);
    expect(kill).not.toHaveBeenCalled();
    expect(awaitInputReady).toHaveBeenCalledTimes(2);
    expect(awaitStartupDrawn).toHaveBeenCalledTimes(2);
  });

  // A shell whose clear is not recognized never shows the line, so a healthy start reads as pending
  // for its whole bound.
  it('hands over an agent that is there without waiting for a line that never shows', async () => {
    addTask('task-line-never-shown');
    isLaunchLinePending.mockReturnValue(true);
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-line-never-shown');

    expect(sessionId).toBe(spawnInputs[0].id);
    expect(awaitLateLaunchLine).not.toHaveBeenCalled();
    expect(awaitInputReady).toHaveBeenCalledTimes(1);
  });

  it('keeps the resumed conversation when the look found no agent because the line had not run', async () => {
    addTask('task-slow-resume');
    keepConversation('task-slow-resume');
    runLineDuringLook(true);
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-slow-resume');

    expect(spawnInputs).toHaveLength(1);
    expect(sessionId).toBe(spawnInputs[0].id);
    expect(spawnInputs[0].agentSessionId).toBe('conversation-1');
    expect(conversations.has('task-slow-resume')).toBe(true);
  });

  it('hands over, never stalled, an agent that reaches its input box only after its late line', async () => {
    addTask('task-slow-input');
    runLineDuringLook(true);
    let waits = 0;
    // The last ask, with no wait, says no: only the second full wait's answer can hand it over.
    awaitInputReady.mockImplementation(async (_sessionId: string, timeoutMs: number) => {
      if (timeoutMs === 0) return false;
      waits += 1;
      return waits > 1;
    });
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-slow-input');

    expect(sessionId).toBe(spawnInputs[0].id);
    expect(setStartStalled).not.toHaveBeenCalled();
    expect(noteDesignAgentStalledAtStart).not.toHaveBeenCalled();
  });

  it('refuses a message as still starting when a handed-over agent\'s line has not run, and starts no other', async () => {
    addTask('task-live-pending');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();
    await designAgentSessionFor(context, PROJECT_ID, 'task-live-pending');
    runLineDuringLook(true);

    await expect(designAgentSessionFor(context, PROJECT_ID, 'task-live-pending', 'send')).rejects.toMatchObject({
      name: 'RefusalError',
      message: 'The agent is still starting. Try again in a moment.',
    });

    expect(kill).not.toHaveBeenCalled();
    expect(spawnInputs).toHaveLength(1);
  });

  it('refuses when the line ran late and its agent still left', async () => {
    addTask('task-slow-then-left');
    hasAgentLeft.mockResolvedValue(true);
    isLaunchLinePending.mockReturnValueOnce(true);
    awaitLateLaunchLine.mockResolvedValue(true);
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-slow-then-left')).rejects.toMatchObject({
      message: 'The Design agent exited as it started.',
    });
    expect(sessions.size).toBe(0);
  });

  // hasAgentLeft answers false for a shell that ended while it looked, so the row is read again after it.
  it('refuses as exited, not as waiting on the person, when the shell ended while hasAgentLeft looked', async () => {
    addTask('task-ended-while-looking');
    awaitInputReady.mockResolvedValue(false);
    hasAgentLeft.mockImplementation(async (sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'exited';
      return false;
    });
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-ended-while-looking')).rejects.toMatchObject({
      name: 'RefusalError',
      message: 'The Design agent exited as it started.',
    });

    expect(noteDesignAgentExitedAtStart).toHaveBeenCalledExactlyOnceWith(spawnInputs[0].id, false);
    expect(noteDesignAgentStalledAtStart).not.toHaveBeenCalled();
    expect(setStartStalled).not.toHaveBeenCalled();
  });

  it('hands over a start whose screen the person answered while hasAgentLeft looked, and never marks it stalled', async () => {
    addTask('task-answered-while-looking');
    let answered = false;
    awaitInputReady.mockImplementation(async () => answered);
    hasAgentLeft.mockImplementation(async () => {
      answered = true;
      return false;
    });
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-answered-while-looking');

    // Red: the stall was set from the wait's old answer, after the prompt that would have cleared it.
    expect(sessionId).toBe(spawnInputs[0].id);
    expect(setStartStalled).not.toHaveBeenCalled();
    expect(noteDesignAgentStalledAtStart).not.toHaveBeenCalled();
  });

  it('tells the launch report nothing of a start that ended because its task did', async () => {
    addTask('task-ended-early');
    let answerInput = (_atInput: boolean): void => undefined;
    awaitInputReady.mockReturnValue(new Promise<boolean>((resolve) => { answerInput = resolve; }));
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();
    const start = designAgentSessionFor(context, PROJECT_ID, 'task-ended-early');
    const refused = expect(start).rejects.toMatchObject({ name: 'RefusalError' });
    await vi.waitFor(() => expect(awaitInputReady).toHaveBeenCalled());

    await endDesignAgentFor(context, PROJECT_ID, 'task-ended-early');
    answerInput(false);

    await refused;
    expect(noteDesignAgentExitedAtStart).not.toHaveBeenCalled();
  });

  it('hands a started agent over only once its startup screen is drawn', async () => {
    addTask('task-drawing');
    let drawn = (): void => undefined;
    awaitStartupDrawn.mockReturnValueOnce(new Promise<void>((resolve) => { drawn = resolve; }));
    const { designAgentSessionFor } = await freshModule();
    let handedOver = false;
    const start = designAgentSessionFor(makeContext(), PROJECT_ID, 'task-drawing').then((sessionId) => { handedOver = true; return sessionId; });
    await vi.waitFor(() => expect(awaitStartupDrawn).toHaveBeenCalled());
    expect(handedOver).toBe(false);

    drawn();

    expect(await start).toBe(spawnInputs[0].id);
  });

  it('replaces an exited earlier row with a new start', async () => {
    addTask('task-stale');
    addStaleRow('stale-session', 'task-stale', 'exited');
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-stale');

    expect(spawnInputs).toHaveLength(1);
    expect(sessionId).toBe(spawnInputs[0].id);
    expect(sessionId).not.toBe('stale-session');
    expect(kill).toHaveBeenCalledWith('stale-session');
    expect(remove).toHaveBeenCalledWith('stale-session');
    expect(sessions.has('stale-session')).toBe(false);
  });
});

describe('the turn ledger write (recordDesignAgentTurns)', () => {
  type TurnEndedListener = (payload: { sessionId: string; turnStartedAt: number }) => void;

  /** Starts a Design agent for a task and returns its session with a way to fire its turn end. */
  async function startWithTurnEnds(taskId: string): Promise<{ session: Session; fireTurnEnd: (sessionId?: string) => void; module: DesignAgentModule; context: Context }> {
    addTask(taskId);
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), sessionType: 'claude_agent' });
    const module = await freshModule();
    const context = makeContext();
    module.registerDesignAgentLifecycle(context);
    const sessionId = await module.designAgentSessionFor(context, PROJECT_ID, taskId) ?? '';
    const session = sessions.get(sessionId);
    if (!session) throw new Error('no session');
    session.agentSessionId = `conversation-${taskId}`;
    const listener = (listeners.get('transient-turn-ended') ?? [])[0] as unknown as TurnEndedListener;
    return { session, fireTurnEnd: (target = sessionId) => listener({ sessionId: target, turnStartedAt: 0 }), module, context };
  }

  /** Lets resolved promises and their continuations run. */
  const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

  it('hands the worker the session\'s own target, transcript path and the remote targets, and no task id', async () => {
    const cliTarget = { kind: 'wsl', distro: 'Ubuntu' };
    const remoteTargets = { 'host-a': { kind: 'ssh' } };
    getSessionCliTarget.mockReturnValue(cliTarget);
    getReportedTranscriptPath.mockReturnValue('/home/dev/transcript.jsonl');
    mocks.collectRemoteTargets.mockReturnValue(remoteTargets);
    const { session, fireTurnEnd } = await startWithTurnEnds('task-params');

    fireTurnEnd();

    expect(mocks.retrievalCall).toHaveBeenCalledTimes(1);
    const [method, params] = mocks.retrievalCall.mock.calls[0];
    expect(method).toBe('index.offTaskAgentTurns');
    expect(params).toEqual({
      projectId: PROJECT_ID,
      sessionId: session.id,
      agentSessionId: 'conversation-task-params',
      sessionType: 'claude_agent',
      cwd: session.cwd,
      cliTarget,
      transcriptPath: '/home/dev/transcript.jsonl',
      remoteTargets,
    });
    expect(params).not.toHaveProperty('taskId');
    expect(params.remoteTargets).toBe(remoteTargets);
  });

  it('writes nothing for an agent with no session type, a session with no conversation id, or one with no cwd', async () => {
    const { session, fireTurnEnd } = await startWithTurnEnds('task-early');

    // No registered session type for the agent.
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), sessionType: undefined });
    fireTurnEnd();
    // No agent name at all.
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), sessionType: 'claude_agent' });
    getSessionAgentName.mockReturnValue(null);
    fireTurnEnd();
    getSessionAgentName.mockReturnValue('claude');
    // No conversation id yet.
    session.agentSessionId = null;
    fireTurnEnd();
    session.agentSessionId = 'conversation-early';
    // No cwd.
    session.cwd = '';
    fireTurnEnd();
    await settle();

    expect(mocks.retrievalCall).not.toHaveBeenCalled();

    // Positive control: with everything present the same turn end writes.
    session.cwd = projectRoot;
    fireTurnEnd();
    expect(mocks.retrievalCall).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected write with the turn_index stage', async () => {
    const failure = new Error('worker down');
    mocks.retrievalCall.mockRejectedValueOnce(failure);
    const { fireTurnEnd } = await startWithTurnEnds('task-rejected');

    fireTurnEnd();
    await settle();

    expect(mocks.reportHandled).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandled).toHaveBeenCalledWith(failure, { tags: { stage: 'turn_index' } });
  });

  it('collapses turn ends that land during a write into one write after it, with the last turn end\'s parameters', async () => {
    let settleFirst: (value: unknown) => void = () => undefined;
    mocks.retrievalCall.mockImplementationOnce(() => new Promise((resolve) => { settleFirst = resolve; }));
    const { session, fireTurnEnd, module, context } = await startWithTurnEnds('task-coalesce');

    fireTurnEnd();
    expect(mocks.retrievalCall).toHaveBeenCalledTimes(1);
    session.agentSessionId = 'conversation-second';
    fireTurnEnd();
    session.agentSessionId = 'conversation-third';
    fireTurnEnd();
    await settle();
    // Both later turn ends wait for the write in flight.
    expect(mocks.retrievalCall).toHaveBeenCalledTimes(1);

    // Another session's turn end is not held behind this one's write.
    const other = await startOther(module, context, 'task-coalesce-other');
    other.fire();
    expect(mocks.retrievalCall).toHaveBeenCalledTimes(2);
    expect(mocks.retrievalCall.mock.calls[1][1]).toMatchObject({ sessionId: other.sessionId });

    settleFirst({ outcome: 'indexed' });
    await settle();

    // Exactly one more write for the session, carrying the last turn end's parameters.
    const forSession = mocks.retrievalCall.mock.calls.filter(([, params]) => params.sessionId === session.id);
    expect(forSession).toHaveLength(2);
    expect(forSession[0][1].agentSessionId).toBe('conversation-task-coalesce');
    expect(forSession[1][1].agentSessionId).toBe('conversation-third');

    // Once everything has settled, a new turn end writes at once.
    session.agentSessionId = 'conversation-fourth';
    fireTurnEnd();
    const afterSettle = mocks.retrievalCall.mock.calls.filter(([, params]) => params.sessionId === session.id);
    expect(afterSettle).toHaveLength(3);
    expect(afterSettle[2][1].agentSessionId).toBe('conversation-fourth');
  });

  /** A second Design agent in the same module, with its own turn-end trigger. */
  async function startOther(module: DesignAgentModule, context: Context, taskId: string): Promise<{ sessionId: string; fire: () => void }> {
    addTask(taskId);
    const sessionId = await module.designAgentSessionFor(context, PROJECT_ID, taskId) ?? '';
    const session = sessions.get(sessionId);
    if (!session) throw new Error('no session');
    session.agentSessionId = `conversation-${taskId}`;
    const listener = (listeners.get('transient-turn-ended') ?? [])[0] as unknown as TurnEndedListener;
    return { sessionId, fire: () => listener({ sessionId, turnStartedAt: 0 }) };
  }
});

describe('registerDesignAgentLifecycle session-removed', () => {
  it('forgets the effort a removed session was started with, so nothing stale is written for it', async () => {
    addTask('task-removed');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), designEffort: 'high' });
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const { captureDesignAgentUsageInProject } = await import('../../src/main/artifacts/design-agent-usage');
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-removed') ?? '';
    const session = sessions.get(sessionId);
    if (!session) throw new Error('no session');
    usageCache[sessionId] = {
      cost: { totalCostUsd: 1, totalDurationMs: 1000 },
      contextWindow: { totalInputTokens: 10, totalOutputTokens: 5 },
      // No effort from the status line, so only the remembered start effort could fill it.
      model: { id: 'opus-id', displayName: 'Opus' },
    };

    // Before removal the started effort is what a capture writes.
    captureDesignAgentUsageInProject(context.sessionManager, session);
    expect(usageWrites.at(-1)?.effort).toBe('high');

    // A removal by any other way than endDesignAgentSession (a project's removal, a task's reap).
    emit('session-removed', sessionId);
    captureDesignAgentUsageInProject(context.sessionManager, session);

    expect(usageWrites.at(-1)?.effort).toBeNull();
  });
});

/**
 * A Design agent's hidden browser page is open only while its turn runs (#1517).
 * Left open, it holds a page nothing on screen shows or closes.
 */
describe("the Design agent's hidden browser page", () => {
  /** Fire a session manager event with every argument the real one passes. */
  function emitWith(event: string, ...eventArguments: unknown[]): void {
    for (const listener of listeners.get(event) ?? []) (listener as (...received: unknown[]) => void)(...eventArguments);
  }

  async function startDesigner(taskId: string): Promise<{ context: Context; sessionId: string }> {
    addTask(taskId);
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, taskId) ?? '';
    mocks.closeDesignBrowser.mockClear();
    return { context, sessionId };
  }

  it('closes when the turn ends, an interrupted one included, and not while the turn still runs', async () => {
    const { sessionId } = await startDesigner('task-turn');

    emitWith('activity', sessionId, 'thinking', { kind: 'tool', since: 1 });
    // A permission prompt is mid-turn: the Designer is waiting to use the page again.
    emitWith('activity', sessionId, 'permission', { kind: 'permission', since: 2 });
    expect(mocks.closeDesignBrowser).not.toHaveBeenCalled();

    emitWith('activity', sessionId, 'idle', { kind: 'interrupt', since: 3 });

    expect(mocks.closeDesignBrowser.mock.calls).toEqual([['task-turn']]);
  });

  it("closes nothing when the task's own agent goes idle", async () => {
    // The converse: the task's own surface is not the Designer's to close.
    await startDesigner('task-own');
    sessions.set('sess-own', { id: 'sess-own', taskId: 'task-own', projectId: PROJECT_ID, status: 'running' } as Session);

    emitWith('activity', 'sess-own', 'idle', { kind: 'idle', since: 1 });

    expect(mocks.closeDesignBrowser).not.toHaveBeenCalled();
  });

  it('closes when the Designer is removed, read from the removal itself since the row is gone by then', async () => {
    const { sessionId } = await startDesigner('task-removed-page');
    const snapshot = sessions.get(sessionId);
    sessions.delete(sessionId);

    emitWith('session-removed', sessionId, snapshot);

    expect(mocks.closeDesignBrowser.mock.calls).toEqual([['task-removed-page']]);
  });

  it('closes when the Designer exits on its own', async () => {
    const { sessionId } = await startDesigner('task-exit');

    emitWith('exit', sessionId, 0, false);

    expect(mocks.closeDesignBrowser.mock.calls).toEqual([['task-exit']]);
  });

  it('keeps the page when another Designer of the task is live and may be using it', async () => {
    const { sessionId } = await startDesigner('task-replaced');
    addStaleRow('sess-old-designer', 'task-replaced', 'running');

    emitWith('exit', 'sess-old-designer', 0, true);
    expect(mocks.closeDesignBrowser).not.toHaveBeenCalled();

    // The last one out still closes it.
    sessions.delete('sess-old-designer');
    emitWith('exit', sessionId, 0, true);
    expect(mocks.closeDesignBrowser.mock.calls).toEqual([['task-replaced']]);
  });

  it('closes when the live Designer ends, whatever exited row an earlier one left', async () => {
    const { sessionId } = await startDesigner('task-stale-row');
    addStaleRow('sess-old-designer', 'task-stale-row', 'exited');

    emitWith('exit', sessionId, 0, false);

    expect(mocks.closeDesignBrowser.mock.calls).toEqual([['task-stale-row']]);
  });

  it('never lets a failed close out of the session event that called it', async () => {
    const { sessionId } = await startDesigner('task-throws');
    mocks.closeDesignBrowser.mockImplementation(() => { throw new Error('boom'); });

    expect(() => emitWith('activity', sessionId, 'idle', { kind: 'idle', since: 1 })).not.toThrow();
    expect(() => emitWith('exit', sessionId, 0, false)).not.toThrow();

    expect(mocks.reportHandled).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'browser_turn_end' }, level: 'warning' });
    expect(mocks.reportHandled).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'browser_agent_end' }, level: 'warning' });
  });
});

describe('warmDesignAgent', () => {
  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  /** A task's Design agent, started by opening a canvas and not messaged. */
  async function warm(taskId: string) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    addTask(taskId, null, 'planning');
    const module = await freshModule();
    const context = makeContext();
    module.registerDesignAgentLifecycle(context);
    module.warmDesignAgent(context, PROJECT_ID, taskId);
    await vi.waitFor(() => expect(spawnInputs).toHaveLength(1));
    await settle();
    return { module, context, sessionId: spawnInputs[0].id ?? '' };
  }

  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['the task is in To Do', 'todo', () => undefined],
    ['the task is in Done', 'done', () => undefined],
    ['no Design agent is set', 'planning', () => { designAgentConfig = undefined; }],
    ['the task has no worktree yet', 'planning', () => { fs.mkdirSync(path.join(projectRoot, '.git')); }],
  ])('starts nothing when %s', async (_why, laneRole, arrange) => {
    addTask('task-skip', null, laneRole);
    arrange();
    const { warmDesignAgent } = await freshModule();

    warmDesignAgent(makeContext(), PROJECT_ID, 'task-skip');
    await settle();

    expect(mocks.resolveSpawnCli).not.toHaveBeenCalled();
  });

  it('starts in the worktree once the task has it', async () => {
    addTask('task-worktree', null, 'planning');
    fs.mkdirSync(path.join(projectRoot, '.git'));
    const { warmDesignAgent } = await freshModule();
    const context = makeContext();
    warmDesignAgent(context, PROJECT_ID, 'task-worktree');
    await settle();
    expect(spawnInputs).toHaveLength(0);

    const worktree = path.join(projectRoot, '.kangentic', 'worktrees', '1');
    fs.mkdirSync(worktree, { recursive: true });
    addTask('task-worktree', worktree, 'planning');
    warmDesignAgent(context, PROJECT_ID, 'task-worktree');

    await vi.waitFor(() => expect(spawnInputs).toHaveLength(1));
    expect(spawnInputs[0].cwd).toBe(worktree);
  });

  it('starts nothing while memory is low', async () => {
    addTask('task-low', null, 'planning');
    const { warmDesignAgent } = await freshModule();
    const { workflowMemoryGate } = await import('../../src/main/workflows/workflow-memory-gate');
    vi.spyOn(workflowMemoryGate, 'reading').mockReturnValue({ low: true, freeBytes: 1 });

    warmDesignAgent(makeContext(), PROJECT_ID, 'task-low');
    await settle();

    expect(mocks.resolveSpawnCli).not.toHaveBeenCalled();
  });

  it('is the start a message joins, and the one it finds running after', async () => {
    addTask('task-join', null, 'planning');
    const { warmDesignAgent, designAgentSessionFor } = await freshModule();
    const context = makeContext();

    warmDesignAgent(context, PROJECT_ID, 'task-join');
    const joined = await designAgentSessionFor(context, PROJECT_ID, 'task-join');
    warmDesignAgent(context, PROJECT_ID, 'task-join');
    const found = await designAgentSessionFor(context, PROJECT_ID, 'task-join');

    expect(found).toBe(joined);
    expect(spawnInputs).toHaveLength(1);
  });

  it.each([
    ['its task is closed', () => undefined, 'task closed'],
    ['its task is open', () => isTaskOpen.mockReturnValue(true), null],
    ['its task is open and Settings names no Design agent', () => { isTaskOpen.mockReturnValue(true); designAgentConfig = null; }, 'choice changed'],
    ['it was messaged', (sessionId: string) => message(sessionId), null],
  ])('checks each minute and ends at the second check that agrees, when %s', async (_what, arrange, endsFor) => {
    const { sessionId } = await warm('task-minute');
    arrange(sessionId);
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.advanceTimersByTime(60_000);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);

    expect(kill).toHaveBeenCalledTimes(endsFor ? 1 : 0);
    const reasons = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('ended unused'));
    expect(reasons).toEqual(endsFor ? [expect.stringContaining(`ended unused: ${endsFor}`)] : []);
    logged.mockRestore();
  });

  it('keeps one whose task read as closed at one check and open at the next', async () => {
    await warm('task-handover');

    vi.advanceTimersByTime(60_000);
    isTaskOpen.mockReturnValue(true);
    vi.advanceTimersByTime(60_000);
    isTaskOpen.mockReturnValue(false);
    vi.advanceTimersByTime(60_000);
    expect(kill).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('counts a fresh warm start as a first strike, not the second of the agent it replaced', async () => {
    const { module, context } = await warm('task-rewarm');
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    // The agent is found unwanted once: its task is closed.
    vi.advanceTimersByTime(60_000);
    expect(kill).not.toHaveBeenCalled();

    // Settings now name another agent, so a canvas open replaces the unused one with a fresh start.
    designAgentConfig = { agent: 'codex', permissionMode: null };
    module.warmDesignAgent(context, PROJECT_ID, 'task-rewarm');
    await vi.waitFor(() => expect(spawnInputs).toHaveLength(2));
    await settle();
    kill.mockClear();

    // The fresh agent is found unwanted for the first time: it is kept.
    vi.advanceTimersByTime(60_000);
    expect(kill).not.toHaveBeenCalled();
    // And ended at the second check in a row.
    vi.advanceTimersByTime(60_000);
    expect(kill).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('says an agent that exited as the view opened was unwatched, until a message joins its start', async () => {
    hasAgentLeft.mockResolvedValue(true);
    addTask('task-unwatched');
    addTask('task-joined');
    const { warmDesignAgent, designAgentSessionFor } = await freshModule();
    const context = makeContext();

    warmDesignAgent(context, PROJECT_ID, 'task-unwatched');
    await vi.waitFor(() => expect(noteDesignAgentExitedAtStart).toHaveBeenCalledTimes(1));
    expect(noteDesignAgentExitedAtStart).toHaveBeenLastCalledWith(spawnInputs[0].id, true);

    warmDesignAgent(context, PROJECT_ID, 'task-joined');
    await expect(designAgentSessionFor(context, PROJECT_ID, 'task-joined')).rejects.toMatchObject({ name: 'RefusalError' });
    expect(noteDesignAgentExitedAtStart).toHaveBeenCalledTimes(2);
    expect(noteDesignAgentExitedAtStart).toHaveBeenLastCalledWith(spawnInputs[1].id, false);
  });

  it('leaves one alone whose first message is on its way', async () => {
    const { module, context } = await warm('task-sending');
    await module.designAgentSessionFor(context, PROJECT_ID, 'task-sending');

    vi.advanceTimersByTime(60_000);

    expect(kill).not.toHaveBeenCalled();
  });

  it('starts with every agent slot taken, and is never ended for a session that waits for one', async () => {
    freeSlots = 0;
    waitingForSlot = 1;
    await warm('task-slot');
    isTaskOpen.mockReturnValue(true);

    emit('session-changed', 'sess-other');
    emit('queue-changed', '');

    expect(kill).not.toHaveBeenCalled();
  });

  it('starts again on the agent chosen since, unless it was messaged', async () => {
    const { module, context, sessionId } = await warm('task-changed');
    designAgentConfig = { agent: 'claude', permissionMode: 'acceptEdits' };

    module.warmDesignAgent(context, PROJECT_ID, 'task-changed');
    await vi.waitFor(() => expect(spawnInputs).toHaveLength(2));
    await settle();

    expect(kill).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(spawnInputs[1].permissionMode).toBe('acceptEdits');

    const second = await module.designAgentSessionFor(context, PROJECT_ID, 'task-changed');
    message(second);
    designAgentConfig = { agent: 'claude', permissionMode: null };
    module.warmDesignAgent(context, PROJECT_ID, 'task-changed');
    expect(await module.designAgentSessionFor(context, PROJECT_ID, 'task-changed')).toBe(second);
  });

  // One being replaced is never refused as still starting: it is ended, launch line or not.
  it('replaces an unused one on a send after the choice changed, though its shell has not run its line', async () => {
    const { module, context, sessionId } = await warm('task-changed-pending');
    designAgentConfig = { agent: 'claude', permissionMode: 'acceptEdits' };
    isLaunchLinePending.mockImplementation((asked: string) => asked === sessionId);

    const replacementId = await module.designAgentSessionFor(context, PROJECT_ID, 'task-changed-pending', 'send');

    expect(kill).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(spawnInputs).toHaveLength(2);
    expect(replacementId).toBe(spawnInputs[1].id);
  });
});

describe('the served build (#1495)', () => {
  it('starts the task\'s served build once its Design agent has started, and stops it when the agent ends for good', async () => {
    addTask('task-serve');
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();

    await designAgentSessionFor(context, PROJECT_ID, 'task-serve');
    expect(mocks.ensureDesignServe).toHaveBeenCalledWith(PROJECT_ID, 'task-serve');
    expect(mocks.stopDesignServe).not.toHaveBeenCalled();

    await endDesignAgentFor(context, PROJECT_ID, 'task-serve');
    expect(mocks.stopDesignServe).toHaveBeenCalledWith('task-serve');
  });

  it('asks for the served build again when a running Design agent is handed a message', async () => {
    addTask('task-serve-again');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();
    await designAgentSessionFor(context, PROJECT_ID, 'task-serve-again');
    mocks.ensureDesignServe.mockClear();

    await designAgentSessionFor(context, PROJECT_ID, 'task-serve-again', 'send');

    expect(mocks.ensureDesignServe).toHaveBeenCalledWith(PROJECT_ID, 'task-serve-again');
  });

  it('stops the served build when the task\'s last Design agent session ends, as an idle end does', async () => {
    addTask('task-serve-idle');
    const { designAgentSessionFor, endDesignAgentSession } = await freshModule();
    const context = makeContext();
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-serve-idle') as string;

    await endDesignAgentSession(context, sessionId);

    expect(mocks.stopDesignServe).toHaveBeenCalledWith('task-serve-idle');
  });

  it('keeps the served build while another Design agent of the task still runs', async () => {
    addTask('task-serve-two');
    const { designAgentSessionFor, endDesignAgentSession } = await freshModule();
    const context = makeContext();
    await designAgentSessionFor(context, PROJECT_ID, 'task-serve-two');
    addStaleRow('stale-design-session', 'task-serve-two', 'running');

    await endDesignAgentSession(context, 'stale-design-session');

    expect(mocks.stopDesignServe).not.toHaveBeenCalled();
  });
});

describe('endDesignAgentFor', () => {
  it('kills, awaits the exit of, and removes a started session', async () => {
    addTask('task-end');
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-end');
    kill.mockClear();
    awaitExit.mockClear();
    remove.mockClear();

    await endDesignAgentFor(context, PROJECT_ID, 'task-end');

    expect(kill).toHaveBeenCalledWith(sessionId);
    expect(awaitExit).toHaveBeenCalledWith(sessionId);
    expect(remove).toHaveBeenCalledWith(sessionId);
    expect(sessions.has(sessionId as string)).toBe(false);
  });

  it('keeps the session folder until the agent has exited, then removes it', async () => {
    addTask('task-folder');
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-folder') as string;
    const sessionFolder = path.join(projectRoot, '.kangentic', 'sessions', sessionId);
    expect(fs.existsSync(sessionFolder)).toBe(true);
    let exit: () => void = () => undefined;
    awaitExit.mockReturnValueOnce(new Promise<void>((resolve) => { exit = resolve; }));

    const ended = endDesignAgentFor(context, PROJECT_ID, 'task-folder');
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(sessionId));
    // The agent's SessionEnd hook still writes here while it exits.
    expect(fs.existsSync(sessionFolder)).toBe(true);
    exit();
    await ended;

    expect(fs.existsSync(sessionFolder)).toBe(false);
  });

  it('ends nothing and reads no session list for a task never started in this run', async () => {
    const { endDesignAgentFor } = await freshModule();

    await endDesignAgentFor(makeContext(), PROJECT_ID, 'task-unknown');

    expect(listSessions).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('aborts a start still waiting for the agent input and ends the session it started', async () => {
    addTask('task-abort-input');
    awaitInputReady.mockImplementation(() => new Promise<void>(() => undefined));
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();

    const pending = designAgentSessionFor(context, PROJECT_ID, 'task-abort-input');
    const settled = pending.then(() => 'resolved', (error: unknown) => error);
    await vi.waitFor(() => expect(awaitInputReady).toHaveBeenCalled());
    const startedId = spawnInputs[0].id;

    await endDesignAgentFor(context, PROJECT_ID, 'task-abort-input');

    expect(await settled).toMatchObject({ name: 'RefusalError' });
    expect(kill).toHaveBeenCalledWith(startedId);
    expect(remove).toHaveBeenCalledWith(startedId);
    expect(sessions.has(startedId)).toBe(false);
  });

  it('starts nothing for a send that comes while the end waits on the old agent\'s exit', async () => {
    addTask('task-race');
    const { designAgentSessionFor, endDesignAgentFor, warmDesignAgent } = await freshModule();
    const context = makeContext();
    await designAgentSessionFor(context, PROJECT_ID, 'task-race');
    let exit: () => void = () => undefined;
    awaitExit.mockReturnValueOnce(new Promise<void>((resolve) => { exit = resolve; }));

    const ended = endDesignAgentFor(context, PROJECT_ID, 'task-race');
    await vi.waitFor(() => expect(awaitExit).toHaveBeenCalled());
    const send = designAgentSessionFor(context, PROJECT_ID, 'task-race').then(() => 'resolved', (error: unknown) => error);
    warmDesignAgent(context, PROJECT_ID, 'task-race');
    exit();
    await ended;

    expect(await send).toMatchObject({ name: 'RefusalError', message: 'The task moved on before its Design agent started.' });
    expect(spawnInputs).toHaveLength(1);
    expect(sessions.size).toBe(0);
    // Once the end is over, the task can have one again.
    expect(await designAgentSessionFor(context, PROJECT_ID, 'task-race')).toBe(spawnInputs[1].id);
  });

  it.each([
    ['still running', false],
    ['one that exited and left its shell open', true],
  ])('refuses a send, and hands back no session, when the end begins while it checks %s', async (_what, agentLeft) => {
    addTask('task-end-during-check');
    const { designAgentSessionFor, endDesignAgentFor } = await freshModule();
    const context = makeContext();
    const first = await designAgentSessionFor(context, PROJECT_ID, 'task-end-during-check');
    let answerCheck: (left: boolean) => void = () => undefined;
    hasAgentLeft.mockReturnValueOnce(new Promise<boolean>((resolve) => { answerCheck = resolve; }));

    const send = designAgentSessionFor(context, PROJECT_ID, 'task-end-during-check').then((sessionId) => ({ sessionId }), (error: unknown) => ({ error }));
    await vi.waitFor(() => expect(hasAgentLeft).toHaveBeenCalledWith(first));
    // The end is told to stop the agent while the send still waits on the check.
    const ended = endDesignAgentFor(context, PROJECT_ID, 'task-end-during-check');
    answerCheck(agentLeft);
    await ended;

    const outcome = await send;
    expect(outcome).not.toHaveProperty('sessionId');
    expect(outcome).toMatchObject({ error: { name: 'RefusalError', message: 'The task moved on before its Design agent started.' } });
    expect(spawnInputs).toHaveLength(1);
  });

  it('leaves no session folder behind when a start fails before its spawn', async () => {
    addTask('task-trust-fails');
    mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), ensureTrust: async () => { throw new Error('trust file is read-only'); } });
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-trust-fails')).rejects.toThrow('trust file is read-only');

    expect(spawnInputs).toHaveLength(0);
    expect(fs.readdirSync(path.join(projectRoot, '.kangentic', 'sessions'))).toEqual([]);
  });

});

describe('designAgentIsUp', () => {
  // A send reads this to choose between waiting on the paste and answering "is starting" at once.
  it('counts as up only once it is past its start, not from its spawn', async () => {
    addTask('task-up');
    const { designAgentSessionFor, designAgentIsUp, endDesignAgentFor } = await freshModule();
    const context = makeContext();
    expect(designAgentIsUp(context, 'task-up')).toBe(false);
    let reachInputBox: (ready: boolean) => void = () => undefined;
    awaitInputReady.mockReturnValueOnce(new Promise<boolean>((resolve) => { reachInputBox = resolve; }));

    const started = designAgentSessionFor(context, PROJECT_ID, 'task-up');
    await vi.waitFor(() => expect(awaitInputReady).toHaveBeenCalled());
    // Its session is spawned and running, and it is not yet at its input box.
    expect(spawnInputs).toHaveLength(1);
    expect(designAgentIsUp(context, 'task-up')).toBe(false);

    reachInputBox(true);
    await started;
    expect(designAgentIsUp(context, 'task-up')).toBe(true);

    await endDesignAgentFor(context, PROJECT_ID, 'task-up');
    expect(designAgentIsUp(context, 'task-up')).toBe(false);
  });
});

describe('endDesignAgentsOfProject', () => {
  it('ends only the agents of that project tasks', async () => {
    addTask('task-p1');
    addTask('task-p2');
    const { designAgentSessionFor, endDesignAgentsOfProject } = await freshModule();
    const context = makeContext();
    const firstProjectSession = await designAgentSessionFor(context, 'project-1', 'task-p1');
    const secondProjectSession = await designAgentSessionFor(context, 'project-2', 'task-p2');
    kill.mockClear();

    await endDesignAgentsOfProject(context, 'project-1');

    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(firstProjectSession);
    expect(sessions.has(firstProjectSession as string)).toBe(false);
    expect(sessions.has(secondProjectSession as string)).toBe(true);
  });

  it('stops the project\'s served builds even when no Design agent is recorded for it', async () => {
    const { endDesignAgentsOfProject } = await freshModule();
    mocks.stopDesignServesOfProject.mockClear();

    await endDesignAgentsOfProject(makeContext(), 'project-without-agents');

    expect(mocks.stopDesignServesOfProject).toHaveBeenCalledTimes(1);
    expect(mocks.stopDesignServesOfProject).toHaveBeenCalledWith('project-without-agents');
  });
});

describe('the conversation', () => {
  it('is kept on the task at the first message, not at the start, and follows the id the agent moves to', async () => {
    addTask('task-kept');
    mocks.resolveFreshAgentSessionId.mockResolvedValue({ agentSessionId: 'minted', sessionIdCreation: 'not_asked' });
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);

    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-kept');
    expect(buildCommand.mock.calls[0][0]).toMatchObject({ sessionId: 'minted', resume: false });
    emit('session-changed', sessionId ?? '');
    expect(conversations.has('task-kept')).toBe(false);

    message(sessionId);
    expect(JSON.parse(conversations.get('task-kept') ?? '')).toEqual({ agentName: 'claude', agentSessionId: 'minted', sessionId, cwd: projectRoot, cliTarget: null, accountId: null, lastTurnMs: null });
    emit('session-changed', sessionId ?? '');
    expect(conversationWrites).toBe(1);

    (sessions.get(sessionId ?? '') as Session).agentSessionId = 'moved';
    emit('agent-session-id', sessionId ?? '');
    expect(JSON.parse(conversations.get('task-kept') ?? '')).toMatchObject({ agentSessionId: 'moved' });
  });

  it('is kept for an agent already typed to on the screen that held its start', async () => {
    addTask('task-typed');
    awaitInputReady.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    mocks.resolveFreshAgentSessionId.mockResolvedValue({ agentSessionId: 'minted', sessionIdCreation: 'not_asked' });
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    await expect(designAgentSessionFor(context, PROJECT_ID, 'task-typed')).rejects.toMatchObject({ name: 'RefusalError' });
    message(spawnInputs[0].id as string);
    expect(conversations.has('task-typed')).toBe(false);

    await designAgentSessionFor(context, PROJECT_ID, 'task-typed');

    expect(conversations.has('task-typed')).toBe(true);
  });

  it('is carried on by the next start, which is told nothing again and shows as used', async () => {
    addTask('task-resume');
    keepConversation('task-resume');
    const { designAgentSessionFor } = await freshModule();
    const { DESIGN_AGENT_REMINDER, designAgentBrief } = await import('../../src/main/artifacts/design-agent-prompt');

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-resume');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ sessionId: 'conversation-1', resume: true });
    expect(spawnInputs[0]).toMatchObject({ agentSessionId: 'conversation-1', resuming: true, hasUserInput: true });
    expect(mocks.resolveSpawnAccount).toHaveBeenCalledWith('claude', undefined, 'account-1', { agentSessionId: 'conversation-1', cwd: projectRoot });
    expect(mocks.resolveFreshAgentSessionId).not.toHaveBeenCalled();
    expect(markIdleAuthoritative).toHaveBeenCalledWith(sessionId);
    expect(designAgentBrief(sessionId ?? '')).toBe(DESIGN_AGENT_REMINDER);
  });

  it('keeps how long the last turn took, through the start that carries it on', async () => {
    addTask('task-timed');
    keepConversation('task-timed', { lastTurnMs: 48_000 });
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    const kept = () => (JSON.parse(conversations.get('task-timed') ?? '') as { lastTurnMs: number | null }).lastTurnMs;

    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-timed');
    expect(spawnInputs[0].designAgentLastTurnMs).toBe(48_000);
    // The handover wrote the record again, under the new session.
    expect(conversationWrites).toBe(1);
    expect(kept()).toBe(48_000);

    (sessions.get(sessionId ?? '') as Session).designAgentLastTurnMs = 3_000;
    emit('session-changed', sessionId ?? '');
    expect(kept()).toBe(3_000);
  });

  it.each([
    ['another agent is set', () => keepConversation('task-fresh', { agentName: 'codex', lastTurnMs: 48_000 })],
    ['its CLI runs somewhere else now', () => { keepConversation('task-fresh'); mocks.isSameCliPlace.mockReturnValue(false); }],
    ['its history is gone', () => { keepConversation('task-fresh'); locateSessionHistoryFile.mockResolvedValue(null); }],
    ['the agent cannot resume by id', () => { keepConversation('task-fresh'); mocks.agentGet.mockReturnValue({ ...mocks.agentGet(), supportsCallerSessionId: false }); }],
    ['the record is damaged', () => { conversations.set('task-fresh', '{ not json'); }],
  ])('starts a new one when %s', async (_reason, arrange) => {
    addTask('task-fresh');
    arrange();
    const { designAgentSessionFor } = await freshModule();

    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-fresh');

    expect(buildCommand.mock.calls[0][0]).not.toMatchObject({ resume: true });
    expect(spawnInputs[0].resuming).toBeUndefined();
    expect(spawnInputs[0].hasUserInput).toBeUndefined();
    expect(spawnInputs[0].designAgentLastTurnMs).toBeUndefined();
    expect(markIdleAuthoritative).not.toHaveBeenCalled();
  });

  it('is carried on when the lookup throws, and the failure is reported', async () => {
    addTask('task-lookup');
    keepConversation('task-lookup');
    locateSessionHistoryFile.mockRejectedValue(new Error('EACCES'));
    const { designAgentSessionFor } = await freshModule();

    await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-lookup');

    expect(buildCommand.mock.calls[0][0]).toMatchObject({ resume: true });
    expect(mocks.reportHandled).toHaveBeenCalledTimes(1);
  });

  // The report is how we hear that an agent's resume by id stopped working, since the fresh start hides it.
  it.each([
    ['its shell shows the refusal', 'no_conversation', () => { getRawScrollback.mockResolvedValueOnce('No conversation found with session ID: conversation-1'); }],
    ['it exited', 'exited', () => { awaitAgentReady.mockImplementationOnce(async (sessionId: string) => { (sessions.get(sessionId) as Session).status = 'exited'; return false; }); }],
  ])('is dropped for a new one, once, when its resume failed because %s', async (_reason, cause, arrange) => {
    addTask('task-dead');
    keepConversation('task-dead');
    mocks.reportResumeRejected.mockClear();
    arrange();
    const { designAgentSessionFor } = await freshModule();

    const sessionId = await designAgentSessionFor(makeContext(), PROJECT_ID, 'task-dead');

    expect(spawnInputs).toHaveLength(2);
    expect(buildCommand.mock.calls[0][0]).toMatchObject({ resume: true });
    expect(buildCommand.mock.calls[1][0]).not.toMatchObject({ resume: true });
    expect(sessionId).toBe(spawnInputs[1].id);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(spawnInputs[0].id);
    expect(conversations.has('task-dead')).toBe(false);
    expect(mocks.reportResumeRejected.mock.calls).toEqual([[{ agent: 'claude', cause, place: 'local' }]]);
  });

  it('is kept when the resumed agent waits on a screen of its own', async () => {
    addTask('task-signin');
    keepConversation('task-signin');
    awaitInputReady.mockResolvedValue(false);
    const { designAgentSessionFor } = await freshModule();

    await expect(designAgentSessionFor(makeContext(), PROJECT_ID, 'task-signin')).rejects.toMatchObject({ message: expect.stringContaining('waiting for an answer') });

    expect(spawnInputs).toHaveLength(1);
    expect(kill).not.toHaveBeenCalled();
    expect(conversations.has('task-signin')).toBe(true);
  });

  it.each([
    ['ends', () => undefined, true],
    ['stays up while its task is open', () => isTaskOpen.mockReturnValue(true), false],
    ['stays up while it works', (sessionId: string) => { activity[sessionId] = 'thinking'; }, false],
    ['stays up over text being typed', () => getPendingDraft.mockReturnValue('make it'), false],
    ['stays up while a background job runs', () => getOpenWork.mockReturnValue({ backgroundShells: [{}], toolCalls: [] }), false],
  ])('outlives an idle pause, in which its agent %s', async (_what, arrange, ends) => {
    addTask('task-idle');
    mocks.resolveFreshAgentSessionId.mockResolvedValue({ agentSessionId: 'minted', sessionIdCreation: 'not_asked' });
    const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-idle') ?? '';
    message(sessionId);
    activity[sessionId] = 'idle';
    arrange(sessionId);

    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    emit('idle-timeout', sessionId);
    const endings = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('ended idle: idle timeout'));
    logged.mockRestore();

    expect(kill).toHaveBeenCalledTimes(ends ? 1 : 0);
    // The line a later "it went away" report is read against.
    expect(endings).toHaveLength(ends ? 1 : 0);
    expect(conversations.has('task-idle')).toBe(true);
  });

  // A closed task holds no Design agent once its turn is over, whatever the idle timeout says.
  it.each([
    ['ends', () => undefined, true],
    ['stays up while its task is open', () => isTaskOpen.mockReturnValue(true), false],
    ['stays up while it works', (sessionId: string) => { activity[sessionId] = 'thinking'; }, false],
    ['stays up at a permission prompt, for the owner to answer', (sessionId: string) => { activity[sessionId] = 'permission'; }, false],
    ['stays up over text being typed', () => getPendingDraft.mockReturnValue('make it'), false],
    ['stays up while a background job runs', () => getOpenWork.mockReturnValue({ backgroundShells: [{}], toolCalls: [] }), false],
  ])('is kept through the minute check after its task closes, at which its agent %s', async (_what, arrange, ends) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      addTask('task-closed');
      mocks.resolveFreshAgentSessionId.mockResolvedValue({ agentSessionId: 'minted', sessionIdCreation: 'not_asked' });
      const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
      const context = makeContext();
      registerDesignAgentLifecycle(context);
      const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-closed') ?? '';
      message(sessionId);
      activity[sessionId] = 'idle';
      arrange(sessionId);

      vi.advanceTimersByTime(60_000);

      expect(kill).toHaveBeenCalledTimes(ends ? 1 : 0);
      expect(conversations.has('task-closed')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a messaged one whose conversation could not be kept, since ending it would lose that', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      addTask('task-unkept');
      const { designAgentSessionFor, registerDesignAgentLifecycle } = await freshModule();
      const context = makeContext();
      registerDesignAgentLifecycle(context);
      const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-unkept') ?? '';
      message(sessionId);
      activity[sessionId] = 'idle';

      vi.advanceTimersByTime(60_000);

      expect(conversations.has('task-unkept')).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is carried on only once the agent before it has exited', async () => {
    addTask('task-exiting');
    keepConversation('task-exiting');
    const { designAgentSessionFor, endDesignAgentSession } = await freshModule();
    const context = makeContext();
    const first = await designAgentSessionFor(context, PROJECT_ID, 'task-exiting') ?? '';
    let exit: () => void = () => undefined;
    awaitExit.mockReturnValueOnce(new Promise<void>((resolve) => { exit = resolve; }));
    const ended = endDesignAgentSession(context, first);

    const second = designAgentSessionFor(context, PROJECT_ID, 'task-exiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawnInputs).toHaveLength(1);

    exit();
    await Promise.all([ended, second]);
    expect(spawnInputs).toHaveLength(2);
  });

  it('is carried on on a host only once the agent a quit left there has ended', async () => {
    addTask('task-host');
    keepConversation('task-host');
    const { designAgentSessionFor } = await freshModule();
    const context = makeContext();
    const endSessionsLeftRunning = vi.fn(async () => { expect(spawnInputs).toHaveLength(0); return 1; });
    Object.assign(context, {
      projectRepo: { getById: () => ({ id: PROJECT_ID, path: projectRoot, remote: { hostId: 'host-a' } }) },
      remoteHosting: { hostService: { endSessionsLeftRunning } },
    });

    await designAgentSessionFor(context, PROJECT_ID, 'task-host');

    expect(endSessionsLeftRunning).toHaveBeenCalledWith('host-a', new Set([PROJECT_ID]), { onlySessionIds: new Set(['session-1']) });
    expect(spawnInputs).toHaveLength(1);
  });

  it('is kept when its agent only ends, and forgotten at the task end, in a run that never started one too', async () => {
    addTask('task-over');
    addTask('task-earlier-run');
    keepConversation('task-earlier-run');
    mocks.resolveFreshAgentSessionId.mockResolvedValue({ agentSessionId: 'minted', sessionIdCreation: 'not_asked' });
    const { designAgentSessionFor, endDesignAgentFor, endDesignAgentsOfProject, registerDesignAgentLifecycle } = await freshModule();
    const context = makeContext();
    registerDesignAgentLifecycle(context);
    // The real kill announces the dying row once more.
    kill.mockImplementation((sessionId: string) => emit('session-changed', sessionId));

    message(await designAgentSessionFor(context, PROJECT_ID, 'task-over'));
    await endDesignAgentsOfProject(context, PROJECT_ID);
    expect(conversations.has('task-over')).toBe(true);

    message(await designAgentSessionFor(context, PROJECT_ID, 'task-over'));
    await endDesignAgentFor(context, PROJECT_ID, 'task-over');
    await endDesignAgentFor(context, PROJECT_ID, 'task-earlier-run');
    expect(conversations.size).toBe(0);
  });
});

describe('the gateway reads', () => {
  it('says a Design agent is starting only while its start is in progress', async () => {
    addTask('task-starting');
    let release!: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolve) => { release = resolve; });
    awaitAgentReady.mockReturnValue(ready);
    awaitInputReady.mockReturnValue(ready);
    const { designAgentSessionFor, designAgentStarting } = await freshModule();
    expect(designAgentStarting('task-starting')).toBe(false);

    const start = designAgentSessionFor(makeContext(), PROJECT_ID, 'task-starting');
    await vi.waitFor(() => expect(designAgentStarting('task-starting')).toBe(true));
    expect(designAgentStarting('task-other')).toBe(false);

    release(true);
    await start;
    expect(designAgentStarting('task-starting')).toBe(false);
  });

  it('answers the live Design agent session of the task, and null for none, an ended one, or another task', async () => {
    addTask('task-live');
    const { designAgentSessionFor, liveDesignAgentSessionId } = await freshModule();
    const context = makeContext();
    expect(liveDesignAgentSessionId(context, 'task-live')).toBeNull();

    const sessionId = await designAgentSessionFor(context, PROJECT_ID, 'task-live');
    expect(sessionId).not.toBeNull();
    expect(liveDesignAgentSessionId(context, 'task-live')).toBe(sessionId);
    // The agent that runs for one task is not another task's.
    expect(liveDesignAgentSessionId(context, 'task-unrelated')).toBeNull();

    sessions.get(sessionId ?? '')!.status = 'exited';
    expect(liveDesignAgentSessionId(context, 'task-live')).toBeNull();
  });
});
