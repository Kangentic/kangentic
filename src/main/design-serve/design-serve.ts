/**
 * The served build a task's Design agent captures from (#1495). A project may
 * name a serve command in kangentic.json (`serve: { command, url }`, with
 * `{{port}}` in both). When a task's Design agent starts, Kangentic runs that
 * command in the task's worktree on a port the dev-port ledger reserves for the
 * task and waits for the port to listen. It opens no browser itself: the Design
 * agent's first `kangentic_artifact_kit` opens the URL in the Designer's own
 * hidden page (#1517, `browser/design-browser.ts`), never in the task's Browser
 * pane, and captures the real page there.
 *
 * The command runs in a hidden session shaped like a shell pane
 * (`shell-pane-service.ts`): a transient PTY of the user's shell, in the pty host
 * or on the project's SSH host, with the command typed in and an `exit` after it
 * so the session ends with the command's own exit code. Its `shellFor` owner is a
 * made-up id that names no task, so no shell-pane lookup of the task (Show shell,
 * `removeByTaskId`) ever finds it, and it is a shell pane to the activity engine:
 * it takes no agent slot and is never tracked for activity, so it never reads
 * the task as working or holds an On agent turn end automation. Its processes
 * carry the task's `KANGENTIC_TASK_ID`, so the task's reap stops what it leaves.
 *
 * It stops when the task leaves the column it started in, when the Design agent
 * ends, and at quit (`killAll` ends the PTY; nothing restores it). A failed start
 * is known at once: an exit before the port listens marks the build failed with
 * its code and last output, and the next brief says so. A server that stops or
 * dies takes a Designer page that showed it with it (`closeBrowser`), since that
 * page is on a port that now serves nothing, or soon another build. A Designer
 * page on any other site stays: a serve command that fails seconds into a turn
 * must not close what the Designer is reading.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { v4 as uuidv4 } from 'uuid';
import type { IpcContext } from '../ipc/ipc-context';
import type { BoardServeConfig, SpawnRemote, SpawnSessionInput } from '../../shared/types';
import { createChokepointReporter } from '../analytics/handled-report';
import { getProjectRepos, resolveProjectContext } from '../ipc/helpers/project-repos';
import { interpolateTemplate } from '../agent/shared/template-utils';
import { getDevPortsForTask, releaseDevPortForTask, reserveDevPorts } from '../dev-ports/dev-port-allocator';
import { getPortForwardPlan } from '../remote/port-forward-plan';
import { hostAccessFor } from '../remote/host-transfer';
import { resolveShellRemote } from '../remote/remote-launch';
import { runGitCommand } from '../git/git-client';
import { closeDesignBrowserOnServer } from '../browser/design-browser';
import { stripAnsiEscapes } from '../../shared/terminal/ansi-strip';
import { isCmdShell, isFishShell, isNushellShell, isPowerShellShell } from '../../shared/utils/shell-quote';

/** The dev-port ledger key a task's served build leases under, apart from the task's own ports. */
export const serveLedgerKey = (taskId: string): string => `design-serve:${taskId}`;

export const designServeReporter = createChokepointReporter('design_serve');

export interface ServedBuild {
  taskId: string;
  url: string;
  port: number;
  /**
   * The design kit folder key for every capture from this server: `<sha7>` for a
   * clean worktree, `<sha7>-<diffhash8>` for a dirty one (8 hex of sha256 over
   * `git diff HEAD` output plus the sorted untracked file list), computed ONCE
   * when the server starts.
   */
  buildKey: string;
  /** The full 40-character commit the worktree was on when the server started. */
  commit: string;
  dirty: boolean;
  /** UTC ISO. */
  startedAt: string;
  /**
   * A `failed` build serves no page, and before it read the worktree its
   * `buildKey` and `commit` are '' (and with no free port its `url` still holds
   * `{{port}}`), so a reader checks the state first.
   */
  state: 'starting' | 'ready' | 'failed';
  /**
   * Why it failed: the command's exit code (null when it never ran or never
   * exited), its last ~20 lines, and whether it had served the page before it
   * stopped.
   */
  failure?: { exitCode: number | null; outputTail: string; afterReady: boolean };
}

/** How long a serve command has to start listening before it is given up on. */
export const SERVE_LISTEN_TIMEOUT_MS = 5 * 60_000;
/** How often the port is asked whether it listens. */
export const SERVE_LISTEN_POLL_MS = 1000;
/** How many lines of the command's output a failure keeps. */
export const SERVE_OUTPUT_TAIL_LINES = 20;

/** Everything a start needs to know about the task, or null when it gets no server. */
export interface ServeTarget {
  projectId: string;
  projectPath: string;
  taskId: string;
  /** The column the task is in now, the one whose exit stops the server. */
  swimlaneId: string;
  /** Where the command runs: the task's worktree, else the project folder. */
  cwd: string;
  serve: BoardServeConfig;
}

export interface WorktreeBuild {
  commit: string;
  dirty: boolean;
  /** 8 hex characters for a dirty worktree, null for a clean one. */
  diffHash: string | null;
}

/** The seams a start goes through, so the lifecycle runs in a unit test with fakes. */
export interface DesignServeDeps {
  /** The project's serve command, or null when its board config names none. */
  serveFor(projectPath: string): BoardServeConfig | null;
  /** The task's place, or null when the task is gone, its project is not open, or it sits in To Do or Done. */
  target(projectId: string, taskId: string): ServeTarget | null;
  /** A port for the task's server, or null when the range has none free. */
  reservePort(projectId: string, taskId: string): Promise<number | null>;
  /** Give back the port a stopped server held. */
  releasePort(taskId: string): void;
  /** The worktree's commit and whether it differs from it. Throws when git cannot say. */
  readBuild(cwd: string): Promise<WorktreeBuild>;
  /** The shell the session will run in, and the host it runs on for a remote project. */
  shellFor(projectPath: string, cwd: string): Promise<{ shellName: string; remote: SpawnRemote | null }>;
  spawn(input: SpawnSessionInput): Promise<void>;
  /** Start receiving the session's raw output (`noteServeOutput`); returns the release. */
  subscribeOutput(sessionId: string): () => void;
  endSession(sessionId: string): Promise<void>;
  /** Whether a server listens on the port where the Designer's page will reach it. */
  isListening(projectId: string, port: number): Promise<boolean>;
  /** The server at `servedUrl` is gone: close the Design agent's hidden page if it showed it, and forget an address on it. Never throws. */
  closeBrowser(taskId: string, servedUrl: string): void;
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

interface ServeRecord {
  build: ServedBuild;
  projectId: string;
  projectPath: string;
  /** The column the server started in. */
  swimlaneId: string;
  sessionId: string | null;
  releaseOutput: (() => void) | null;
  outputLines: string[];
  /** Output after the last newline, kept until its line ends. */
  partialLine: string;
  stopped: boolean;
}

/** Each task's served build, while it has one. */
const records = new Map<string, ServeRecord>();
/** The serve session's id back to its task, for the exit and output listeners. */
const taskOfSession = new Map<string, string>();
/** Starts still running: reading the port and build, spawning, or waiting for the port to listen. */
const startsInFlight = new Map<string, Promise<void>>();
/** Each start's signal that it published its record, or ended without one. */
const publishSignals = new Map<string, { published: Promise<void>; markPublished: () => void }>();
/** The column a start in flight read for its task, which a move compares before the record exists. */
const startLaneOf = new Map<string, string>();
/** Stops still ending a session, so a second stop of the task waits for the same end. */
const stopsInFlight = new Map<string, Promise<void>>();
/** Starts a stop arrived for before they published a record: they start nothing. */
const cancelledStarts = new Set<string>();
/** The most a line with no newline yet keeps: a server streaming one long line holds no more. */
const MAX_PARTIAL_LINE_CHARS = 4096;

let deps: DesignServeDeps | null = null;

/** The task's current served build, a failed one included, or null. */
export function servedBuildFor(taskId: string): ServedBuild | null {
  return records.get(taskId)?.build ?? null;
}

/** Every task's build that serves, or is starting to serve, a page: failed ones are left out. */
export function servedBuilds(): readonly ServedBuild[] {
  return [...records.values()].map((record) => record.build).filter((build) => build.state !== 'failed');
}

/** True when the project's board config names a serve command. */
export function hasServeCommand(projectPath: string): boolean {
  if (!deps) return false;
  try {
    return deps.serveFor(projectPath) !== null;
  } catch (error) {
    designServeReporter.report(error, { tags: { stage: 'read_config' } });
    return false;
  }
}

/** `{{port}}` filled in. Any other `{{...}}` stays as written. */
export function fillServeTemplate(text: string, port: number): string {
  return interpolateTemplate(text, { port: String(port) });
}

/**
 * The command as typed into the session's shell, with an `exit` after it, so the
 * shell (and the session) ends with the command's own exit code when it stops.
 * A PowerShell command that ran no program has no exit code, and reads as 1.
 */
export function wrapServeCommand(command: string, shellName: string): string {
  if (isNushellShell(shellName)) return `${command}; exit $env.LAST_EXIT_CODE`;
  if (isFishShell(shellName)) return `${command}; exit $status`;
  // Cleared first, so a code a profile's native command left behind never reads as the serve command's.
  if (isPowerShellShell(shellName)) return `$global:LASTEXITCODE = $null; ${command}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }`;
  if (isCmdShell(shellName)) return `${command} & exit`;
  return `${command}; exit $?`;
}

/**
 * The serve session's spawn input. Shaped like a shell pane's so the session
 * manager treats it as one: `shellFor` makes it take no agent slot and keeps the
 * activity engine off it, and its owner and task ids are made up so it never
 * stands in for the task's agent or the task's own shell pane.
 */
export function serveSpawnInput(input: {
  sessionId: string;
  projectId: string;
  taskId: string;
  cwd: string;
  command: string;
  remote: SpawnRemote | null;
}): SpawnSessionInput {
  return {
    id: input.sessionId,
    taskId: uuidv4(),
    projectId: input.projectId,
    command: input.command,
    cwd: input.cwd,
    startPath: 'shell_pane',
    transient: true,
    shellFor: { kind: 'task', taskId: uuidv4() },
    processTag: input.taskId,
    exitSequence: [],
    ...(input.remote ? { remote: input.remote } : {}),
  };
}

/** The design kit folder key for a build. */
export function buildKeyOf(build: WorktreeBuild): string {
  const short = build.commit.slice(0, 7);
  return build.dirty && build.diffHash ? `${short}-${build.diffHash}` : short;
}

/** 8 hex of sha256 over the diff output and the sorted untracked file list. */
export function diffHashOf(diffOutput: string, untrackedFiles: readonly string[]): string {
  const sorted = [...untrackedFiles].sort();
  return crypto.createHash('sha256').update(diffOutput).update('\0').update(sorted.join('\n')).digest('hex').slice(0, 8);
}

/**
 * Start the task's served build if its project names a serve command and it has
 * none, or has only a failed one: after a fix to the command, the next message to
 * the Design agent runs it again. Never throws: a failure becomes the build's
 * `failed` state or a report.
 */
export function ensureDesignServe(projectId: string, taskId: string): Promise<void> {
  if (!deps) return Promise.resolve();
  const inFlight = startsInFlight.get(taskId);
  if (inFlight) return inFlight;
  const existing = records.get(taskId);
  if (existing && existing.build.state !== 'failed') return Promise.resolve();
  const serveDeps = deps;
  let markPublished: () => void = () => undefined;
  const published = new Promise<void>((resolve) => { markPublished = resolve; });
  publishSignals.set(taskId, { published, markPublished });
  const start = (async () => {
    if (existing) await stopDesignServe(taskId);
    // A stop that arrived while the failed build was being cleared cancels this start too.
    if (cancelledStarts.has(taskId)) return;
    await startServe(serveDeps, projectId, taskId);
  })().catch((error: unknown) => {
    designServeReporter.report(error, { tags: { stage: 'start' } });
  }).finally(() => {
    markPublished();
    if (publishSignals.get(taskId)?.published === published) publishSignals.delete(taskId);
    if (startsInFlight.get(taskId) === start) {
      startsInFlight.delete(taskId);
      cancelledStarts.delete(taskId);
      startLaneOf.delete(taskId);
    }
  });
  startsInFlight.set(taskId, start);
  return start;
}

function publishRecord(taskId: string, record: ServeRecord): void {
  records.set(taskId, record);
  publishSignals.get(taskId)?.markPublished();
}

async function startServe(serveDeps: DesignServeDeps, projectId: string, taskId: string): Promise<void> {
  const target = serveDeps.target(projectId, taskId);
  if (!target) return;
  startLaneOf.set(taskId, target.swimlaneId);
  const port = await serveDeps.reservePort(projectId, taskId);
  if (cancelledStarts.has(taskId)) {
    // No record holds the port yet, so the stop that cancelled this start cannot give it back.
    if (port !== null) serveDeps.releasePort(taskId);
    return;
  }
  const url = port === null ? target.serve.url : fillServeTemplate(target.serve.url, port);
  const startedAt = new Date(serveDeps.now()).toISOString();
  if (port === null) {
    publishFailed(target, { taskId, url, port: 0, buildKey: '', commit: '', dirty: false, startedAt }, 'No port in the dev-port range was free for the serve command.');
    return;
  }

  let build: WorktreeBuild;
  try {
    build = await serveDeps.readBuild(target.cwd);
  } catch (error) {
    // report-ok: git refusing in the worktree (no commit yet, a host out of reach) is the project's state, not a defect, and the build says why
    publishFailed(target, { taskId, url, port, buildKey: '', commit: '', dirty: false, startedAt }, `git could not read the worktree's commit: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (cancelledStarts.has(taskId)) {
    serveDeps.releasePort(taskId);
    return;
  }
  const sessionId = uuidv4();
  const record: ServeRecord = {
    build: { taskId, url, port, buildKey: buildKeyOf(build), commit: build.commit, dirty: build.dirty, startedAt, state: 'starting' },
    projectId,
    projectPath: target.projectPath,
    swimlaneId: target.swimlaneId,
    sessionId,
    releaseOutput: null,
    outputLines: [],
    partialLine: '',
    stopped: false,
  };
  taskOfSession.set(sessionId, taskId);
  publishRecord(taskId, record);
  // Before the spawn, so the first line of a command that fails at once is kept.
  record.releaseOutput = serveDeps.subscribeOutput(sessionId);

  try {
    const { shellName, remote } = await serveDeps.shellFor(target.projectPath, target.cwd);
    if (record.stopped) return;
    const command = wrapServeCommand(fillServeTemplate(target.serve.command, port), shellName);
    await serveDeps.spawn(serveSpawnInput({ sessionId, projectId, taskId, cwd: target.cwd, command, remote }));
  } catch (error) {
    designServeReporter.report(error, { tags: { stage: 'spawn' } });
    markFailed(record, null, 'The serve command could not be started.');
    // A spawn that failed after its PTY started leaves a shell nothing else ends.
    forgetSession(record);
    await endServeSession(serveDeps, sessionId);
    return;
  }
  if (record.stopped) {
    await endServeSession(serveDeps, sessionId);
    return;
  }
  await waitForListen(serveDeps, record);
}

async function waitForListen(serveDeps: DesignServeDeps, record: ServeRecord): Promise<void> {
  const deadline = serveDeps.now() + SERVE_LISTEN_TIMEOUT_MS;
  while (!record.stopped && record.build.state === 'starting') {
    if (await serveDeps.isListening(record.projectId, record.build.port)) {
      if (record.stopped || record.build.state !== 'starting') return;
      // No browser is opened here: the Designer's first capture opens its own hidden page on the URL.
      record.build = { ...record.build, state: 'ready' };
      return;
    }
    if (serveDeps.now() >= deadline) {
      markFailed(record, null, `The serve command did not listen on port ${record.build.port} within ${SERVE_LISTEN_TIMEOUT_MS / 60_000} minutes.`);
      const sessionId = record.sessionId;
      forgetSession(record);
      if (sessionId) await endServeSession(serveDeps, sessionId);
      return;
    }
    await serveDeps.sleep(SERVE_LISTEN_POLL_MS);
  }
}

function publishFailed(target: ServeTarget, build: Omit<ServedBuild, 'state'>, reason: string): void {
  publishRecord(target.taskId, {
    build: { ...build, state: 'failed', failure: { exitCode: null, outputTail: reason, afterReady: false } },
    projectId: target.projectId,
    projectPath: target.projectPath,
    swimlaneId: target.swimlaneId,
    sessionId: null,
    releaseOutput: null,
    outputLines: [],
    partialLine: '',
    stopped: false,
  });
}

function outputTailOf(record: ServeRecord): string {
  const lines = record.partialLine.trim() === '' ? record.outputLines : [...record.outputLines, record.partialLine];
  return lines.slice(-SERVE_OUTPUT_TAIL_LINES).join('\n');
}

function markFailed(record: ServeRecord, exitCode: number | null, fallbackReason: string): void {
  const tail = outputTailOf(record);
  const afterReady = record.build.state === 'ready';
  record.build = { ...record.build, state: 'failed', failure: { exitCode, outputTail: tail === '' ? fallbackReason : tail, afterReady } };
}

function forgetSession(record: ServeRecord): void {
  record.releaseOutput?.();
  record.releaseOutput = null;
  if (record.sessionId) taskOfSession.delete(record.sessionId);
  record.sessionId = null;
}

async function endServeSession(serveDeps: DesignServeDeps, sessionId: string): Promise<void> {
  try {
    await serveDeps.endSession(sessionId);
  } catch (error) {
    designServeReporter.report(error, { tags: { stage: 'stop' } });
  }
}

/** The serve session's raw output. Keeps the last lines, escapes stripped. */
export function noteServeOutput(sessionId: string, data: string): void {
  const taskId = taskOfSession.get(sessionId);
  const record = taskId ? records.get(taskId) : undefined;
  if (!record) return;
  const text = record.partialLine + stripAnsiEscapes(data).replace(/\r\n?/g, '\n');
  const parts = text.split('\n');
  record.partialLine = (parts.pop() ?? '').slice(-MAX_PARTIAL_LINE_CHARS);
  for (const line of parts) {
    if (line.trim() === '') continue;
    record.outputLines.push(line.trimEnd());
  }
  if (record.outputLines.length > SERVE_OUTPUT_TAIL_LINES) record.outputLines.splice(0, record.outputLines.length - SERVE_OUTPUT_TAIL_LINES);
}

/**
 * The serve session ended on its own: the command exited, or its shell did. Before
 * the port listened that is a failed start, known now rather than at the timeout.
 * After, the server is gone, and the build says so too.
 */
export function noteServeExit(sessionId: string, exitCode: number | null): void {
  const taskId = taskOfSession.get(sessionId);
  const record = taskId ? records.get(taskId) : undefined;
  if (!taskId || !record || record.stopped) return;
  markFailed(record, exitCode, 'The serve command exited with no output.');
  forgetSession(record);
  // A Designer page on this server shows a dead page now, and the next start may take another port.
  deps?.closeBrowser(taskId, record.build.url);
}

/**
 * Stop the task's served build, if it has one. Resolves once its session has
 * ended, for every caller: a second stop while the first is ending its session
 * (a move into Done fires one, and its Design agent's end another) waits for the
 * same end, so nothing reaps or removes the worktree under a shell still exiting.
 */
export function stopDesignServe(taskId: string): Promise<void> {
  // A start that began while an earlier stop was still ending its session is cancelled by this stop too.
  if (startsInFlight.has(taskId)) cancelledStarts.add(taskId);
  const running = stopsInFlight.get(taskId);
  if (running) return running;
  const stop = stopServeNow(taskId).finally(() => {
    if (stopsInFlight.get(taskId) === stop) stopsInFlight.delete(taskId);
  });
  stopsInFlight.set(taskId, stop);
  return stop;
}

async function stopServeNow(taskId: string): Promise<void> {
  // A start still reading its port or build starts nothing once it reads this; a later step's record is stopped below.
  const inFlight = startsInFlight.get(taskId);
  if (inFlight) cancelledStarts.add(taskId);
  const record = records.get(taskId);
  if (record) {
    record.stopped = true;
    records.delete(taskId);
    // Before the session ends, so a Designer page never outlives the server it shows.
    deps?.closeBrowser(taskId, record.build.url);
    const sessionId = record.sessionId;
    forgetSession(record);
    if (sessionId && deps) await endServeSession(deps, sessionId);
  }
  // A start still spawning ends the session it made once it sees the stop, so wait for it first.
  if (inFlight) {
    await inFlight;
    if (records.has(taskId)) await stopServeNow(taskId);
  }
  // Only once the session ended, so no other task is handed a port the server still binds.
  if (record) deps?.releasePort(taskId);
}

/** The task moved: stop its server when it left the column the server started in, or a start is starting in. */
export async function stopDesignServeIfLeftColumn(taskId: string, swimlaneId: string): Promise<void> {
  const startedIn = records.get(taskId)?.swimlaneId ?? startLaneOf.get(taskId);
  if (startedIn !== undefined && startedIn !== swimlaneId) await stopDesignServe(taskId);
}

/** Every served build of a project, stopped (a project hidden, deleted or moved). */
export async function stopDesignServesOfProject(projectId: string): Promise<void> {
  const taskIds = [...records.values()].filter((record) => record.projectId === projectId).map((record) => record.build.taskId);
  await Promise.all(taskIds.map((taskId) => stopDesignServe(taskId)));
}

/**
 * The line a Design agent's brief carries about the served build: where the page
 * is, why there is none, or that the project names no serve command. Null with no
 * project.
 */
export async function designServeLineFor(projectPath: string | null | undefined, taskId: string): Promise<string | null> {
  // Not wired (a process with no IPC context) says nothing, rather than that the project names no command.
  if (!projectPath || !deps) return null;
  // A start reads a port and the worktree's commit before it has a build; that is quick, and the
  // line needs it. Only that part is waited for, never the listen after it.
  const signal = publishSignals.get(taskId);
  if (signal && !records.has(taskId)) await signal.published;
  const build = servedBuildFor(taskId);
  if (build) return serveLineOf(build);
  if (!hasServeCommand(projectPath)) return NO_SERVE_LINE;
  return null;
}

/** Lines for a brief's about block, joined, or null when none has text. */
export function joinDesignLines(...lines: ReadonlyArray<string | null>): string | null {
  const present = lines.filter((line): line is string => line !== null && line !== '');
  return present.length === 0 ? null : present.join('\n');
}

export const NO_SERVE_LINE = 'This project names no serve command, so Kangentic serves no page to capture. '
  + 'Draw Current from a screenshot of the app, added with kangentic_artifact_original and path, and the options as wireframes beside it.';

const FAILED_ADVICE = 'Fix the command in kangentic.json, or draw Current from a screenshot of the app, added with kangentic_artifact_original and path.';

/** The brief's line for one served build. */
function serveLineOf(build: ServedBuild): string {
  if (build.state === 'failed') {
    const tail = build.failure?.outputTail ?? '';
    const exitCode = build.failure?.exitCode ?? null;
    const ran = 'Kangentic ran the project\'s serve command for this task\'s worktree, and it';
    const opening = build.failure?.afterReady
      ? `${ran} served ${build.url}, then exited${exitCode === null ? '' : ` with code ${exitCode}`}, so the page is gone. The next message to you starts it again.`
      : exitCode === null
        ? `${ran} did not serve ${build.url}.`
        : `${ran} exited with code ${exitCode} before it served ${build.url}.`;
    return `${opening} Its last output:\n${tail}\n${FAILED_ADVICE}`;
  }
  const serving = `Kangentic serves this task's worktree at ${build.url} with the project's serve command. `
    + 'kangentic_artifact_kit opens it in your browser, a hidden page of your own, and captures the page it shows.';
  return build.state === 'starting'
    ? `${serving} It is still starting: when kangentic_artifact_kit says so, call it again in a moment.`
    : serving;
}

/** Replace the seams (tests), or clear them. Clearing forgets every build. */
export function setDesignServeDeps(next: DesignServeDeps | null): void {
  deps = next;
  if (!next) forgetDesignServes();
}

/** Forget every build without ending a session: the quit's `killAll` ends them. */
function forgetDesignServes(): void {
  for (const record of records.values()) {
    record.stopped = true;
    forgetSession(record);
  }
  for (const signal of publishSignals.values()) signal.markPublished();
  records.clear();
  taskOfSession.clear();
  startsInFlight.clear();
  publishSignals.clear();
  startLaneOf.clear();
  stopsInFlight.clear();
  cancelledStarts.clear();
}

/** Whether something accepts a connection on this computer's loopback at the port. */
function acceptsConnection(port: number): Promise<boolean> {
  const tryHost = (host: string): Promise<boolean> => new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const finish = (listening: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  return tryHost('127.0.0.1').then((listening) => listening || tryHost('::1'));
}

/** The seams, from the app's context. */
export function designServeDepsFrom(context: IpcContext): DesignServeDeps {
  const hostOf = (projectId: string): string | null => getPortForwardPlan()?.hostOfProject(projectId) ?? null;
  const serveFor = (projectPath: string): BoardServeConfig | null => context.boardConfigManager.getServeForPath(projectPath);
  return {
    serveFor,
    target(projectId, taskId) {
      const { projectPath } = resolveProjectContext(context, projectId);
      if (!projectPath) return null;
      const serve = serveFor(projectPath);
      if (!serve) return null;
      const repos = getProjectRepos(context, projectId);
      const task = repos.tasks.getById(taskId);
      if (!task) return null;
      const laneRole = repos.swimlanes.getById(task.swimlane_id)?.role;
      if (laneRole === 'todo' || laneRole === 'done') return null;
      // A remote task's worktree folder here is a stand-in that only the host can prove absent (ssh-remote.md).
      const remote = context.projectRepo.getById(projectId)?.remote != null;
      const worktreePath = task.worktree_path;
      const cwd = worktreePath && (remote || fs.existsSync(worktreePath)) ? worktreePath : projectPath;
      return { projectId, projectPath, taskId, swimlaneId: task.swimlane_id, cwd, serve };
    },
    async reservePort(projectId, taskId) {
      // Leased under a key of its own, never the task's id, so the task's own `{{port}}` never
      // resolves to the port its Design agent's server holds, and a stop frees exactly this one.
      const ledgerKey = serveLedgerKey(taskId);
      const held = getDevPortsForTask(ledgerKey);
      const hostId = hostOf(projectId);
      const devServer = context.configManager.getEffectiveConfig(resolveProjectContext(context, projectId).projectPath ?? undefined).devServer;
      const range = { rangeStart: devServer?.portRangeStart, rangeEnd: devServer?.portRangeEnd };
      let takenOnHost: Set<number> | undefined;
      if (hostId !== null) {
        const access = hostAccessFor(hostId);
        // An unknown is not a free port: a host that cannot list its ports reserves nothing.
        if (!access) return null;
        takenOnHost = new Set(await access.listeningPorts());
      }
      const ports = await reserveDevPorts(projectId, ledgerKey, held.length + 1, takenOnHost ? { ...range, takenOnHost } : range);
      const fresh = ports.find((port) => !held.includes(port)) ?? null;
      // A remote project's port reaches this computer once its forward is in the plan.
      if (fresh !== null && hostId !== null) await getPortForwardPlan()?.syncNow();
      return fresh;
    },
    releasePort(taskId) {
      releaseDevPortForTask(serveLedgerKey(taskId));
    },
    async readBuild(cwd) {
      const commit = (await runGitCommand(cwd, ['rev-parse', 'HEAD'])).trim();
      const diff = await runGitCommand(cwd, ['diff', 'HEAD', '--no-ext-diff', '--no-color']);
      const untracked = (await runGitCommand(cwd, ['ls-files', '--others', '--exclude-standard']))
        .split('\n').map((line) => line.trim()).filter((line) => line !== '');
      const dirty = diff.trim() !== '' || untracked.length > 0;
      return { commit, dirty, diffHash: dirty ? diffHashOf(diff, untracked) : null };
    },
    async shellFor(projectPath, cwd) {
      const remote = await resolveShellRemote({ projectPath, cwd });
      return { shellName: remote ? remote.shellName : await context.sessionManager.getShell(), remote };
    },
    async spawn(input) {
      await context.sessionManager.spawn(input);
    },
    subscribeOutput: (sessionId) => context.sessionManager.subscribeDataTap(sessionId),
    endSession: (sessionId) => context.sessionManager.endShellPane(sessionId),
    async isListening(projectId, port) {
      const hostId = hostOf(projectId);
      if (hostId !== null) {
        const access = hostAccessFor(hostId);
        if (!access) return false;
        try {
          if (!(await access.listeningPorts()).includes(port)) return false;
        } catch {
          // report-ok: a host that cannot list its ports now is asked again on the next poll, within the listen bound
          return false;
        }
      }
      // Locally the server's own port; for a remote project the forward to it, which the page loads.
      return acceptsConnection(port);
    },
    closeBrowser: (taskId, servedUrl) => closeDesignBrowserOnServer(taskId, servedUrl),
    now: () => Date.now(),
    sleep: (milliseconds) => new Promise((resolve) => {
      setTimeout(resolve, milliseconds).unref?.();
    }),
  };
}

/** Wire the served builds to the app: the seams, and the serve sessions' exit and output. */
export function registerDesignServe(context: IpcContext): void {
  setDesignServeDeps(designServeDepsFrom(context));
  context.sessionManager.on('exit', (sessionId: string, exitCode: number | null) => noteServeExit(sessionId, exitCode));
  context.sessionManager.on('data-tap', (sessionId: string, data: string) => noteServeOutput(sessionId, data));
}
