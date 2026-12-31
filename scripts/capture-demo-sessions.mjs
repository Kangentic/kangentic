/**
 * Run the capture matrix behind the sample install.
 *
 * Three kinds of recording, all made by scripts/capture-agent-scrollback.js in a real PTY:
 *
 *   sessions   tests/captures/fixtures/demo/manifest.json lists one per session the boards show
 *              (which agent, which repo, the prompt, where the recording is cut). An entry with
 *              `tiled` is recorded twice, the second time at the tiled width, the way the
 *              terminal boots below are; an entry with `transcript` also has the agent's own
 *              transcript derived beside it (transcripts/<file>) for the conversation viewer. An
 *              entry with `mcp` is a session whose agent calls Kangentic's own MCP tools: it needs a
 *              running /preview of this worktree with Allow Unsafe Operations on, which the capture
 *              seeds with the project's board, and it runs in its task's worktree
 *              (scripts/lib/demo-mcp-capture.mjs).
 *   spawns     DERIVED from the dataset: for every task with no session, the agent starting on
 *              that task the way a drag into an auto-spawn column starts it on the desktop, with
 *              the prompt Kangentic's default template sends ("<title>: <description>"). A To Do
 *              task gets one boot per mode it can land in (plan, acceptEdits); the rest get the
 *              executing mode. The web build replays one when a visitor drags the card.
 *   terminals  DERIVED from the dataset: one per project, the default agent started with no
 *              prompt, which is what a new Command Terminal is.
 *   resumes    DERIVED from the sessions: every Claude task session resumed on its own
 *              conversation (claude --resume, no prompt), which is what a Resume of a paused
 *              session starts. The conversation is found by the recording's own trail uuids in
 *              Claude's history for the scratch repo, so it exists only on the recording machine;
 *              a session whose conversation is gone is skipped. The web build plays one only for a
 *              session paused at its recording's end, where the reprint shows nothing the frame
 *              has not reached. Resuming can append to those history files, which the committed
 *              trails and transcripts came from: back them up before a run and restore them after.
 *   sends      the manifest's `browserSends`: a session's conversation resumed and sent a note from
 *              the Browser pane, the way Send delivers it (a bracketed paste of the payload main's
 *              buildPromptPayload writes, then Enter), with the agent's reply. The tree first gets
 *              the session's own recorded edits, so the code matches the conversation, and the
 *              screenshot the payload names is the guest page rendered at the pane's size. The web
 *              build plays it when the browser scene presses Send. Like a resume, it records against
 *              the conversation's history file and puts it back afterwards.
 *   workflows  the manifest's `workflowAgents`: a workflow's own agent planning a workflow made
 *              from a backlog item, or one made with New workflow when the entry names no backlog
 *              item (its followUp is then the request the user types after the agent asks), against a
 *              running /preview the capture seeds, as `mcp` entries are
 *              (scripts/lib/demo-mcp-capture.mjs). Recorded at the Workflows view's agent pane, with
 *              the plan the agent saved written to workflow-plans/<workflowId>.json.
 *
 * Prepares one scratch repo per project under a SHORT temp path (Windows path limits bite under a
 * deep one): a shallow clone for the two upstream samples, a copy of scripts/demo-repos/contoso-web
 * for the scaffolded work project. Each run is independent: a failed capture is reported and the
 * next one starts.
 *
 * A repo the manifest marks `linux` is a scene-only project on the sample install's Linux host
 * (DEMO_SCENE_PROJECTS, redis). Its agent has to run as a Linux process, so its clone, its resets,
 * its task worktrees and the agent itself all live in a WSL distro named on the command line with
 * --wsl, never in the repo. The clone sits at the host folder's place under the distro's home
 * (~/redis for /home/dev/redis), checked out at the commit the manifest pins on the repository's
 * own default branch. A session whose task has a worktree runs in it, made fresh from that branch
 * as main makes a task's worktree on a host, so its terminal shows the folder a host session does.
 * Without --wsl, those entries are skipped and said so.
 *
 *   node scripts/capture-demo-sessions.mjs                  every recording
 *   node scripts/capture-demo-sessions.mjs --only codex     recordings whose file name contains "codex"
 *                                                            (a comma-separated list matches any of them)
 *   node scripts/capture-demo-sessions.mjs --skip-existing  keep recordings that already exist
 *   node scripts/capture-demo-sessions.mjs --root <dir>     scratch root (default: the home directory;
 *                                                            the clones land at ~\work\... and ~\oss\...)
 *   node scripts/capture-demo-sessions.mjs --wsl <distro>   the distro a `linux` repo records in
 *   node scripts/capture-demo-sessions.mjs --artifact-stills
 *                                                            draw the recorded artifacts' stills again
 *                                                            in the running /preview, with no agent turn
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importTsModule } from './lib/bundle-ts-module.mjs';
import { buildScaffoldRepo, stageScaffoldRefresh } from './lib/demo-scaffold-repo.mjs';
import { prepareMcpCapture, prepareWorkflowAgentCapture } from './lib/demo-mcp-capture.mjs';
import { applyRecordedChanges, excludeFromGit } from './lib/demo-browser-send.mjs';
import { artifactNotesPayload, claudeHistoryFile, claudeHistoryFolder, pendingPromptOf, placeArtifact, sceneSendInput, sendTurnMs, spaceVersionsByTurn, typedSendInput, writePayloadFile } from './lib/demo-artifact-send.mjs';
import { evaluateInPreview, postToPreview } from './lib/preview-bridge.mjs';
import { HOST_IDENTITY } from './lib/demo-sanitizer.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(repoRoot, 'tests', 'captures', 'fixtures', 'demo');
const manifest = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'manifest.json'), 'utf-8'));
// Bundled, not imported: the dataset reaches extensionless app modules and imports JSON fixtures,
// neither of which Node's own type stripping resolves (scripts/lib/bundle-ts-module.mjs).
const dataset = await importTsModule(path.join(repoRoot, 'tests', 'captures', 'helpers', 'demo-dataset.ts'));

const argv = process.argv.slice(2);
// A flag nobody reads would fall through to recording every session over the committed ones.
const VALUE_FLAGS = ['--only', '--root', '--wsl'];
const SWITCHES = ['--skip-existing', '--artifact-stills'];
for (let index = 0; index < argv.length; index += 1) {
  if (SWITCHES.includes(argv[index])) continue;
  if (VALUE_FLAGS.includes(argv[index]) && argv[index + 1] && !argv[index + 1].startsWith('--')) {
    index += 1;
    continue;
  }
  console.error(`[matrix] ${argv[index]}: not an option, or its value is missing. The options are in this file's header.`);
  process.exit(1);
}
const readFlag = (name) => { const index = argv.indexOf(name); return index === -1 ? null : argv[index + 1]; };
const only = readFlag('--only');
const skipExisting = argv.includes('--skip-existing');
const artifactStillsOnly = argv.includes('--artifact-stills');
// The scratch clones live under the recording user's HOME at the same relative paths the sample
// install gives them (~\work\contoso-web, ~\oss\spring-petclinic). Every CLI prints the working
// directory somewhere, several as a tilde path and full-screen TUIs truncated to a column, and a
// truncated path can only be rewritten if the part that survives is already the final text; that
// leaves the sanitizer one job, the home prefix. --root moves them, at the cost of that property.
const scratchRoot = readFlag('--root') ?? os.homedir();
// The WSL distro a `linux` repo records in: a fact of the recording machine, so a flag and never a
// value in the manifest.
const wslDistro = readFlag('--wsl');

/** The install's projects and the scene-only ones, which the matrix records alike. */
const ALL_PROJECTS = [...dataset.DEMO_PROJECTS, ...dataset.DEMO_SCENE_PROJECTS];

function projectNamed(name) {
  const project = ALL_PROJECTS.find((candidate) => candidate.name === name);
  if (!project) throw new Error(`[matrix] ${name} is not a project in the dataset`);
  return project;
}

/** The project's directory relative to the home directory, straight from the dataset's paths. */
function homeRelativePath(project) {
  const segments = project.path.split(/[\\/]+/);
  // C:\Users\dev\<group>\<name>: everything after the user's directory.
  return path.join(...segments.slice(3));
}

/** How long a boot recording runs: the header, the prompt, and the first tool calls. */
const SPAWN_BOOT_SECONDS = 25;
/** A Command Terminal boot: the header and the empty prompt. */
const TERMINAL_BOOT_SECONDS = 8;

/**
 * The capture mode for an agent in a Kangentic permission mode. Codex's Windows sandbox needs
 * a helper the recording machine does not have, so every Codex recording runs in bypass mode.
 */
function captureMode(agent, permissionMode) {
  if (agent === 'codex') return 'bypass';
  if (agent === 'claude') return permissionMode;
  return null;
}

/**
 * The model a Claude boot runs on: the one the install names for it, a host's own on a project
 * there. Without it a boot runs on the recording machine's current default, which moves on, and its
 * terminal then prints another model than the card and the context bar name.
 */
function bootModel(agent, project) {
  if (agent !== 'claude') return undefined;
  return project.remote ? dataset.DEMO_HOST_AGENT_MODELS.claude.model.id : dataset.DEMO_COLUMN_MODELS.opus;
}

function laneOf(task) {
  return (dataset.DEMO_LANES_BY_PROJECT[task.projectId] || []).find((lane) => lane.slug === task.lane) || null;
}

/**
 * The spawn boots: one per task with no session, per mode it can be dragged into. A scene-only
 * card a visitor can drag gets them too, on its own project.
 */
function derivedSpawnEntries() {
  const entries = [];
  for (const task of dataset.DEMO_ALL_TASKS) {
    if (task.session_id || task.archivedDaysAgo) continue;
    const lane = laneOf(task);
    if (!lane || lane.role === 'done') continue;
    const project = ALL_PROJECTS.find((candidate) => candidate.id === task.projectId);
    // A task pin wins, then the column's own agent, then the project default (the app's order).
    const agent = task.agent || lane.agent || project.default_agent;
    // The default spawn_agent template is {{title}}{{description}}{{attachments}}, and the
    // description resolver prefixes ": " (src/main/agent/shared/task-template-resolvers.ts).
    const prompt = task.description ? `${task.title}: ${task.description}` : task.title;
    const modes = lane.role === 'todo' ? ['plan', 'acceptEdits'] : [lane.permission_mode || 'acceptEdits'];
    for (const permissionMode of modes) {
      entries.push({
        kind: 'spawn',
        file: `spawn-${task.id}-${permissionMode}.json`,
        taskId: task.id,
        permissionMode,
        project: project.name,
        agent,
        mode: captureMode(agent, permissionMode),
        model: bootModel(agent, project),
        prompt,
        stopAfter: SPAWN_BOOT_SECONDS,
      });
    }
  }
  return entries;
}

/**
 * The Command Terminal boots: the project's default agent, no prompt, two per project. A new
 * terminal's window opens alone or tiled beside the project's existing terminal, and the two
 * sizes differ enough that a boot recorded at one breaks at the other (an inline TUI's repaint
 * lands on wrapped rows), so each layout has its own recording and the frame picks one at
 * spawn time.
 */
function derivedTerminalEntries() {
  return ALL_PROJECTS.flatMap((project) => ['single', 'tiled'].map((layout) => ({
    kind: 'terminal',
    layout,
    file: layout === 'single' ? `terminal-${project.id}.json` : `terminal-${project.id}-tiled.json`,
    projectId: project.id,
    project: project.name,
    agent: project.default_agent,
    mode: captureMode(project.default_agent, 'acceptEdits'),
    model: bootModel(project.default_agent, project),
    prompt: '',
    stopAfter: TERMINAL_BOOT_SECONDS,
  })));
}

/**
 * The resume boots: every Claude task session the manifest records, resumed on its own
 * conversation. A resume waits for the user once the conversation is reprinted, so it stops on
 * the output going quiet rather than at a fixed second (a long conversation reprints for longer).
 */
function derivedResumeEntries() {
  return manifest.captures.flatMap((entry) => {
    // The sample install's sessions only: a scene-only session ran in its task's worktree against a
    // preview, and its resume is not a boot the frame plays.
    const session = dataset.DEMO_SESSIONS.find((candidate) => candidate.id === entry.sessionId);
    if (entry.agent !== 'claude' || !session || !session.taskId || session.transient) return [];
    return [{
      kind: 'resume',
      file: `resume-${session.id}.json`,
      sessionId: session.id,
      recording: entry.file,
      project: entry.project,
      agent: 'claude',
      mode: captureMode('claude', session.permissionMode),
      model: session.model?.id,
      prompt: '',
      min: 5,
      idle: 4,
    }];
  });
}

/**
 * The browser sends: a session's conversation resumed and sent the Browser pane's note. It waits
 * for the reprint to go quiet, pastes, and records until the reply goes quiet, which for a reply
 * that edits and checks code can run past the default.
 */
function browserSendEntries() {
  return (manifest.browserSends ?? []).map((send) => {
    const session = dataset.DEMO_SESSIONS.find((candidate) => candidate.id === send.sessionId);
    if (!session) throw new Error(`[matrix] browserSends names ${send.sessionId}, which the dataset does not seed`);
    if (!(send.guestSize?.width > 0 && send.guestSize?.height > 0)) throw new Error(`[matrix] ${send.file} has no guestSize to capture the guest page at`);
    return {
      kind: 'send',
      ...send,
      agent: 'claude',
      mode: captureMode('claude', session.permissionMode),
      model: send.model ?? session.model?.id,
      prompt: '',
      min: 5,
      idle: 6,
      timeout: send.timeout ?? 300,
    };
  });
}

/**
 * The artifact sends: notes from the Artifacts view, each asking the task's agent for the next
 * version of the canvas its recording saved, in the manifest's order. They run in one
 * conversation, so each resumes the conversation the one before it left, and its reply is cut on
 * its first save (`stopWhen`), the way the first turn was: a save from the rig's own terminal is in
 * no turn main knows, so each later save would make another version.
 */
function artifactSendEntries() {
  return (manifest.artifactSends ?? []).map((send, index) => {
    const source = manifest.captures.find((capture) => capture.file === send.recording);
    if (!source || !source.mcp || !source.artifact) throw new Error(`[matrix] artifactSends names ${send.recording}, which is no artifact recording in the manifest`);
    const namesScene = Boolean(send.scene);
    const namesNote = Boolean(send.note);
    if (namesScene === namesNote) throw new Error(`[matrix] ${send.file} names its note by a scene that adds it or as typed text, one of the two`);
    return {
      kind: 'artifactSend',
      ...send,
      order: index,
      agent: 'claude',
      mode: source.mode,
      mcp: true,
      artifact: true,
      claudeSettings: source.claudeSettings,
      prompt: '',
      min: 5,
      idle: 6,
      timeout: send.timeout ?? 600,
      stopWhen: send.stopWhen,
      // Always: every reply copies the version's files and edits them, which Claude asks about.
      answerYes: true,
    };
  });
}

/**
 * Put a session's recorded edits back on a freshly reset tree, so a resumed conversation finds the
 * code it says it wrote (scripts/lib/demo-browser-send.mjs).
 */
function applySessionEdits(recordingFile, cwd) {
  const recording = JSON.parse(fs.readFileSync(path.join(fixturesDir, recordingFile), 'utf-8'));
  const { applied, skipped } = applyRecordedChanges(recording, cwd);
  console.error(`[matrix] ${recordingFile}: ${applied.length} recorded edit(s) applied`);
  for (const filePath of skipped) console.error(`[matrix] ${recordingFile}: ${filePath} was recorded without its text (binary or oversized), so the tree keeps its committed copy`);
}

/**
 * What Send hands the agent, built the way main builds it: the guest page captured at the pane's
 * size and written under the project's .kangentic/sessions/<session>/captures/ (kept out of git's
 * view through the clone's own info/exclude, so the agent's diff never shows it), and the prompt
 * main's buildPromptPayload writes around the note. Returns the payload file for --paste-file.
 * A failure part way undoes what was written before it, since `git clean` leaves an excluded
 * `.kangentic/` in place for the next entry.
 */
async function prepareBrowserSend(entry, cwd) {
  const projectGuest = dataset.DEMO_PROJECTS.find((project) => project.name === entry.project)?.guest_page;
  if (!projectGuest) throw new Error(`[matrix] ${entry.project} has no guest page to capture`);
  const restoreExclude = excludeFromGit(cwd, '.kangentic/');
  const payloadPath = path.join(os.tmpdir(), `kangentic-browser-send-${entry.sessionId}.txt`);
  const cleanup = () => {
    fs.rmSync(path.join(cwd, '.kangentic'), { recursive: true, force: true });
    restoreExclude();
    fs.rmSync(payloadPath, { force: true });
  };
  try {
    const captureDir = path.join(cwd, '.kangentic', 'sessions', entry.captureSessionId, 'captures');
    fs.mkdirSync(captureDir, { recursive: true });
    const pngPath = path.join(captureDir, `capture-${Date.now()}.png`);
    // Bundled Chromium with Playwright's default arguments, so no extension draws into the page
    // (tests/unit/demo-launches-no-extensions.test.ts).
    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch({ headless: true });
    try {
      // The size the Browser pane shows the guest at in the browser scene, which the demo tier
      // measures against the manifest's guestSize.
      const page = await browser.newPage({ viewport: entry.guestSize });
      await page.goto(pathToFileURL(path.join(repoRoot, 'demo', 'guest', projectGuest)).href);
      await page.screenshot({ path: pngPath });
    } finally {
      await browser.close();
    }

    const payloadModule = await importTsModule(path.join(repoRoot, 'src', 'main', 'ipc', 'handlers', 'browser-payload.ts'));
    const relativePngPath = path.relative(cwd, pngPath);
    const payload = payloadModule.buildPromptPayload(
      { sessionId: entry.captureSessionId, taskId: entry.sessionId, cwd, url: entry.url, pngBase64: '', annotations: [], viewport: null, selectedText: '', note: entry.note },
      relativePngPath,
    );
    fs.writeFileSync(payloadPath, payload);
    console.error(`[matrix] ${entry.file}: payload\n${payload}`);
    return { payloadPath, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * The Claude conversation a recording made, found by its trail uuids (each is a transcript entry's
 * uuid) in Claude's history for the directory the recording ran in. Claude names that history
 * directory by the path with every non-alphanumeric character replaced by a dash.
 */
function recordedClaudeHistory(recordingFile, cwd) {
  // A session whose own capture failed this run may have no recording yet. That skips its resume,
  // as a missing conversation does, rather than ending the matrix.
  let recording;
  try {
    recording = JSON.parse(fs.readFileSync(path.join(fixturesDir, recordingFile), 'utf-8'));
  } catch (error) {
    console.error(`[matrix] ${recordingFile}: unreadable (${error.message})`);
    return null;
  }
  const uuids = (recording.messageTrail || []).map((line) => line.uuid).filter(Boolean);
  if (uuids.length === 0) return null;
  const historyDir = claudeHistoryFolder(os.homedir(), cwd);
  if (!fs.existsSync(historyDir)) return null;
  for (const name of fs.readdirSync(historyDir)) {
    if (!name.endsWith('.jsonl')) continue;
    const historyFile = path.join(historyDir, name);
    const text = fs.readFileSync(historyFile, 'utf-8');
    if (uuids.some((uuid) => text.includes(uuid))) return { sessionId: name.slice(0, -'.jsonl'.length), historyFile };
  }
  return null;
}

/**
 * The rig ends every recording with the adapter's exit sequence, and Claude logs a typed /exit
 * into the conversation: a caveat entry, the command, and its "Goodbye!". A resume reprints the
 * conversation, so it would end on the rig's /exit, which was never part of the session (the
 * recording itself drops the exit sequence's frames). Those three entries close the parent chain,
 * so dropping them leaves the conversation whole.
 */
function withoutRigExit(historyText) {
  const lines = historyText.split('\n');
  let exitIndex = -1;
  lines.forEach((line, index) => { if (line.includes('<command-name>/exit</command-name>')) exitIndex = index; });
  if (exitIndex === -1) return historyText;
  const drop = new Set([exitIndex]);
  if (exitIndex > 0 && lines[exitIndex - 1].includes('local-command-caveat')) drop.add(exitIndex - 1);
  if (lines[exitIndex + 1] && lines[exitIndex + 1].includes('<local-command-stdout>')) drop.add(exitIndex + 1);
  return lines.filter((_, index) => !drop.has(index)).join('\n');
}

/**
 * The conversation the artifact sends resume, as it was before the first of them: they run in one
 * conversation, each on the one the last left, so it is put back once, as the process exits. An
 * exit hook rather than a line after the matrix, so a throw between two sends still puts it back:
 * the committed trails and transcripts came from that file.
 */
const artifactSendHistory = { file: null, original: null };

function keepArtifactSendHistory(historyFile) {
  if (artifactSendHistory.file !== null) return;
  artifactSendHistory.file = historyFile;
  artifactSendHistory.original = fs.readFileSync(historyFile);
  process.once('exit', () => fs.writeFileSync(artifactSendHistory.file, artifactSendHistory.original));
}

/**
 * Release a seeded preview. A cleanup that fails is reported, not fatal: the next `mcp` capture
 * releases the board and worktree again before it seeds, and the recording is already written.
 */
async function releaseMcp(mcp, label) {
  if (!mcp) return;
  try {
    await mcp.cleanup();
  } catch (error) {
    console.error(`[matrix] ${label}: cleanup failed (${error.message ?? error}); the next mcp capture retries it`);
  }
}

/** The design guide the preview's Settings hold, or the default, as main reads it for a note. */
async function previewDesignGuide(port) {
  const artifacts = await evaluateInPreview(port, 'window.electronAPI.config.get().then((config) => config.artifacts ?? null)');
  const guides = await importTsModule(path.join(repoRoot, 'src', 'shared', 'artifacts', 'design-guide-changes.ts'));
  return guides.designGuideInEffect(artifacts ?? undefined);
}

/**
 * Each version's still as main renders it for the Timeline's cards (a JPEG, artifact-still.ts),
 * beside the recording. The preview's store holds the record under its own task: the one an agent
 * just saved, or the committed recording placed there (--artifact-stills). Every still is drawn
 * before the folder is replaced, so a draw that fails leaves the committed stills as they were.
 */
async function writeArtifactStills(mcp, artifactId) {
  const record = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'artifacts', artifactId, 'artifact.json'), 'utf-8'));
  const stills = [];
  for (const version of record.versions) {
    const dataUrl = await evaluateInPreview(mcp.port, `window.electronAPI.localArtifacts.still(${JSON.stringify(mcp.previewTaskId)}, ${JSON.stringify(artifactId)}, ${JSON.stringify(mcp.projectId)}, ${version.number})`, 120_000);
    const match = typeof dataUrl === 'string' ? dataUrl.match(/^data:image\/jpeg;base64,(.+)$/) : null;
    if (!match) throw new Error(`[matrix] the preview drew no JPEG still for v${version.number} (${typeof dataUrl === 'string' ? dataUrl.slice(0, 24) : String(dataUrl)})`);
    stills.push({ name: `v${version.number}.jpg`, bytes: Buffer.from(match[1], 'base64') });
  }
  // Each board as Copy image draws it (src/devtools/main/artifact-picture-route.ts), the PNG the web
  // demo's Copy puts on a visitor's clipboard. Answered by the route, so the clipboard is not touched.
  const pictures = [];
  for (const version of record.versions) {
    const manifest = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'artifacts', artifactId, `v${version.number}`, 'canvas.json'), 'utf-8'));
    for (let board = 0; board < manifest.boards.length; board += 1) {
      const drawn = await postToPreview(mcp.port, '/artifact-picture', { projectId: mcp.projectId, taskId: mcp.previewTaskId, artifactId, version: version.number, board }, 120_000);
      if (typeof drawn?.png !== 'string') throw new Error(`[matrix] the preview drew no picture of board ${board} in v${version.number}`);
      pictures.push({ name: `v${version.number}-${board}.png`, bytes: Buffer.from(drawn.png, 'base64') });
    }
  }
  const outDir = path.join(fixturesDir, 'artifact-stills', artifactId);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const still of stills) fs.writeFileSync(path.join(outDir, still.name), still.bytes);
  console.error(`[matrix] ${stills.length} still(s) written to ${outDir}`);
  const picturesDir = path.join(fixturesDir, 'artifact-pictures', artifactId);
  fs.rmSync(picturesDir, { recursive: true, force: true });
  fs.mkdirSync(picturesDir, { recursive: true });
  for (const picture of pictures) fs.writeFileSync(path.join(picturesDir, picture.name), picture.bytes);
  console.error(`[matrix] ${pictures.length} board picture(s) written to ${picturesDir}`);
}

/**
 * --artifact-stills: the stills drawn again from the committed recording, with no agent turn. The
 * last send's entry names the task and artifact; the record is placed as it was read back.
 */
async function redrawArtifactStills(entry, root) {
  let mcp = null;
  try {
    mcp = await prepareMcpCapture({ repoRoot, dataset, entry, root });
    placeArtifact({ fixtureFolder: path.join(fixturesDir, 'artifacts', entry.artifactId), storeRoot: mcp.artifactStoreRoot, previewTaskId: mcp.previewTaskId });
    await writeArtifactStills(mcp, entry.artifactId);
    return 0;
  } catch (error) {
    console.error(`[matrix] ${entry.artifactId} stills: ${error.message ?? error}`);
    return 'stills';
  } finally {
    await releaseMcp(mcp, `${entry.artifactId} stills`);
  }
}

/**
 * One artifact send (artifactSendEntries): the conversation resumed in its task's worktree against
 * a seeded preview holding the recording so far, the note pasted as main pastes it, and the version
 * the agent saved read back with its still. Returns the matrix's status code.
 */
async function runArtifactSend(entry, root) {
  const session = dataset.findDemoSession(entry.sessionId);
  const task = session && dataset.DEMO_ALL_TASKS.find((candidate) => candidate.id === session.taskId);
  if (!task || !task.worktree_folder) {
    console.error(`[matrix] ${entry.file}: ${entry.sessionId}'s task has no worktree to resume in`);
    return 'prepare';
  }
  const worktree = path.join(root, '.kangentic', 'worktrees', task.worktree_folder);
  const historyFile = claudeHistoryFile(os.homedir(), worktree, entry.captureSessionId);
  if (!fs.existsSync(historyFile)) {
    console.error(`[matrix] ${entry.file}: no conversation ${entry.captureSessionId} in Claude's history for ${worktree}; re-recording the first turn is the owner's call`);
    return 'no conversation';
  }
  keepArtifactSendHistory(historyFile);
  const historyText = withoutRigExit(fs.readFileSync(historyFile, 'utf-8'));
  fs.writeFileSync(historyFile, historyText);

  const fixtureFolder = path.join(fixturesDir, 'artifacts', entry.artifactId);
  const previous = JSON.parse(fs.readFileSync(path.join(fixtureFolder, 'artifact.json'), 'utf-8'));
  const newest = Math.max(...previous.versions.map((version) => version.number));
  if (newest !== entry.version) {
    // The committed record already holds every send's version, so the sends re-record only after
    // the first turn does: its capture writes the record back to v1 (a new conversation, whose id
    // goes in the manifest's artifactSends).
    console.error(`[matrix] ${entry.file}: the note is on v${entry.version}, and the recording so far ends at v${newest}; re-record the first turn (${entry.recording}), then the sends in order`);
    return 'prepare';
  }
  let mcp = null;
  let payloadFile = null;
  try {
    const input = entry.scene
      ? await sceneSendInput(repoRoot, entry.scene)
      : await typedSendInput(repoRoot, entry.artifactId, entry.note, entry.version);
    if (input.artifactId !== entry.artifactId || input.version !== entry.version) {
      throw new Error(`[matrix] ${entry.file}: the view sent notes on ${input.artifactId} v${input.version}, not ${entry.artifactId} v${entry.version}`);
    }
    mcp = await prepareMcpCapture({ repoRoot, dataset, entry, root });
    const { placed, folder } = placeArtifact({ fixtureFolder, storeRoot: mcp.artifactStoreRoot, previewTaskId: mcp.previewTaskId, pendingPrompt: pendingPromptOf(input) });
    // The guide rides a conversation's first note, and a column's message that names it.
    const guide = historyText.includes('<design_guide>') ? null : await previewDesignGuide(mcp.port);
    const payload = await artifactNotesPayload({ repoRoot, placed, artifactFolder: folder, input, guide });
    payloadFile = writePayloadFile(payload, `${entry.sessionId}-${entry.order}`);
    console.error(`[matrix] ${entry.file}: payload\n${payload}`);
    const code = await runCapture(entry, mcp.cwd, [...mcp.args, '--resume', entry.captureSessionId, '--paste-file', payloadFile.payloadPath]);
    if (code !== 0) return code;
    const recording = JSON.parse(fs.readFileSync(path.join(fixturesDir, entry.file), 'utf-8'));
    if (recording.stopReason !== 'stop-when' || !recording.paste) throw new Error(`[matrix] ${entry.file}: the reply ended on ${recording.stopReason}, not on its save`);
    // The Send the view made, kept beside the paste it became: a scene's Send plays only for these
    // notes (demo/artifact-send.ts), and demo-artifact-send-seeded.test.ts runs that match over it.
    recording.sendInput = input;
    fs.writeFileSync(path.join(fixturesDir, entry.file), JSON.stringify(recording, null, 2), 'utf-8');
    const turnMs = sendTurnMs(recording);
    const { DEMO_FRAME_CLOCK_MS } = await importTsModule(path.join(repoRoot, 'tests', 'captures', 'scenes.ts'));
    await mcp.writeArtifact(path.join(fixturesDir, 'artifacts'), DEMO_FRAME_CLOCK_MS, (saved, frameClockMs) => spaceVersionsByTurn(previous, saved, frameClockMs, turnMs));
    await writeArtifactStills(mcp, entry.artifactId);
    return 0;
  } catch (error) {
    console.error(`[matrix] ${entry.file}: ${error.message ?? error}`);
    return 'artifact';
  } finally {
    if (payloadFile) payloadFile.remove();
    await releaseMcp(mcp, entry.file);
  }
}

/** Run a program in the `--wsl` distro, its output returned, or streamed when `inherit` is set. */
function inDistro(args, { inherit = false } = {}) {
  return execFileSync('wsl.exe', ['-d', wslDistro, '-e', ...args], {
    encoding: 'utf-8',
    env: { ...process.env, WSL_UTF8: '1' },
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

let distroFactsReading = null;
/** The `--wsl` distro's home, as it sees it and as Windows reaches it (the app's own read). */
function distroFacts() {
  if (!distroFactsReading) {
    distroFactsReading = importTsModule(path.join(repoRoot, 'src', 'main', 'agent', 'shared', 'wsl-distro.ts'))
      .then((module) => module.resolveWslDistroFacts(wslDistro));
  }
  return distroFactsReading;
}

/**
 * A `linux` repo's clone in the distro, at the host folder's place under the distro's home, on the
 * commit the manifest pins, under the branch name the repository itself uses. Its task worktrees
 * live in .kangentic/, which git is told to ignore so a reset and a clean leave them be.
 *
 * The clone keeps no remote. On a task's branch Claude Code's footer looks the branch's pull
 * request up on the remote's host, and with no GitHub CLI there it prints "install gh for PR
 * status", a notice about the recording distro that the capture refuses. With no remote it shows
 * no badge and no hint (code.claude.com/docs/en/interactive-mode, PR review status). The pinned
 * commit is fetched from the repository's URL itself, so the clone needs none.
 */
async function prepareLinuxRepo(project, spec) {
  if (!spec.git || !spec.commit || !spec.branch) throw new Error(`[matrix] the linux repo ${project.name} needs git, commit and branch`);
  const facts = await distroFacts();
  const relative = path.posix.relative(HOST_IDENTITY.home, project.remote.path);
  if (relative.startsWith('..')) throw new Error(`[matrix] ${project.name}'s host folder ${project.remote.path} is not under ${HOST_IDENTITY.home}`);
  const root = path.posix.join(facts.homeLinux, relative);
  const share = path.win32.join(facts.homeUnc, ...relative.split('/'));
  if (!fs.existsSync(path.win32.join(share, '.git'))) {
    console.error(`[matrix] ${project.name}: cloning ${spec.git} into the ${wslDistro} distro`);
    inDistro(['git', 'clone', '-q', '--depth', '1', '--no-checkout', spec.git, root], { inherit: true });
  }
  try {
    inDistro(['git', '-C', root, 'cat-file', '-e', `${spec.commit}^{commit}`]);
  } catch {
    console.error(`[matrix] ${project.name}: fetching ${spec.commit}`);
    inDistro(['git', '-C', root, 'fetch', '-q', '--depth', '1', spec.git, spec.commit], { inherit: true });
  }
  inDistro(['git', '-C', root, 'checkout', '-q', '-f', '-B', spec.branch, spec.commit]);
  for (const remote of inDistro(['git', '-C', root, 'remote']).split('\n').map((line) => line.trim()).filter(Boolean)) {
    inDistro(['git', '-C', root, 'remote', 'remove', remote]);
  }
  const excludePath = path.win32.join(share, '.git', 'info', 'exclude');
  const excluded = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : '';
  if (!excluded.split(/\r?\n/).includes('.kangentic/')) {
    fs.mkdirSync(path.win32.dirname(excludePath), { recursive: true });
    fs.writeFileSync(excludePath, `${excluded.trimEnd()}\n.kangentic/\n`.replace(/^\n/, ''));
  }
  console.error(`[matrix] ${project.name}: ${root} in ${wslDistro} at ${spec.branch} ${spec.commit.slice(0, 12)}`);
  return { cwd: share, linux: { root, project, branch: spec.branch } };
}

/**
 * The worktree a session on a `linux` repo runs in, made fresh from the repo's branch as main makes
 * a task's worktree on a host (.kangentic/worktrees/<folder>, the task's own branch). Null for a
 * session whose task has none, and for every boot: a boot runs in the project's folder, as a new
 * terminal does.
 */
function linuxSessionWorktree(entry, repo) {
  if (entry.kind !== 'session') return null;
  const session = dataset.findDemoSession(entry.sessionId);
  const task = session && session.taskId ? dataset.DEMO_ALL_TASKS.find((candidate) => candidate.id === session.taskId) : null;
  if (!task || !task.worktree_folder || !task.branch_name) return null;
  const folder = `${repo.linux.root}/.kangentic/worktrees/${task.worktree_folder}`;
  try {
    inDistro(['git', '-C', repo.linux.root, 'worktree', 'remove', '--force', folder]);
  } catch {
    // Not there yet: the first run of this entry.
  }
  inDistro(['git', '-C', repo.linux.root, 'worktree', 'prune']);
  inDistro(['git', '-C', repo.linux.root, 'worktree', 'add', '-q', '-f', '-B', task.branch_name, folder, task.base_branch || repo.linux.branch]);
  return path.win32.join(repo.cwd, '.kangentic', 'worktrees', task.worktree_folder);
}

/** A scratch repo, and for a `linux` repo where it lives in the distro. */
async function prepareRepo(name, spec) {
  const project = projectNamed(name);
  if (spec.linux) return prepareLinuxRepo(project, spec);
  const target = path.join(scratchRoot, homeRelativePath(project));
  if (fs.existsSync(path.join(target, '.git'))) {
    console.error(`[matrix] ${name}: scratch repo present at ${target}`);
    return { cwd: target, linux: null };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (spec.git) {
    console.error(`[matrix] ${name}: cloning ${spec.git}`);
    execFileSync('git', ['clone', '--depth', '1', spec.git, target], { stdio: 'inherit' });
  } else if (spec.scaffold) {
    // The scaffold's commit plan gives the repo a real history (scripts/lib/demo-scaffold-repo.mjs),
    // the same one the web build's History pane shows, so a session's branch and the base it
    // forks from agree with the fixture scripts/capture-demo-history.mjs writes.
    console.error(`[matrix] ${name}: building scaffold ${spec.scaffold} from its commit plan`);
    buildScaffoldRepo(path.join(repoRoot, spec.scaffold), target);
    if (fs.existsSync(path.join(target, 'package.json'))) {
      console.error(`[matrix] ${name}: npm install`);
      execFileSync('npm', ['install', '--no-audit', '--no-fund', '--silent'], { cwd: target, stdio: 'inherit', shell: process.platform === 'win32' });
    }
  } else {
    throw new Error(`[matrix] repo ${name} has neither git nor scaffold`);
  }
  return { cwd: target, linux: null };
}

/**
 * A scaffold change (the allow-list, say) has to reach an existing scratch copy too; the copy is
 * refreshed from the scaffold and re-committed so a diff is measured against the same tree the
 * repo ships. Untracked build output (node_modules) is kept.
 */
function refreshScaffold(name, spec, target) {
  if (!spec.scaffold) return;
  fs.cpSync(path.join(repoRoot, spec.scaffold), target, { recursive: true });
  // The commit plan describes the repo; it is not a file in it.
  fs.rmSync(path.join(target, 'commits.json'), { force: true });
  stageScaffoldRefresh(target);
  try {
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'Refresh scaffold'], { cwd: target, stdio: 'ignore' });
    console.error(`[matrix] ${name}: scaffold refreshed`);
  } catch {
    // Nothing changed; git commit exits non-zero on an empty index.
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every capture starts from the committed tree so one agent's edits never leak into the next. A
 * `linux` repo is reset by the distro's own git, whose index this computer's git reads differently.
 */
async function resetRepo(repo) {
  const target = repo.cwd;
  // A just-killed agent can still hold a file for a moment on Windows; retry before giving up,
  // and never let a reset failure take the whole matrix down.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const lockPath = path.join(target, '.git', 'index.lock');
      if (fs.existsSync(lockPath)) fs.rmSync(lockPath, { force: true });
      if (repo.linux) {
        inDistro(['git', '-C', repo.linux.root, 'reset', '--hard', '-q']);
        inDistro(['git', '-C', repo.linux.root, 'clean', '-fdq']);
        return;
      }
      execFileSync('git', ['reset', '--hard', '-q'], { cwd: target, stdio: 'ignore' });
      execFileSync('git', ['clean', '-fdq', '-e', 'node_modules'], { cwd: target, stdio: 'ignore' });
      return;
    } catch (error) {
      console.error(`[matrix] reset of ${target} failed (attempt ${attempt}): ${error.message ?? error}`);
      await sleep(2000);
    }
  }
  console.error(`[matrix] ${target} could not be reset; the next capture starts from a dirty tree`);
}

/** The capture script's own default timeout; a manifest entry can raise its own with "timeout". */
const DEFAULT_CAPTURE_TIMEOUT_SECONDS = 240;

/** The capture script's own timeout plus the exit grace, then a hard stop, so a stuck PTY handle can never stall the matrix. */
function captureWatchdogMs(entry) {
  return ((entry.timeout || DEFAULT_CAPTURE_TIMEOUT_SECONDS) + 90) * 1000;
}

/**
 * The PTY size a recording is made at: the size of the surface it plays on, from the manifest's
 * geometry. A replay cannot renegotiate the size the way a live PTY does, so a full-screen TUI
 * only reproduces at its recorded size, and a row-based renderer wraps and pads at the recorded
 * width and height; recorded at the surface's size, both look as the desktop would.
 */
function geometryFor(entry) {
  if (entry.cols && entry.rows) return { cols: entry.cols, rows: entry.rows };
  const geometry = manifest.geometry;
  // The rows follow the agent: a surface's context bar is two rows for Claude (the account's
  // rate-limit pills) and one for every other agent, which is two more terminal rows.
  const forAgent = (surface) => ({ cols: surface.cols, rows: (surface.rowsByAgent && surface.rowsByAgent[entry.agent]) || surface.rows });
  if (entry.kind === 'session') {
    const session = dataset.findDemoSession(entry.sessionId);
    const transient = !!(session && session.transient);
    // The tiled variant of a session records at the width its window has beside another
    // (windows-tiled, command-terminal-tiled in tests/captures/scenes.ts).
    if (entry.layout === 'tiled') return forAgent(transient ? geometry.commandTerminalTiled : geometry.taskWindowTiled);
    return forAgent(transient ? geometry.commandTerminal : geometry.taskWindow);
  }
  if (entry.kind === 'terminal') return forAgent(entry.layout === 'tiled' ? geometry.commandTerminalTiled : geometry.commandTerminal);
  // A browser send plays in the terminal beside the Browser pane, which is a tiled pane's width.
  if (entry.kind === 'send') return forAgent(geometry.taskWindowTiled);
  if (entry.kind === 'workflow') return forAgent(geometry.workflowAgentPane);
  return forAgent(geometry.taskWindow);
}

/** Does this capture record a transient session: a Command Terminal, or a workflow's own agent? */
function isTransientCapture(entry) {
  if (entry.kind === 'terminal' || entry.kind === 'workflow') return true;
  if (entry.kind !== 'session') return false;
  const session = dataset.findDemoSession(entry.sessionId);
  return !!(session && session.transient);
}

function runCapture(entry, cwd, extraArgs = []) {
  const out = path.join(fixturesDir, entry.file);
  const { cols, rows } = geometryFor(entry);
  const args = [
    path.join(repoRoot, 'scripts', 'capture-agent-scrollback.js'),
    '--agent', entry.agent, '--cwd', cwd, '--project', entry.project, '--prompt', entry.prompt, '--out', out,
    '--cols', String(cols), '--rows', String(rows),
    ...extraArgs,
  ];
  if (entry.mode) args.push('--mode', entry.mode);
  // The model the session runs on, where the CLI takes one. A card names the model its recording
  // prints, so an agent left on a vague default ("auto") names nothing a Kangentic session can be.
  if (entry.model) args.push('--model', entry.model);
  // A slower agent needs longer than the capture script's default before it is cut: a recording
  // that stops on "timeout" ends mid-work, which is a working session's shape, not an idle one's.
  if (entry.timeout) args.push('--timeout', String(entry.timeout));
  if (entry.stopAfter) args.push('--stop-after', String(entry.stopAfter));
  if (entry.stopWhen) args.push('--stop-when', entry.stopWhen);
  // An artifact send's reply copies and edits files, which Claude asks the owner about.
  if (entry.answerYes) args.push('--answer-yes');
  // The user's answer to the reply's choices, typed once the first turn ends.
  if (entry.followUp) args.push('--follow-up', entry.followUp);
  if (entry.min) args.push('--min', String(entry.min));
  if (entry.idle) args.push('--idle', String(entry.idle));
  // A resume boot records the CLI reprinting a conversation the paused session's card already
  // carries the trail of, so it derives none of its own.
  if (entry.kind === 'resume') args.push('--resume', entry.resume, '--no-message-trail');
  // A browser send resumes the conversation too, but what the agent says after the note is new,
  // and it is the card's newest message once the reply lands, so it keeps its trail.
  if (entry.kind === 'send') args.push('--resume', entry.resume);
  // Which sessions are transient is the dataset's fact, not something the capture script can see
  // from a prompt, so the decision is made here. MessageTrailTracker skips a transient session, so
  // a Command Terminal shows no message trail on the desktop and must show none in the demo. A
  // tiled variant carries none either: the card follows the single recording, and a trail from
  // a second run of the prompt would be a line no card ever shows.
  if (isTransientCapture(entry) || entry.layout === 'tiled') args.push('--no-message-trail');
  // The agent's transcript, for the conversation viewer, beside the single recording only.
  if (entry.transcript && entry.layout !== 'tiled') args.push('--transcript-out', path.join(fixturesDir, 'transcripts', entry.file));
  if (entry.kind === 'session' && entry.layout !== 'tiled') {
    // The frame at the moment the live frame opens this session at, when it is shown as working.
    // A tiled variant keeps none: it plays on the single recording's clock, so the frame a still
    // paints for it is derived from its own frame timeline at the single's opening offset
    // (loadDemoTiledFrames in tests/captures/helpers/demo-scrollback.ts).
    const session = dataset.findDemoSession(entry.sessionId);
    const liveTail = (session && session.liveTailMs) || manifest.liveTailMs;
    if (liveTail) args.push('--live-tail', String(liveTail));
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    let watchdogFired = false;
    const watchdog = setTimeout(() => {
      watchdogFired = true;
      console.error(`[matrix] ${entry.file}: watchdog fired, stopping the capture process`);
      child.kill();
    }, captureWatchdogMs(entry));
    child.on('exit', (code) => {
      clearTimeout(watchdog);
      // A recording written before a forced stop still counts. A file left over from an earlier
      // run does not: a capture that hung before writing would otherwise report the stale
      // recording as captured, and the stale one would ship.
      const written = fs.existsSync(out) && fs.statSync(out).mtimeMs >= startedAt;
      if (watchdogFired && !written) console.error(`[matrix] ${entry.file}: no recording written; the earlier file, if any, is unchanged`);
      resolve(code === 0 || written ? 0 : (watchdogFired ? 'watchdog' : (code ?? 1)));
    });
  });
}

/**
 * The sessions, each once at its own surface and, where the manifest names a `tiled` sibling,
 * once more at the tiled width under that file name. The sibling is the same prompt run again,
 * so it inherits everything but the file and the geometry; the seed shows the two by the width
 * a window mounts at and keeps the session's clock, trail and diff on the single one.
 */
function sessionEntries() {
  return manifest.captures.flatMap((entry) => {
    const single = { kind: 'session', layout: 'single', ...entry };
    if (!entry.tiled) return [single];
    return [single, { ...single, layout: 'tiled', file: entry.tiled, tiled: undefined }];
  });
}

/**
 * A workflow's own agent, launched in the desktop's default mode on the project's checkout. Its
 * prompt is the first message the preview builds, so the entry carries none.
 */
function workflowAgentEntries() {
  return (manifest.workflowAgents ?? []).map((entry) => ({ kind: 'workflow', mode: 'default', prompt: '', ...entry }));
}

const entries = [
  ...sessionEntries(),
  ...derivedSpawnEntries(),
  ...derivedTerminalEntries(),
  ...derivedResumeEntries(),
  ...browserSendEntries(),
  ...artifactSendEntries(),
  ...workflowAgentEntries(),
];
console.error(`[matrix] ${entries.filter((entry) => entry.kind === 'session').length} sessions (${manifest.captures.length} in the manifest, the rest tiled variants), ${entries.filter((entry) => entry.kind === 'spawn').length} spawn boots, ${entries.filter((entry) => entry.kind === 'terminal').length} terminal boots, ${entries.filter((entry) => entry.kind === 'resume').length} resume boots, ${entries.filter((entry) => entry.kind === 'send').length} browser sends, ${entries.filter((entry) => entry.kind === 'artifactSend').length} artifact sends`);

const refreshed = new Set();
const results = [];
for (const entry of entries) {
  if (only && !only.split(',').some((needle) => entry.file.includes(needle))) continue;
  const outPath = path.join(fixturesDir, entry.file);
  if (skipExisting && fs.existsSync(outPath)) {
    console.error(`[matrix] ${entry.file}: exists, skipped`);
    results.push({ file: entry.file, status: 'skipped' });
    continue;
  }
  if (artifactStillsOnly && entry.kind !== 'artifactSend') continue;
  const spec = manifest.repos[entry.project];
  if (spec.linux && !wslDistro) {
    console.error(`[matrix] ${entry.file}: ${entry.project} records in a WSL distro; name it with --wsl <distro>. Skipped`);
    results.push({ file: entry.file, status: 'needs --wsl' });
    continue;
  }
  if (spec.linux && (entry.mcp || entry.kind === 'resume' || entry.kind === 'send' || entry.kind === 'workflow')) {
    console.error(`[matrix] ${entry.file}: a ${entry.kind}${entry.mcp ? ' with MCP' : ''} capture has no launch through a distro; skipped`);
    results.push({ file: entry.file, status: 'failed (no distro launch)' });
    continue;
  }
  const repo = await prepareRepo(entry.project, spec);
  const cwd = repo.cwd;
  if (!refreshed.has(entry.project)) {
    refreshScaffold(entry.project, spec, cwd);
    refreshed.add(entry.project);
  }
  let history = null;
  if (entry.kind === 'resume' || entry.kind === 'send') {
    history = recordedClaudeHistory(entry.recording, cwd);
    if (!history) {
      console.error(`[matrix] ${entry.file}: no conversation in Claude's history carries ${entry.recording}'s trail; skipped`);
      results.push({ file: entry.file, status: 'skipped' });
      continue;
    }
    entry.resume = history.sessionId;
  }
  await resetRepo(repo);
  console.error(`\n[matrix] ${entry.file}: ${entry.agent} on ${entry.project}${entry.kind === 'session' ? '' : ` (${entry.kind} boot)`}`);
  if (entry.kind === 'artifactSend') {
    const lastSend = entry.order === (manifest.artifactSends ?? []).length - 1;
    if (artifactStillsOnly && !lastSend) {
      results.push({ file: entry.file, status: 'skipped (--artifact-stills draws from the last send)' });
      continue;
    }
    const code = artifactStillsOnly ? await redrawArtifactStills(entry, cwd) : await runArtifactSend(entry, cwd);
    results.push({ file: entry.file, status: code === 0 ? 'captured' : `failed (${code})` });
    await resetRepo(repo);
    continue;
  }
  // A resume records against the history file with the rig's /exit dropped, and the original goes
  // back byte for byte afterwards, which also undoes whatever the resume appended: the committed
  // trails and transcripts were derived from that file.
  const originalHistory = history ? fs.readFileSync(history.historyFile) : null;
  if (history) fs.writeFileSync(history.historyFile, withoutRigExit(originalHistory.toString('utf-8')));
  // An entry whose agent calls Kangentic's own MCP tools runs in its task's worktree against a
  // seeded preview (scripts/lib/demo-mcp-capture.mjs), after an unrecorded run leaves the work it
  // reviews. A preview that is not running, or that refuses the bridge, fails this entry loudly,
  // and the matrix goes on to the next one.
  let mcp = null;
  let send = null;
  let code;
  try {
    if (entry.kind === 'send') {
      try {
        applySessionEdits(entry.recording, cwd);
        send = await prepareBrowserSend(entry, cwd);
      } catch (error) {
        console.error(`[matrix] ${entry.file}: ${error.message ?? error}`);
        code = 'prepare';
      }
    }
    if (entry.mcp || entry.kind === 'workflow') {
      try {
        mcp = entry.kind === 'workflow'
          ? await prepareWorkflowAgentCapture({ repoRoot, dataset, entry, root: cwd })
          : await prepareMcpCapture({ repoRoot, dataset, entry, root: cwd });
      } catch (error) {
        console.error(`[matrix] ${entry.file}: ${error.message ?? error}`);
        code = 'prepare';
      }
    }
    // A workflow agent's prompt is the first message the preview built for its workflow.
    if (mcp && mcp.prompt !== undefined) entry.prompt = mcp.prompt;
    if (code === undefined && repo.linux) {
      // In the distro, in the task's worktree where it has one; the clone stands for the host folder.
      try {
        const worktree = linuxSessionWorktree(entry, repo);
        const distroArgs = ['--wsl', wslDistro, '--demo-path', repo.linux.project.remote.path, ...(worktree ? ['--scratch-root', cwd] : [])];
        code = await runCapture(entry, worktree || cwd, distroArgs);
      } catch (error) {
        console.error(`[matrix] ${entry.file}: ${error.message ?? error}`);
        code = 'prepare';
      }
    }
    if (code === undefined) {
      if (mcp) code = await runCapture(entry, mcp.cwd, mcp.args);
      else if (send) code = await runCapture(entry, cwd, ['--paste-file', send.payloadPath]);
      else code = await runCapture(entry, cwd);
    }
    // The plan is read before the cleanup drops the project that holds it.
    if (code === 0 && mcp && mcp.writePlan) {
      try {
        await mcp.writePlan(path.join(fixturesDir, 'workflow-plans', `${entry.workflowId}.json`));
      } catch (error) {
        console.error(`[matrix] ${entry.file}: the plan could not be read back (${error.message ?? error})`);
        code = 'plan';
      }
    }
    // The artifact an artifact entry's agent saved, read back the same way and for the same reason.
    if (code === 0 && mcp && mcp.writeArtifact) {
      try {
        // Its times are moved to the instant every frame opens at, which the scene registry declares.
        const { DEMO_FRAME_CLOCK_MS } = await importTsModule(path.join(repoRoot, 'tests', 'captures', 'scenes.ts'));
        await mcp.writeArtifact(path.join(fixturesDir, 'artifacts'), DEMO_FRAME_CLOCK_MS);
      } catch (error) {
        console.error(`[matrix] ${entry.file}: the artifact could not be read back (${error.message ?? error})`);
        code = 'artifact';
      }
    }
  } finally {
    if (history) fs.writeFileSync(history.historyFile, originalHistory);
    if (send) send.cleanup();
    await releaseMcp(mcp, entry.file);
  }
  results.push({ file: entry.file, status: code === 0 ? 'captured' : `failed (${code})` });
  await resetRepo(repo);
}

// --artifact-stills draws from the last send's entry, which --only can leave out.
if (artifactStillsOnly && !results.some((result) => result.status === 'captured' || result.status.startsWith('failed'))) {
  console.error(`[matrix] --artifact-stills drew nothing: no artifact send's last entry ran${only ? ` (--only ${only} left it out)` : ''}`);
}

console.error('\n[matrix] summary');
for (const result of results) console.error(`  ${result.status.padEnd(12)} ${result.file}`);
