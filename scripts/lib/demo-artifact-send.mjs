/**
 * The half of a recorded Artifacts note that is not the terminal (scripts/capture-demo-sessions.mjs,
 * the manifest's `artifactSends`). A note the owner sends from the Artifacts view asks the task's
 * agent for the next version of a canvas. Main writes the notes onto the artifact as its pending
 * prompt, pastes buildNotesMessage into the agent, and the agent's save takes that prompt as the new
 * version's (src/main/artifacts/local/artifact-delivery.ts). The capture rig runs the agent in a
 * terminal of its own, so each step main takes is taken here, through main's and the renderer's own
 * modules:
 *
 * - the send input is the renderer's: read from the built web demo's Send over the mock for a note
 *   with a mark, or the notes model's own conversion for one typed with none;
 * - the artifact the agent saves over is the recording so far, placed in the preview's store under
 *   the task the preview seeded, with the notes pending as `keepingPrompt` writes them;
 * - the payload is main's buildNotesMessage, with the design guide when the conversation has not
 *   had it, the version's folder and board files as `notedFiles` gives them, and no picture. The
 *   view's picture is the webview stand-in's blank image in a browser, and main sends this same
 *   message, notes in words and no picture, when a capture does not arrive.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { importTsModule } from './bundle-ts-module.mjs';
import { ARTIFACT_SAVED_BEFORE_FRAME_MS } from './demo-mcp-capture.mjs';

/** The folder Claude keeps a working directory's conversations in, named after `cwd`. */
export function claudeHistoryFolder(homeDir, cwd) {
  return path.join(homeDir, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** The conversation file Claude keeps for a session id, in `cwd`'s folder. */
export function claudeHistoryFile(homeDir, cwd, conversationId) {
  return path.join(claudeHistoryFolder(homeDir, cwd), `${conversationId}.jsonl`);
}

/**
 * What the Artifacts view sends for the note a scene adds: the scene booted from the built demo as
 * a still, which plays its choreography up to the pose (the note on the unsent list), then Send
 * pressed, and the input the mock's localArtifacts.send received read back. The picture is
 * dropped (module comment).
 */
export async function sceneSendInput(repoRoot, sceneName) {
  const { startDemoServer } = await import(pathToFileURL(path.join(repoRoot, 'demo', 'static-server.mjs')).href);
  const { chromium } = await import('@playwright/test');
  const server = await startDemoServer({ distDir: path.join(repoRoot, 'dist', 'demo') });
  let browser = null;
  try {
    // Bundled Chromium with Playwright's default arguments (tests/unit/demo-launches-no-extensions.test.ts).
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${server.url}?view=${encodeURIComponent(sceneName)}&still=1&embed=1`);
    await page.waitForSelector('html[data-demo-ready="1"]', { timeout: 30_000 });
    await page.click('[data-testid="artifact-notes-send"]:not([disabled])', { timeout: 15_000 });
    await page.waitForFunction(() => (window.__mockArtifactSends || []).length > 0, null, { timeout: 15_000 });
    const sends = await page.evaluate(() => window.__mockArtifactSends);
    if (sends.length !== 1) throw new Error(`[artifact-send] ${sceneName}'s Send made ${sends.length} sends; one is expected`);
    const { capturePngBase64: _picture, ...input } = sends[0].input;
    return input;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

/**
 * What the view sends for text typed in its message box with no mark, on `version`: the notes
 * model's own addNote, notesToSend and notesVersion, which the view calls on Send.
 */
export async function typedSendInput(repoRoot, artifactId, text, version) {
  const model = await importTsModule(path.join(repoRoot, 'src', 'renderer', 'components', 'artifacts', 'view', 'artifact-notes-model.ts'));
  const draft = model.addNote({ notes: [], pending: null }, text, version, 'typed-note');
  return {
    kind: 'notes',
    artifactId,
    version: model.notesVersion(draft, version),
    notes: model.notesToSend(draft),
    images: [],
  };
}

/** The notes as main keeps them for the next version's prompt (`keepingPrompt`). */
export function pendingPromptOf(input) {
  return input.notes.map((note) => note.text.trim());
}

/**
 * Put the recording so far in the preview's store, where the agent's save finds it: the artifact's
 * folder copied under the task the preview seeded, its record naming that task and carrying the
 * notes as its pending prompt (none for a record placed only to draw its stills). Returns the
 * record as placed.
 */
export function placeArtifact({ fixtureFolder, storeRoot, previewTaskId, pendingPrompt = null }) {
  const record = JSON.parse(fs.readFileSync(path.join(fixtureFolder, 'artifact.json'), 'utf-8'));
  const target = path.join(storeRoot, previewTaskId, record.id);
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(fixtureFolder, target, { recursive: true });
  const { pendingPrompt: _recordedNotes, ...rest } = record;
  const placed = { ...rest, taskId: previewTaskId, ...(pendingPrompt ? { pendingPrompt } : {}) };
  fs.writeFileSync(path.join(target, 'artifact.json'), `${JSON.stringify(placed, null, 2)}\n`);
  return { placed, folder: target };
}

/**
 * The message main pastes into the task's agent for these notes: buildNotesMessage with no brief
 * (the task's own agent, not a Design agent), the guide when `guide` is given, the version's folder
 * and its board files in canvas.json's order, and the calls-in-order line Claude's adapter asks for.
 */
export async function artifactNotesPayload({ repoRoot, placed, artifactFolder, input, guide }) {
  const messages = await importTsModule(path.join(repoRoot, 'src', 'main', 'artifacts', 'local', 'artifact-messages.ts'));
  const versionFolder = path.join(artifactFolder, `v${input.version}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(versionFolder, 'canvas.json'), 'utf-8'));
  const boardFiles = (manifest.boards ?? []).map((board) => board.file);
  return messages.buildNotesMessage(placed, input.version, input.notes, null, {
    guide,
    files: { folder: versionFolder, boardFiles },
    callsRunInOrder: true,
  });
}

/**
 * Write the payload where --paste-file reads it, in a temp folder of its own so two runs never
 * share a file. Returns the path and its removal.
 */
export function writePayloadFile(payload, label) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-send-'));
  const payloadPath = path.join(folder, `${label}.txt`);
  fs.writeFileSync(payloadPath, payload);
  return { payloadPath, remove: () => fs.rmSync(folder, { recursive: true, force: true }) };
}

/**
 * How long a recorded send turn took on its own clock: from the paste's Enter to the end of the
 * capture. The end is `durationMs`, taken after the cut, the agent's exit sequence and the
 * capture's own processing, so it runs a few seconds past the save. Both the rig's spacing and
 * the committed record's check read it from here.
 */
export function sendTurnMs(recording) {
  return recording.durationMs - recording.paste.enterAtMs;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Where `value` holds an ISO time, as `where`-rooted paths. */
function timePaths(value, where) {
  if (typeof value === 'string') return ISO_TIME.test(value) ? [where] : [];
  if (Array.isArray(value)) return value.flatMap((item, index) => timePaths(item, `${where}[${index}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => timePaths(item, `${where}.${key}`));
  return [];
}

/**
 * The record a send turn saved, its times in the frame's terms. The versions saved before keep the
 * times the recording so far gave them, all moved back by the reply's length on the recording's own
 * clock (`sendTurnMs`), and the new version lands `ARTIFACT_SAVED_BEFORE_FRAME_MS` before the
 * frame's clock. So each version is one recorded turn after the one before it, and the days between
 * capture runs never reach a frame. Any other time in the record fails it, since nothing here moves it.
 */
export function spaceVersionsByTurn(previous, saved, frameClockMs, turnMs) {
  if (!Number.isFinite(turnMs) || turnMs <= 0) throw new Error('[artifact-send] a send turn needs its recorded length to space its version by');
  const known = new Map(previous.versions.map((version) => [version.number, version]));
  const added = saved.versions.filter((version) => !known.has(version.number));
  if (added.length !== 1) throw new Error(`[artifact-send] the turn saved ${added.length} new versions; one note makes one`);
  const newest = new Date(frameClockMs - ARTIFACT_SAVED_BEFORE_FRAME_MS).toISOString();
  const earlier = (time) => new Date(Date.parse(time) - turnMs).toISOString();
  const versions = saved.versions.map((version) => {
    const before = known.get(version.number);
    return before ? { ...version, savedAt: earlier(before.savedAt) } : { ...version, savedAt: newest };
  });
  const record = { ...saved, versions, createdAt: earlier(previous.createdAt), updatedAt: newest };
  const { versions: _movedVersions, createdAt: _movedCreatedAt, updatedAt: _movedUpdatedAt, ...unmovedRecord } = record;
  const stray = timePaths(unmovedRecord, 'record');
  for (const version of versions) {
    const { savedAt: _movedSavedAt, ...unmovedVersion } = version;
    stray.push(...timePaths(unmovedVersion, `v${version.number}`));
  }
  if (stray.length > 0) throw new Error(`[artifact-send] the saved record holds times this does not move: ${stray.join(', ')}`);
  return record;
}
