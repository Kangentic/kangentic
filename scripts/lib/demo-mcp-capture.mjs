/**
 * What a recording whose agent calls Kangentic's own MCP tools needs before its PTY starts, and
 * what it leaves to clean up after. Used by scripts/capture-demo-sessions.mjs for a manifest entry
 * marked `mcp`.
 *
 * Kangentic's MCP server runs only inside the app (an HTTP server in Electron main), and its tools
 * answer from that app's board, so the recording is made against a running `/preview` of this
 * worktree, never the dogfooding app: the preview's data is ephemeral, and the dogfooding app's
 * server would describe the recording machine's real projects. The preview is seeded with the
 * sample install's project as the scene paints it (src/devtools/main/seed-knowledge-graph-demo.ts:
 * every task in its own column, each column's agent, the recorded task's branch and worktree), so
 * each ticket number, column and path a `kangentic_*` result prints is the demo's.
 *
 * The agent is launched the way Kangentic launches it with the server attached
 * (src/main/agent/adapters/claude/command-builder.ts): an `--mcp-config` naming the project's URL
 * with the per-launch token, and a `--settings` file whose only rule allows `mcp__kangentic`, the
 * rule the desktop adds so its own tools never prompt. Nothing else is pre-allowed. An artifact
 * entry also gets `--add-dir` on the project's shared captures folder, where the server puts a
 * picture for a caller it cannot tie to a session; on the desktop that picture is in the worktree.
 *
 * It runs in the task's own worktree, as Kangentic runs a task, with `node_modules` linked to the
 * main checkout's the way Kangentic links it (src/main/git/node-modules-link.ts), so
 * `kangentic_get_current_task` resolves the task from the caller's working directory. Before the
 * recording a headless run of the task's own prompt (`claude -p`, unrecorded) leaves the work the
 * recorded session then reviews: the column message is a review, and a review needs a diff.
 *
 * A workflow's own agent (prepareWorkflowAgentCapture) records against the same seeded board, in
 * the project's checkout with no worktree, as Kangentic runs it. Its launch is the desktop's,
 * read from the preview (src/devtools/main/workflow-agent-launch-route.ts): the first message
 * over the preview's board, and the MCP URL whose `workflow-` segment scopes the agent to the
 * read-only and planning tools. After the run the plan it saved is read back for the web build.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { evaluateInPreview, postToPreview, readPreviewPort } from './preview-bridge.mjs';
import { importTsModule } from './bundle-ts-module.mjs';

const require = createRequire(import.meta.url);
const { toSpawnable, shellReparsedArgument, childAgentEnv } = require('./spawnable.js');
const { buildSanitizer, sanitizeDeep } = require('./demo-sanitizer.js');

/** A headless pre-run that has not finished in this long is stopped, and the capture with it. */
const PREPARE_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a stopped POSIX run gets to end its own tool processes before it is killed outright. */
const STOP_GRACE_MS = 5000;

/** The comparison src/main/shared/paths.ts isSamePath makes: case-insensitive on Windows only. */
function sameDirectory(left, right) {
  const normalize = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  return normalize(left) === normalize(right);
}

/** The column a dataset task sits in, from its project's lanes. A second board's Done has a slug of its own, so ask for the role. */
export function laneOf(dataset, task) {
  const lane = (dataset.DEMO_LANES_BY_PROJECT[task.projectId] || []).find((candidate) => candidate.slug === task.lane);
  if (!lane) throw new Error(`${task.id} sits in lane "${task.lane}", which its project does not have`);
  return lane;
}

/** That column's name. */
export function laneNameOf(dataset, task) {
  return laneOf(dataset, task).name;
}

/**
 * A project's boards with their columns, home board first. A dataset column that names no board is
 * on the home one, and only a project with several boards names them.
 */
function boardsOf(dataset, projectId) {
  const lanes = dataset.DEMO_LANES_BY_PROJECT[projectId] || [];
  const named = dataset.DEMO_BOARDS_BY_PROJECT?.[projectId] ?? [{ id: null, name: null }];
  return named.map((board) => ({ ...board, lanes: lanes.filter((lane) => (lane.board ?? named[0].id) === board.id) }));
}

/**
 * The boards the preview is seeded with: the project's whole install (live tasks, the archived
 * history, the backlog), each task in its own column, and the recorded task at the worktree the
 * agent runs in. A scene-only task with a later ticket stays out, so the recorded task is the last
 * one the preview numbers. One with an earlier ticket stays in, because the preview numbers its
 * tasks from 1 without a gap. The recorded task's frame does not show that card, so a column count
 * the agent prints is one higher than the frame's in that card's column. A workflow agent records
 * with no task of its own (null), on a board with every scene-only task.
 */
export function seedPlanFor(dataset, project, root, recordedTask, worktree) {
  const laterSceneTasks = new Set(recordedTask ? dataset.DEMO_SCENE_TASKS.filter((task) => task.display_id > recordedTask.display_id).map((task) => task.id) : []);
  const tasks = dataset.DEMO_ALL_TASKS.filter((task) => task.projectId === project.id && !laterSceneTasks.has(task.id));
  const boards = boardsOf(dataset, project.id);
  const [homeBoard, ...otherBoards] = boards;
  return {
    projects: [{
      key: project.id,
      name: project.name,
      path: root,
      defaultAgent: project.default_agent,
      columnAgents: Object.fromEntries(homeBoard.lanes.filter((lane) => lane.agent).map((lane) => [lane.name, lane.agent])),
      ...(otherBoards.length > 0 ? {
        homeBoardName: homeBoard.name,
        otherBoards: otherBoards.map((board) => ({
          name: board.name,
          columns: board.lanes.map((lane) => ({
            name: lane.name,
            role: lane.role,
            color: lane.color,
            icon: lane.icon,
            description: lane.description ?? null,
            permissionMode: lane.permission_mode,
            autoSpawn: lane.auto_spawn,
            agent: lane.agent,
          })),
        })),
      } : {}),
      tasks: tasks.map((task) => {
        const lane = laneOf(dataset, task);
        const board = boards.find((candidate) => candidate.lanes.includes(lane));
        if (!board) throw new Error(`[mcp] ${task.id} sits on board "${lane.board}", which its project does not name`);
        return {
          key: task.id,
          title: task.title,
          description: task.description,
          labels: task.labels,
          displayId: task.display_id,
          done: lane.role === 'done',
          archived: Boolean(task.archivedDaysAgo),
          ...(board === homeBoard ? {} : { board: board.name }),
          lane: lane.name,
          branchName: task.branch_name,
          baseBranch: task.base_branch,
          // Only the recorded task's worktree exists on this machine; the others' paths are the
          // sample install's and name nothing here.
          ...(recordedTask && task.id === recordedTask.id ? { worktreePath: worktree } : {}),
        };
      }),
      backlog: dataset.DEMO_BACKLOG
        .filter((item) => item.projectId === project.id)
        .map((item) => ({ title: item.title, description: item.description, priority: item.priority, labels: item.labels })),
      sessions: [],
    }],
  };
}

/** The running preview's inspection port, refused with the two things to fix when it cannot be driven. */
async function connectPreview(repoRoot) {
  const port = readPreviewPort(repoRoot);
  // A trivial eval proves the bridge answers and Allow Unsafe Operations is on before anything is
  // written; evaluateInPreview names the setting when it is off.
  await evaluateInPreview(port, '1 + 1');
  return port;
}

/**
 * Drop a project a run registered at the scratch clone, so a re-run seeds a fresh board instead of
 * being refused by the seeder's doubling guard. The app's removal ends the project's sessions (the
 * mock agent the recorded move started in the next column, whose working directory holds the task's
 * worktree open) and deletes `.kangentic/`, so the node_modules link must already be gone
 * (releaseBoard): a recursive delete that met a Windows junction would empty the clone's own
 * node_modules.
 */
async function dropEarlierProject(port, root) {
  const projects = await evaluateInPreview(port, 'window.electronAPI.projects.list()');
  for (const project of projects ?? []) {
    if (!sameDirectory(project.path, root)) continue;
    console.error(`[mcp] removing the project an earlier run registered at ${root}`);
    await evaluateInPreview(port, `window.electronAPI.projects.delete(${JSON.stringify(project.id)})`, 120_000);
  }
}

/** Set the preview's Claude CLI path, or clear it (null) so the preview finds Claude on its own again. */
async function setClaudePath(port, cliPath) {
  await evaluateInPreview(port,
    'window.electronAPI.config.get().then((config) => { '
    + 'const cliPaths = { ...((config.agent || {}).cliPaths || {}) }; '
    + `const cliPath = ${JSON.stringify(cliPath)}; `
    + 'if (cliPath === null) delete cliPaths.claude; else cliPaths.claude = cliPath; '
    + 'return window.electronAPI.config.set({ ...config, agent: { ...(config.agent || {}), cliPaths } }); })');
}

/**
 * Any spawn the recorded move starts in the next column runs the repo's mock CLI rather than a
 * second real agent (the lifecycle rig's precedent, scripts/rigs/browser-contention/lifecycle.mjs).
 * Returns the path the preview had before (null for none), which releaseBoard puts back.
 */
async function pointClaudeAtMock(port, repoRoot) {
  const mockCli = path.join(repoRoot, 'tests', 'fixtures', process.platform === 'win32' ? 'mock-claude.cmd' : 'mock-claude.js');
  // Git keeps the script without its executable bit, so a POSIX spawn of it would fail with EACCES
  // (the E2E tier sets the bit the same way before pointing the app at it).
  if (process.platform !== 'win32') fs.chmodSync(mockCli, 0o755);
  const previous = await evaluateInPreview(port, 'window.electronAPI.config.get().then((config) => ((config.agent || {}).cliPaths || {}).claude ?? null)');
  await setClaudePath(port, mockCli);
  return previous ?? null;
}

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8' });

/**
 * The worktree's node_modules link, removed on its own. A Windows junction goes with rmdirSync,
 * which removes the reparse point alone; a POSIX symlink is file-like. Either way nothing reaches
 * the target (src/main/git/node-modules-link.ts), where a recursive removal would.
 */
function removeNodeModulesLink(worktree) {
  const link = path.join(worktree, 'node_modules');
  let isLink = false;
  try { fs.readlinkSync(link); isLink = true; } catch { isLink = false; }
  if (!isLink) return;
  if (process.platform === 'win32') fs.rmdirSync(link);
  else fs.unlinkSync(link);
}

/** Take the worktree away: the node_modules link first, then the checkout. */
function removeTaskWorktree(root, worktree) {
  removeNodeModulesLink(worktree);
  if (fs.existsSync(worktree)) {
    try { git(root, ['worktree', 'remove', '--force', worktree]); } catch { /* not registered: removed below */ }
  }
  try { git(root, ['worktree', 'prune']); } catch { /* nothing registered */ }
  fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Put the scratch clone and the preview back as they were before a capture: the link first, then
 * the preview's project (whose removal ends the agent holding the worktree), then whatever of the
 * worktree is left, and last the preview's Claude path, once the project that could auto-spawn an
 * agent is gone. A `workflowAgent` capture runs in the project's checkout and passes no worktree,
 * so it skips the worktree's steps. A link that cannot be removed stops everything, because the
 * project's removal deletes `.kangentic/`. After it, each step runs even when an earlier one
 * failed, and the first failure is thrown at the end.
 */
async function releaseBoard(port, root, worktree, previousClaudePath) {
  if (worktree) removeNodeModulesLink(worktree);
  let failure = null;
  try {
    await dropEarlierProject(port, root);
  } catch (error) {
    failure = error;
  }
  if (worktree) {
    try {
      removeTaskWorktree(root, worktree);
    } catch (error) {
      failure ??= error;
    }
  }
  if (previousClaudePath !== undefined) {
    try {
      await setClaudePath(port, previousClaudePath);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

/**
 * Remove the launch files after a release. A removal that fails is reported by path rather than
 * thrown, so it never hides the release's own failure, and the folder is named because mcp.json in
 * it carries the preview's token.
 */
function removeLaunchFiles(launch) {
  if (!launch) return;
  try {
    fs.rmSync(launch.directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`[mcp] could not remove the launch files at ${launch.directory} (${error.message ?? error}); delete that folder by hand`);
  }
}

/** The task's worktree on its own branch from the scaffold's tip, with node_modules linked in. */
function addTaskWorktree(root, worktree, branch) {
  removeTaskWorktree(root, worktree);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(root, ['worktree', 'add', '-B', branch, worktree, 'HEAD']);
  const target = path.join(root, 'node_modules');
  if (fs.existsSync(target)) fs.symlinkSync(target, path.join(worktree, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Whether a `claude -p --output-format json` run reported success: one result object whose
 * `is_error` is false (tests/fixtures/claude-print-result-success.json is a real one). An error
 * result, stdout that is not JSON, and any other shape a later CLI might print read as failure.
 */
export function preparedRunSucceeded(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return false;
  }
  return result !== null && typeof result === 'object' && !Array.isArray(result) && result.type === 'result' && result.is_error === false;
}

/**
 * Stop a timed-out run and what it started. Windows ends the whole tree. POSIX sends SIGTERM, which
 * lets Claude end its own tool processes, then SIGKILL if the run is still alive after a grace.
 */
function stopRun(child) {
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
    return;
  }
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, STOP_GRACE_MS).unref();
}

/**
 * The work the review reads: one headless run of the task's own prompt, not recorded. A run may
 * commit what it did. The commit is dropped and the work kept (a mixed reset to where the run
 * started), so the review reads it as the working tree's diff, and the recording's `changes` is
 * measured against the base as every other recording's is.
 *
 * A run that times out is rejected once it has exited, not when it is told to stop, so the caller
 * never removes the worktree under a run still working in it. Its exit is awaited rather than its
 * `close`, which a tool process still holding stdout would hold off.
 */
function runPrepare(cwd, prompt) {
  const spawnable = toSpawnable('claude', ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--', prompt]);
  const reparsed = shellReparsedArgument(spawnable);
  if (reparsed !== null) throw new Error(`[mcp] claude starts only through ${spawnable.file} here, which would re-parse ${JSON.stringify(reparsed.slice(0, 80))}; put claude.exe on PATH`);
  const startedAt = git(cwd, ['rev-parse', 'HEAD']).trim();
  console.error(`[mcp] preparing the work to review: ${prompt}`);
  return new Promise((resolve, reject) => {
    const child = spawn(spawnable.file, spawnable.args, { cwd, env: childAgentEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
    const timeoutError = new Error(`[mcp] the preparing run exceeded ${PREPARE_TIMEOUT_MS / 60000} minutes`);
    let stdout = '';
    let timedOut = false;
    let lastResort = null;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      stopRun(child);
      // A run that outlives even that is reported anyway, so the capture never waits on it forever.
      lastResort = setTimeout(() => reject(timeoutError), 2 * STOP_GRACE_MS);
    }, PREPARE_TIMEOUT_MS);
    child.on('error', (error) => { clearTimeout(timer); clearTimeout(lastResort); reject(error); });
    child.on('exit', () => {
      if (!timedOut) return;
      clearTimeout(lastResort);
      reject(timeoutError);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code !== 0 || !preparedRunSucceeded(stdout)) {
        reject(new Error(`[mcp] the preparing run failed (exit ${code}): ${stdout.slice(0, 400)}`));
        return;
      }
      if (git(cwd, ['rev-parse', 'HEAD']).trim() !== startedAt) {
        git(cwd, ['reset', '-q', startedAt]);
        console.error('[mcp] the preparing run committed its work; kept the work and dropped the commit');
      }
      const changed = git(cwd, ['status', '--porcelain']).split('\n').filter(Boolean).length;
      if (changed === 0) {
        reject(new Error('[mcp] the preparing run changed nothing, so the review would have no diff to read'));
        return;
      }
      console.error(`[mcp] the work to review is in place: ${changed} changed path(s)`);
      resolve();
    });
  });
}

/**
 * The two files the desktop hands Claude for its server: mcp.json, and the settings with the allow
 * rule. An entry's `claudeSettings` is a display preference a user sets in Claude's own /config,
 * which Claude stores in the user's ~/.claude/settings.json and reads as its own user layer beside
 * Kangentic's --settings file. The rig cannot edit the recording machine's file, so the preference
 * rides in the --settings file instead, where Claude reads it the same way. The allow rule is
 * always the desktop's, and the entry cannot carry a permission of its own. A write that fails
 * takes the folder with it, since mcp.json carries the server's token.
 *
 * `pinBuiltInDefaultMode` is for a launch in the default permission mode, which passes Claude no
 * mode flag, so Claude starts in the user's own `defaultMode`. That is the recording machine's
 * preference, not the sample install's, so the settings layer names Claude's built-in default
 * instead, the mode a user who never set one starts in.
 */
export function writeLaunchFiles(url, token, userSettings, { pinBuiltInDefaultMode = false } = {}) {
  if (userSettings && Object.prototype.hasOwnProperty.call(userSettings, 'permissions')) {
    throw new Error('[mcp] claudeSettings stands in for a display preference; it carries no permissions, which nothing pre-allows');
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-demo-mcp-'));
  const mcpConfigPath = path.join(directory, 'mcp.json');
  const settingsPath = path.join(directory, 'settings.json');
  const permissions = { allow: ['mcp__kangentic'], ...(pinBuiltInDefaultMode ? { defaultMode: 'default' } : {}) };
  try {
    fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { kangentic: { type: 'http', url, headers: { 'X-Kangentic-Token': token } } } }, null, 2));
    fs.writeFileSync(settingsPath, JSON.stringify({ ...(userSettings ?? {}), permissions }, null, 2));
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return { directory, mcpConfigPath, settingsPath };
}

/**
 * Get the preview, the board, the worktree and the work in place for one `mcp` entry. Returns the
 * directory the agent runs in, the extra capture-agent-scrollback.js arguments, and a cleanup that
 * takes the board, the worktree, the preview's Claude path and the launch files back again.
 */
export async function prepareMcpCapture({ repoRoot, dataset, entry, root }) {
  if (entry.agent !== 'claude') throw new Error(`[mcp] ${entry.file}: only Claude's launch shape carries Kangentic's MCP server here`);
  const session = dataset.findDemoSession(entry.sessionId);
  const recordedTask = session && dataset.DEMO_ALL_TASKS.find((task) => task.id === session.taskId);
  if (!recordedTask || !recordedTask.worktree_folder || !recordedTask.branch_name) {
    throw new Error(`[mcp] ${entry.file}: its session's task needs a worktree folder and a branch to run in`);
  }
  const project = dataset.DEMO_PROJECTS.find((candidate) => candidate.id === recordedTask.projectId);
  const worktree = path.join(root, '.kangentic', 'worktrees', recordedTask.worktree_folder);

  const port = await connectPreview(repoRoot);
  await releaseBoard(port, root, worktree);
  const seeded = await evaluateInPreview(port, `window.electronAPI.dev.seedKnowledgeGraphDemo(${JSON.stringify(seedPlanFor(dataset, project, root, recordedTask, worktree))})`, 120_000);

  // From here the preview holds the seeded project, so every failure releases it before it is
  // thrown: the caller gets no cleanup from a throw, and a worktree left behind would sit under the
  // clone the next scaffold refresh reads.
  let previousClaudePath;
  let launch = null;
  const release = async () => {
    try {
      await releaseBoard(port, root, worktree, previousClaudePath);
    } finally {
      removeLaunchFiles(launch);
    }
  };
  try {
    const projectResult = seeded?.projects?.[0];
    if (!projectResult?.mcpUrl || !seeded?.mcpToken) throw new Error('[mcp] the preview reports no MCP server; turn Settings > MCP Server on and re-run');
    const seededTaskCount = Object.keys(projectResult.taskKeys).length;
    console.error(`[mcp] seeded ${project.name} with ${seededTaskCount} tasks at ${root}; ${recordedTask.title} is #${recordedTask.display_id} in ${laneNameOf(dataset, recordedTask)}`);
    previousClaudePath = await pointClaudeAtMock(port, repoRoot);
    addTaskWorktree(root, worktree, recordedTask.branch_name);
    const trust = await importTsModule(path.join(repoRoot, 'src', 'main', 'agent', 'adapters', 'claude', 'trust-manager.ts'));
    await trust.ensureWorktreeTrust(worktree);
    // A review needs a diff to read, so its work is made first. An artifact entry draws from the
    // task itself and needs none: a run here would only spend a turn.
    if (!entry.artifact) {
      const prompt = recordedTask.description ? `${recordedTask.title}: ${recordedTask.description}` : recordedTask.title;
      await runPrepare(worktree, prompt);
    }
    launch = writeLaunchFiles(projectResult.mcpUrl, seeded.mcpToken, entry.claudeSettings);
  } catch (error) {
    try {
      await release();
    } catch (releaseError) {
      console.error(`[mcp] releasing the board after that failure failed too (${releaseError.message ?? releaseError}); the next mcp capture retries it`);
    }
    throw error;
  }
  // taskKeys maps each preview task id to the dataset key it was seeded from.
  const previewTaskId = Object.entries(seeded.projects[0].taskKeys).find(([, key]) => key === recordedTask.id)?.[0];
  const projectId = seeded.projects[0].projectId;
  const writeArtifact = entry.artifact
    ? (outDir, frameClockMs, rebase = rebaseArtifactTimes) => writeSavedArtifact({ port, root, entry, projectId, previewTaskId, datasetTaskId: recordedTask.id, outDir, frameClockMs, rebase })
    : undefined;
  // A picture an artifact tool takes lands in the caller's own folder: on the desktop the task
  // session's MCP URL names its session, so the server writes inside the worktree, where Claude reads
  // it without asking. This launch names no session (no Kangentic session runs it), so the server
  // falls back to the project's shared captures folder, outside the worktree, and the agent's read
  // of its own picture stops on a prompt the desktop never shows. Claude's own --add-dir makes that
  // one folder readable, which puts the read back where the desktop has it.
  const sharedCaptures = path.join(root, '.kangentic', 'captures', 'shared');
  if (entry.artifact) fs.mkdirSync(sharedCaptures, { recursive: true });
  const readableArgs = entry.artifact ? ['--add-dir', sharedCaptures] : [];
  return {
    cwd: worktree,
    args: ['--mcp-config', launch.mcpConfigPath, '--settings', launch.settingsPath, ...readableArgs, '--scratch-root', root],
    writeArtifact,
    // Where an artifact send places the recording so far (scripts/lib/demo-artifact-send.mjs).
    port,
    projectId,
    previewTaskId,
    artifactStoreRoot: path.join(root, '.kangentic', 'artifacts'),
    cleanup: release,
  };
}

/** Text a saved artifact holds, which the sanitizer reads; anything else is copied as it is. */
const ARTIFACT_TEXT_FILE = /\.(?:html?|css|js|mjs|json|svg|txt|md)$/i;

/** How long before the frame's clock a recorded artifact was last saved. */
export const ARTIFACT_SAVED_BEFORE_FRAME_MS = 60_000;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * A saved artifact's record with every time in it moved by one offset, so its newest time lands
 * `ARTIFACT_SAVED_BEFORE_FRAME_MS` before `frameClockMs`, the instant every demo frame opens at,
 * and the gaps between its versions stay as recorded. The recording machine's own clock means
 * nothing in a frame, and a fixed instant, not a time relative to the seed's now, is what keeps a
 * version's served folder (`v1.r<savedAt>`) the one the renderer asks for.
 */
export function rebaseArtifactTimes(record, frameClockMs) {
  const times = [];
  const collect = (value) => {
    if (typeof value === 'string' && ISO_TIME.test(value)) times.push(Date.parse(value));
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(record);
  if (times.length === 0) return record;
  const offset = frameClockMs - ARTIFACT_SAVED_BEFORE_FRAME_MS - Math.max(...times);
  const shift = (value) => {
    if (typeof value === 'string' && ISO_TIME.test(value)) return new Date(Date.parse(value) + offset).toISOString();
    if (Array.isArray(value)) return value.map(shift);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shift(item)]));
    return value;
  };
  return shift(record);
}

/**
 * The artifact the recorded agent saved, read back for the web build: its `artifact.json` and
 * every version folder, from the project's `.kangentic/artifacts/` where the save wrote them.
 * The task id becomes the dataset's, and every text file gets the recording's rewrite. Exactly
 * one artifact with a version is expected; anything else fails the entry. Its times go through
 * `rebase`: one offset for a first save (rebaseArtifactTimes), one recorded turn per version for an
 * artifact send (spaceVersionsByTurn in demo-artifact-send.mjs). Writes
 * `<outDir>/<artifactId>/`, replacing what an earlier recording left there. Runs before the
 * cleanup, whose project removal deletes `.kangentic/`.
 */
async function writeSavedArtifact({ port, root, entry, projectId, previewTaskId, datasetTaskId, outDir, frameClockMs, rebase }) {
  if (!Number.isFinite(frameClockMs)) throw new Error('[mcp] an artifact read back needs the frame clock its times are moved to');
  if (!previewTaskId) throw new Error('[mcp] the seeded board did not report the recorded task\'s id');
  const listed = await evaluateInPreview(port, `window.electronAPI.localArtifacts.list(${JSON.stringify(previewTaskId)}, ${JSON.stringify(projectId)})`);
  const saved = (listed ?? []).filter((artifact) => artifact.versions.length > 0);
  if (saved.length !== 1) throw new Error(`[mcp] the agent saved ${saved.length} artifacts with a version; the scene needs exactly one`);
  const artifactId = saved[0].id;
  const source = path.join(root, '.kangentic', 'artifacts', previewTaskId, artifactId);
  const record = JSON.parse(fs.readFileSync(path.join(source, 'artifact.json'), 'utf-8'));
  const sanitizer = buildSanitizer({ project: entry.project, cwd: root });
  const artifact = rebase(sanitizeDeep({ ...record, taskId: datasetTaskId }, sanitizer), frameClockMs);
  const target = path.join(outDir, artifactId);
  fs.rmSync(target, { recursive: true, force: true });
  let fileCount = 0;
  const copyFolder = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const item of fs.readdirSync(from, { withFileTypes: true })) {
      const fromPath = path.join(from, item.name);
      const toPath = path.join(to, item.name);
      if (item.isDirectory()) { copyFolder(fromPath, toPath); continue; }
      if (!item.isFile()) continue;
      fileCount += 1;
      if (!ARTIFACT_TEXT_FILE.test(item.name)) { fs.copyFileSync(fromPath, toPath); continue; }
      const text = sanitizer.apply(fs.readFileSync(fromPath, 'utf-8'));
      sanitizer.assertClean(text, `artifact file ${item.name}`);
      fs.writeFileSync(toPath, text);
    }
  };
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    if (item.isDirectory()) copyFolder(path.join(source, item.name), path.join(target, item.name));
  }
  const recordText = `${JSON.stringify(artifact, null, 2)}\n`;
  sanitizer.assertClean(recordText, 'artifact.json');
  fs.writeFileSync(path.join(target, 'artifact.json'), recordText);
  console.error(`[mcp] the artifact the agent saved: "${artifact.name}", ${artifact.versions.length} version(s), ${fileCount} files, written to ${target}`);
}

/**
 * The plan a workflow agent saved, in the sample install's terms: each column by its name rather
 * than the preview's id, and every other field as saved. The web build seeds the workflow-draft
 * scene from it, so the canvas draws the plan the recording shows being saved. A plan this cannot
 * show the same way is refused rather than bent: a task on another project or
 * on a board past the home one, a task the plan takes over from the board, or a Board Profile, none of which the sample install's draft carries.
 */
export function planFixtureOf(workflow, lanes) {
  if (!workflow.draft) throw new Error('[workflow] the workflow has no plan: it was started, or the agent saved none');
  const laneName = (id) => {
    if (id === null) return null;
    const lane = lanes.find((candidate) => candidate.id === id);
    if (!lane) throw new Error(`[workflow] the plan names column ${id}, which its board does not have`);
    return lane.name;
  };
  return {
    title: workflow.title,
    brief: workflow.brief,
    tasks: workflow.draft.tasks.map((task) => {
      if (task.project_id) throw new Error(`[workflow] "${task.title}" is planned on another project's board`);
      if (task.board_id && task.board_id !== lanes[0].board_id) throw new Error(`[workflow] "${task.title}" is planned on another board of the project`);
      if (task.existing_task_id) throw new Error(`[workflow] "${task.title}" takes over a task already on the board`);
      if (task.profile_id) throw new Error(`[workflow] "${task.title}" runs on a Board Profile`);
      return {
        key: task.key,
        title: task.title,
        description: task.description,
        labels: task.labels,
        priority: task.priority,
        routeStart: laneName(task.route_start_swimlane_id),
        routeLast: laneName(task.route_last_swimlane_id),
        skipped: task.skipped_swimlane_ids.map(laneName),
        runSettings: {
          base_branch: task.base_branch,
          use_worktree: task.use_worktree,
          run_mode: task.run_mode,
          agent_override: task.agent_override,
          model_override: task.model_override,
          effort_override: task.effort_override,
          permission_mode: task.permission_mode,
        },
      };
    }),
    links: workflow.draft.links.map((link) => ({ blocker: link.blocker, blocked: link.blocked })),
  };
}

/**
 * Get the preview, the board and the workflow in place for one `workflowAgent` entry, the way a
 * user makes one: the project's board seeded at the scratch clone, the backlog item the entry
 * names as a card in To Do, and the workflow made from that card, whose title and description are
 * then its brief. Returns the directory the agent runs in (the project's checkout), its first
 * message, the extra capture-agent-scrollback.js arguments, `writePlan`, which writes the plan the
 * agent saved, and a cleanup that takes the board, the preview's Claude path and the launch files
 * back again.
 */
export async function prepareWorkflowAgentCapture({ repoRoot, dataset, entry, root }) {
  if (entry.agent !== 'claude') throw new Error(`[workflow] ${entry.file}: only Claude's launch shape carries Kangentic's MCP server here`);
  // An entry with no backlog item is a workflow made with New workflow: no source card, so no
  // brief, and the agent's first reply asks what to build. The manifest's follow-up answers it.
  const item = entry.backlog ? dataset.DEMO_BACKLOG.find((candidate) => candidate.id === entry.backlog) : null;
  if (entry.backlog && !item) throw new Error(`[workflow] ${entry.file}: the dataset has no backlog item ${entry.backlog}`);
  if (!item && !entry.followUp) throw new Error(`[workflow] ${entry.file}: a workflow with no backlog item has no brief, so it needs the followUp that answers the agent's question`);
  const project = item
    ? dataset.DEMO_PROJECTS.find((candidate) => candidate.id === item.projectId)
    : dataset.DEMO_PROJECTS.find((candidate) => candidate.name === entry.project);
  // Checked before the preview is touched, so a manifest typo never drops a board first.
  if (!project) throw new Error(`[workflow] ${entry.file}: ${item ? `backlog item ${entry.backlog} belongs to project ${item.projectId}` : `the entry names project ${entry.project}`}, which the dataset does not have`);

  const port = await connectPreview(repoRoot);
  await dropEarlierProject(port, root);
  const seeded = await evaluateInPreview(port, `window.electronAPI.dev.seedKnowledgeGraphDemo(${JSON.stringify(seedPlanFor(dataset, project, root, null, null))})`, 120_000);

  // From here the preview holds the seeded project, so every failure releases it before it is
  // thrown, as prepareMcpCapture does.
  let previousClaudePath;
  let launchFiles = null;
  const release = async () => {
    try {
      await releaseBoard(port, root, null, previousClaudePath);
    } finally {
      removeLaunchFiles(launchFiles);
    }
  };
  try {
    const projectResult = seeded?.projects?.[0];
    if (!projectResult?.mcpUrl || !seeded?.mcpToken) throw new Error('[workflow] the preview reports no MCP server; turn Settings > MCP Server on and re-run');
    const projectId = projectResult.projectId;
    previousClaudePath = await pointClaudeAtMock(port, repoRoot);
    const lanes = await evaluateInPreview(port, `window.electronAPI.swimlanes.list(${JSON.stringify(projectId)})`);
    let card = null;
    if (item) {
      // The columns come board by board with the home board's first, so this is its To Do.
      const todo = lanes.find((lane) => lane.role === 'todo');
      if (!todo) throw new Error(`[workflow] ${project.name}'s board has no To Do column`);
      // To Do starts no agent, so the card is a card and nothing else.
      card = await evaluateInPreview(port, `window.electronAPI.tasks.create(${JSON.stringify({ title: item.title, description: item.description, labels: item.labels, swimlane_id: todo.id })}, ${JSON.stringify(projectId)})`);
    }
    const workflow = await evaluateInPreview(port, `window.electronAPI.workflows.create(${JSON.stringify(projectId)}, ${JSON.stringify(card ? card.id : null)})`);
    const launch = await postToPreview(port, '/workflow-agent-launch', { projectId, workflowId: workflow.id });
    if (!sameDirectory(launch.cwd, root)) throw new Error(`[workflow] the agent would run in ${launch.cwd}, not the seeded checkout ${root}`);
    // A workflow agent launches in the default mode (workflow-agent.ts), which passes no mode flag.
    launchFiles = writeLaunchFiles(launch.mcpServerUrl, launch.mcpServerToken, entry.claudeSettings, { pinBuiltInDefaultMode: true });
    console.error(card
      ? `[workflow] seeded ${project.name} at ${root}; ${item.title} is #${card.display_id} in To Do, and workflow ${workflow.id} is made from it`
      : `[workflow] seeded ${project.name} at ${root}; workflow ${workflow.id} is made with New workflow, with no brief`);
    const writePlan = async (outPath) => {
      const detail = await evaluateInPreview(port, `window.electronAPI.workflows.get(${JSON.stringify(projectId)}, ${JSON.stringify(workflow.id)})`);
      // The same rewrite the recording gets (capture-agent-scrollback.js), by the manifest's project.
      const sanitizer = buildSanitizer({ project: entry.project, cwd: root });
      const plan = sanitizeDeep(planFixtureOf(detail.workflow, lanes), sanitizer);
      sanitizer.assertClean(JSON.stringify(plan), 'workflow plan');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`);
      console.error(`[workflow] the plan the agent saved: ${plan.tasks.length} tasks, ${plan.links.length} links, written to ${outPath}`);
    };
    return {
      cwd: launch.cwd,
      prompt: launch.prompt,
      args: ['--mcp-config', launchFiles.mcpConfigPath, '--settings', launchFiles.settingsPath, '--read-only'],
      writePlan,
      cleanup: release,
    };
  } catch (error) {
    try {
      await release();
    } catch (releaseError) {
      console.error(`[workflow] releasing the board after that failure failed too (${releaseError.message ?? releaseError}); the next capture retries it`);
    }
    throw error;
  }
}
