#!/usr/bin/env node
/**
 * App Nap probe: does macOS clamp a hidden Kangentic while an agent works, and
 * does the App Nap opt-out lift it? Sentry DESKTOP-63 and DESKTOP-43 came from
 * one Mac on macOS 27.0.1 where main's timers fired 16 to 24 s late after the
 * window was hidden. Nobody on the team has a Mac, so this runs on GitHub's
 * `xcode-27` image (macOS 27, arm64) through `.github/workflows/app-nap-probe.yml`.
 *
 * It launches a production build (`npm run build`) with Playwright's
 * `_electron.launch()`, opens a throwaway project, and starts one mock agent
 * (`tests/fixtures/mock-claude-perf.js`) that keeps its session thinking. Then
 * it hides the app the way a person does (`app.hide()`), so the app needs no
 * test switch, and every 5 s for 3 minutes records, for main, the pty host
 * (`kangentic-pty-host`) and the retrieval worker (`kangentic-retrieval`):
 *   - each thread's priority from `ps -M -p <pid>` (priority 4 is the clamp
 *     agent-hud-open#60 and pogo#105 report);
 *   - `sudo -n taskinfo <pid>`'s role, QoS and App Nap suppression lines;
 *   - main's own timer lateness, from a 1 s interval set through `evaluate`.
 * While the app is hidden it reads only from outside it (`ps`, `taskinfo`): a
 * call into main every 5 s would wake the process whose clamp it measures. So
 * main keeps each tick itself, and the probe reads them, the agent's state and
 * the pids once, at the end. It writes `samples.json` and appends a table to
 * the job summary.
 *
 * It fails only when it cannot read the processes, or cannot get an agent
 * working, since a run with neither measures nothing. It never fails on what it
 * measures: a clamp is a finding, not an error.
 *
 * The app it runs and the probe can come from two checkouts. The workflow
 * probes `main`, which has no copy of this script, so `--app-root` names the
 * checkout that was built, and Playwright loads from that checkout's modules.
 *
 * Usage: node scripts/app-nap-probe.mjs --app-root <checkout> --out <dir>
 *          [--summary <file>] [--seconds 180] [--interval 5]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROBE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_AGENT = path.join(PROBE_ROOT, 'tests', 'fixtures', 'mock-claude-perf.js');
const SERVICE_NAMES = { ptyHost: 'kangentic-pty-host', retrieval: 'kangentic-retrieval' };
/** One event every 5 s keeps the mock's session thinking, well inside the 180 s stale-thinking watchdog. */
const MOCK_PUSH_HZ = '0.2';
const STEP_TIMEOUT_MS = 30_000;

function parseArguments(argv) {
  const options = { appRoot: PROBE_ROOT, out: path.join(os.tmpdir(), 'app-nap-probe'), summary: null, seconds: 180, interval: 5 };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1];
    if (argv[index] === '--app-root') { options.appRoot = path.resolve(value); index += 1; }
    else if (argv[index] === '--out') { options.out = path.resolve(value); index += 1; }
    else if (argv[index] === '--summary') { options.summary = value; index += 1; }
    else if (argv[index] === '--seconds') { options.seconds = Number(value); index += 1; }
    else if (argv[index] === '--interval') { options.interval = Number(value); index += 1; }
    else throw new Error(`Unknown argument ${argv[index]}`);
  }
  return options;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** `work`, or a rejection naming `what` once `timeoutMs` passes. */
function withTimeout(work, timeoutMs, what) {
  let timer;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${timeoutMs} ms`)), timeoutMs); }),
  ]);
}

async function pollUntil(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) throw new Error(`${what} timed out${lastError ? `: ${lastError.message}` : ''}`);
    await sleep(500);
  }
}

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/**
 * Every thread's scheduling priority from `ps -M`. A thread line holds `%CPU`
 * (`0.4`), the state (`S`, `R`, `Ss`...) and then the priority (`31`, `4T`...),
 * so the number-shaped token after a state-shaped one that follows a `%CPU` is
 * read, whatever columns a macOS version prints before them. The `%CPU` anchor
 * keeps a user name such as `Sam` from passing as a state and its pid as a priority.
 */
export function threadPriorities(psOutput) {
  const priorities = [];
  for (const line of psOutput.split(/\r?\n/).slice(1)) {
    const tokens = line.trim().split(/\s+/);
    for (let index = 1; index < tokens.length - 1; index += 1) {
      if (/^\d+\.\d+$/.test(tokens[index - 1]) && /^[RSIUTZ][A-Za-z+<>]*$/.test(tokens[index]) && /^\d+[A-Za-z]?$/.test(tokens[index + 1])) {
        priorities.push(Number.parseInt(tokens[index + 1], 10));
        break;
      }
    }
  }
  return priorities;
}

/** The `taskinfo` lines that say how the kernel treats the task. */
export function taskPolicyLines(taskinfoOutput) {
  return taskinfoOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /role|qos|suppression|app nap|darwinbg|throttl|tier/i.test(line));
}

/** `ps -M` for one pid. Throws when `ps` cannot list it (gone, or a pid that was never valid). */
function readThreads(pid) {
  const output = execFileSync('ps', ['-M', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { raw: output, priorities: threadPriorities(output) };
}

/**
 * The largest timer lateness in each sample's window, from the ticks main
 * recorded itself: `windows` are `[fromMs, toMs]`, `ticks` are `{ at, lateMs }`.
 * A window with no tick reads null, which is the clamp at its worst.
 */
export function latenessByWindow(windows, ticks) {
  return windows.map(([fromMs, toMs]) => {
    let worst = null;
    for (const tick of ticks) {
      if (tick.at > fromMs && tick.at <= toMs) worst = Math.max(worst ?? Number.NEGATIVE_INFINITY, tick.lateMs);
    }
    return worst;
  });
}

/** Why `sudo -n taskinfo` failed, once it has: the rest of the run skips it rather than failing again every sample. */
let taskinfoUnavailableLine = null;

function readTaskPolicy(pid) {
  if (taskinfoUnavailableLine !== null) return { available: false, lines: [taskinfoUnavailableLine] };
  try {
    const output = execFileSync('sudo', ['-n', 'taskinfo', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { available: true, lines: taskPolicyLines(output) };
  } catch (error) {
    taskinfoUnavailableLine = `taskinfo unavailable: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
    return { available: false, lines: [taskinfoUnavailableLine] };
  }
}

/** Main's, the pty host's and the retrieval worker's pids in one `getAppMetrics()` read, each null when absent. */
function pidsFromMetrics(metrics) {
  const named = (serviceName) => metrics.find((metric) => metric.serviceName === serviceName || metric.name === serviceName)?.pid ?? null;
  return {
    main: metrics.find((metric) => metric.type === 'Browser')?.pid ?? null,
    ptyHost: named(SERVICE_NAMES.ptyHost),
    retrieval: named(SERVICE_NAMES.retrieval),
  };
}

function readAppMetrics(app) {
  return app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics().map((metric) => ({ pid: metric.pid, type: metric.type, name: metric.name ?? '', serviceName: metric.serviceName ?? '' })));
}

function range(priorities) {
  if (priorities.length === 0) return 'none';
  return `${Math.min(...priorities)}-${Math.max(...priorities)}`;
}

function firstMatching(lines, pattern) {
  return lines.find((line) => pattern.test(line)) ?? '';
}

function priorityCell(reading) {
  return reading.status === 'read' ? range(reading.priorities) : reading.status;
}

function summaryTable(samples) {
  const header = '| t (s) | hidden | main PRI | pty host PRI | retrieval PRI | main timer late (ms) | main role | pty host role | retrieval role |';
  const rule = '|---|---|---|---|---|---|---|---|---|';
  const rows = samples.map((sample) => [
    sample.atSeconds,
    sample.hidden ? 'yes' : 'no',
    priorityCell(sample.processes.main),
    priorityCell(sample.processes.ptyHost),
    priorityCell(sample.processes.retrieval),
    sample.mainTimerLateMs ?? 'no tick',
    firstMatching(sample.processes.main.policy, /role/i),
    firstMatching(sample.processes.ptyHost.policy, /role/i),
    firstMatching(sample.processes.retrieval.policy, /role/i),
  ].map((cell) => String(cell).replace(/\|/g, '/')).join(' | '));
  return [header, rule, ...rows.map((row) => `| ${row} |`)].join('\n');
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (process.platform !== 'darwin') throw new Error('The App Nap probe runs on macOS only');
  const mainEntry = path.join(options.appRoot, '.vite', 'build', 'index.js');
  if (!fs.existsSync(mainEntry)) throw new Error(`No build at ${mainEntry}. Run "npm run build" in ${options.appRoot} first.`);
  if (!fs.existsSync(MOCK_AGENT)) throw new Error(`No mock agent at ${MOCK_AGENT}`);
  fs.chmodSync(MOCK_AGENT, 0o755);
  const { _electron: electron } = createRequire(path.join(options.appRoot, 'package.json'))('playwright');

  fs.mkdirSync(options.out, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'app-nap-probe-'));
  const dataDir = path.join(scratch, 'data');
  const projectPath = path.join(scratch, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  git(projectPath, ['init', '-b', 'main']);
  git(projectPath, ['-c', 'user.email=probe@kangentic.test', '-c', 'user.name=kangentic', 'commit', '--allow-empty', '-m', 'init']);
  const appVersion = JSON.parse(fs.readFileSync(path.join(options.appRoot, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    hasCompletedFirstRun: true,
    lastWhatsNewShownVersion: appVersion,
    displayLanguage: 'en',
    hasAnsweredLanguageSuggestion: true,
    developer: { persistConsoleLogs: true },
    notifications: {
      desktop: { onAgentIdle: false, onAgentCrash: false, onPlanComplete: false },
      toasts: { onAgentIdle: false, onAgentCrash: false, onPlanComplete: false, durationSeconds: 4, maxCount: 5 },
      cooldownSeconds: 60,
    },
    agent: { cliPaths: { claude: MOCK_AGENT }, permissionMode: 'acceptEdits', maxConcurrentSessions: 4 },
  }));

  const say = (text) => console.log(`[app-nap-probe] ${text}`);
  const appLines = [];
  const result = { appRoot: options.appRoot, startedAt: new Date().toISOString(), os: os.release(), arch: os.arch(), samples: [], appNapLines: [] };
  let app = null;
  try {
    app = await electron.launch({
      args: [mainEntry],
      cwd: options.appRoot,
      env: { ...process.env, NODE_ENV: 'test', KANGENTIC_DATA_DIR: dataDir, MOCK_PERF_PUSH_HZ: MOCK_PUSH_HZ, MOCK_PERF_LIFETIME_MS: String((options.seconds + 600) * 1000) },
    });
    app.process().stdout?.on('data', (chunk) => appLines.push(...chunk.toString('utf8').split(/\r?\n/)));
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.waitForLoadState('load');
    await page.waitForSelector('text=Kangentic', { timeout: 60_000 });

    const project = await page.evaluate((projectDir) => window.electronAPI.projects.openByPath(projectDir).then((opened) => ({ id: opened.id })), projectPath);
    await page.reload();
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 60_000 });
    say(`project open (${project.id})`);

    const laneIds = await page.evaluate(async () => Object.fromEntries((await window.electronAPI.swimlanes.list()).map((lane) => [lane.name, lane.id])));
    if (!laneIds['To Do'] || !laneIds.Planning) throw new Error(`The board has no To Do or Planning column: ${Object.keys(laneIds).join(', ')}`);
    const taskId = await page.evaluate(async (todoLaneId) => (await window.electronAPI.tasks.create({ title: 'App Nap probe', description: 'Keeps one mock agent working.', swimlane_id: todoLaneId, useWorktree: false })).id, laneIds['To Do']);
    await page.evaluate(async (input) => { await window.electronAPI.tasks.move({ taskId: input.taskId, targetSwimlaneId: input.laneId, targetPosition: 0 }); }, { taskId, laneId: laneIds.Planning });
    const sessionId = await pollUntil('Starting the mock agent', 90_000, async () => {
      const sessions = await page.evaluate(() => window.electronAPI.sessions.list());
      return sessions.find((session) => session.taskId === taskId && session.status === 'running')?.id;
    });
    await pollUntil('The mock agent thinking', 60_000, async () => (await page.evaluate(() => window.electronAPI.sessions.getActivity()))[sessionId] === 'thinking');
    say(`agent session ${sessionId} is thinking`);

    // The retrieval worker answers the Knowledge Graph read, so this makes sure it runs.
    await withTimeout(page.evaluate((projectId) => window.electronAPI.knowledgeGraph.graphSnapshot(projectId).then(() => true), project.id), 60_000, 'The Knowledge Graph read');
    const pids = await pollUntil('Finding main, the pty host and the retrieval worker', 60_000, async () => {
      const found = pidsFromMetrics(await readAppMetrics(app));
      return found.main && found.ptyHost && found.retrieval ? found : undefined;
    });
    result.pids = pids;
    say(`main ${pids.main}, pty host ${pids.ptyHost}, retrieval ${pids.retrieval}`);
    // Fails the run here when ps cannot read a process: the probe would measure nothing.
    for (const pid of Object.values(pids)) readThreads(pid);

    // Main records its own timer lateness, read once at the end: a read every
    // sample would wake the process whose clamp it measures.
    await app.evaluate(() => {
      const state = { last: Date.now(), ticks: [] };
      globalThis.__kangenticAppNapProbe = state;
      setInterval(() => {
        const now = Date.now();
        state.ticks.push({ at: now, lateMs: now - state.last - 1000 });
        state.last = now;
      }, 1000);
    });

    // While hidden, a sample reads only from outside the app (ps, taskinfo), so
    // the probe never wakes what it measures. A process that cannot be read
    // mid-run (a worker restart changes its pid) is a finding, never a failure.
    const sample = (atSeconds, hidden) => {
      const processes = {};
      for (const [role, pid] of Object.entries(pids)) {
        let threads = null;
        try {
          threads = readThreads(pid);
        } catch {
          // A pid that is gone; the row says so, and the end of the run looks it up again.
        }
        const policy = threads ? readTaskPolicy(pid) : { available: false, lines: [] };
        processes[role] = threads
          ? { pid, status: 'read', priorities: threads.priorities, ps: threads.raw, policy: policy.lines, taskinfoAvailable: policy.available }
          : { pid, status: 'gone', priorities: [], ps: '', policy: [], taskinfoAvailable: false };
      }
      const row = { atSeconds, at: Date.now(), hidden, processes, mainTimerLateMs: null };
      result.samples.push(row);
      say(`t=${atSeconds}s hidden=${hidden} main=${priorityCell(processes.main)} host=${priorityCell(processes.ptyHost)} retrieval=${priorityCell(processes.retrieval)}`);
    };

    // Two visible samples as the baseline.
    await sleep(options.interval * 1000);
    sample(-2 * options.interval, false);
    await sleep(options.interval * 1000);
    sample(-options.interval, false);

    await app.evaluate(({ app: electronApp }) => electronApp.hide());
    const hiddenAt = Date.now();
    say('app hidden');
    for (let elapsed = 0; elapsed <= options.seconds; elapsed += options.interval) {
      const waitMs = hiddenAt + elapsed * 1000 - Date.now();
      if (waitMs > 0) await sleep(waitMs);
      sample(elapsed, true);
    }

    // The end of the run: one read of main's ticks, the agent's state, and which
    // processes restarted while hidden.
    const readStartedAt = Date.now();
    const ticks = await withTimeout(app.evaluate(() => globalThis.__kangenticAppNapProbe.ticks), STEP_TIMEOUT_MS * 4, 'main');
    result.finalMainAnswerMs = Date.now() - readStartedAt;
    const windows = result.samples.map((row, index) => [index === 0 ? row.at - options.interval * 1000 : result.samples[index - 1].at, row.at]);
    latenessByWindow(windows, ticks).forEach((lateMs, index) => { result.samples[index].mainTimerLateMs = lateMs; });
    result.mainTicks = ticks;
    result.agentActivityAtEnd = (await withTimeout(page.evaluate(() => window.electronAPI.sessions.getActivity()), STEP_TIMEOUT_MS * 4, 'the renderer'))[sessionId] ?? 'gone';
    result.pidsAtEnd = pidsFromMetrics(await readAppMetrics(app));
    say(`main answered the final read in ${result.finalMainAnswerMs} ms; the agent was ${result.agentActivityAtEnd}`);
  } finally {
    if (app) await Promise.race([app.close(), sleep(25_000)]).catch(() => {});
    result.appNapLines = appLines.filter((line) => line.includes('[APP-NAP]'));
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(options.out, 'samples.json'), JSON.stringify(result, null, 2));
    if (options.summary && result.samples.length > 0) {
      const appNapNote = result.appNapLines.length > 0 ? result.appNapLines.map((line) => `- \`${line.trim()}\``).join('\n') : '- No `[APP-NAP]` line: this build holds no App Nap opt-out.';
      const endNote = [
        `- The agent was \`${result.agentActivityAtEnd ?? 'not read'}\` at the end; main answered the final read in ${result.finalMainAnswerMs ?? 'no'} ms.`,
        `- Pids at the start: ${JSON.stringify(result.pids ?? {})}; at the end: ${JSON.stringify(result.pidsAtEnd ?? {})}. A changed pid is a restart while hidden.`,
      ].join('\n');
      fs.appendFileSync(options.summary, `## App Nap probe (${os.arch()}, Darwin ${os.release()})\n\n${appNapNote}\n${endNote}\n\n${summaryTable(result.samples)}\n\nPriority 4 on every thread is the clamp. Main's timer lateness is the worst 1 s tick in each row's window, recorded by main itself and read once at the end; "no tick" means no 1 s timer fired in that window. \`samples.json\` in the artifact has each \`ps -M\` and \`taskinfo\` reading and every tick.\n`);
    }
    // A scratch folder that will not go is no reason to fail a run that measured.
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      say(`could not remove ${scratch}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((error) => {
    console.error(`[app-nap-probe] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
