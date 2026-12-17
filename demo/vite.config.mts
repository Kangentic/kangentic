/**
 * The web build of the desktop renderer: `npm run build:demo`.
 *
 * A SECOND Vite invocation, never a second entry in the shared config: scripts/build.js's
 * assertVendorChunksLazy walks every entry chunk of the Electron build, and electron-builder
 * ships `.vite/build/**`, so this build lives in `dist/demo/` and reuses the base config as a
 * factory. Production semantics are forced whatever the CLI mode: `__KANGENTIC_DEV__` folds to
 * false (no dev badge, no DevtoolsBootstrap), the Sentry sourcemap plugins are dropped by name,
 * and sourcemaps are off.
 *
 * One plugin injects five classic scripts ahead of the module bundle (demo/index.html documents
 * the order), emits them, the recordings, the scene-only rows' scripts (which demo/boot.js writes
 * in only on a frame that names the row), and the guest pages under content-hashed names, plus
 * the unhashed scenes.json, and relocates the emitted HTML from `demo/index.html` to the outDir
 * root.
 *
 * `base` defaults to `/demo/`; the GitHub Pages deploy passes `--base=/kangentic/` on the CLI.
 */
import { defineConfig, normalizePath, type ConfigEnv, type Plugin, type PluginOption, type UserConfig } from 'vite';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildSync, transformSync, type BuildOptions } from 'esbuild';
import { bakeBoardHtml, bakedFaceStyle, demoArtifactToken, loadDemoArtifactPictures, loadDemoArtifacts, loadDemoArtifactStills, servedSegments, type DemoArtifact } from '../tests/captures/helpers/demo-artifacts';
import { artifactAsOfVersion, buildDemoPreConfig, buildDemoSceneRowScripts, buildDemoSendFrameScripts, DEMO_PROJECTS, DEMO_SCENE_TASKS, shippedKnowledgeGraph } from '../tests/captures/helpers/demo-dataset';
import { buildCellWidthTable, loadDemoChanges, loadDemoEnds, loadDemoHistory, loadDemoMessageTrails, loadDemoOpenFrames, loadDemoPeeks, loadDemoPeekTimelines, loadDemoRecordings, loadDemoScrollback, loadDemoSendFrames, loadDemoTiledFrames, loadDemoTranscripts, readLiveTailMs, type DemoArtifactSendEntry, type DemoRecordingEntry, type DemoSendEntry } from '../tests/captures/helpers/demo-scrollback';
// The cap main keeps per session, so a replayed trail slices exactly as a pushed one does.
import { MESSAGE_TRAIL_MAX_ENTRIES } from '../src/main/agent/message-trail-tracker';
import { SCENES } from '../tests/captures/scenes';
import { DEFAULT_CONFIG } from '../src/shared/types';
import { DEMO_FONT_STACKS, DEMO_TERMINAL_LINE_HEIGHT, demoFontFaces } from '../scripts/lib/demo-fonts.mjs';

// Vite keeps an ambient NODE_ENV, and "development" from a shell or IDE ships React's development
// build plus every `import.meta.env.DEV` branch while the build still exits 0 (measured: the
// react-vendor chunk doubled to 383 KB). scripts/build-demo.js pins the value; a direct
// invocation from such a shell is refused rather than quietly shipping a dev bundle.
if (process.env.NODE_ENV !== 'production') {
  throw new Error(
    `[demo] Refusing to build: NODE_ENV is ${JSON.stringify(process.env.NODE_ENV)} rather than "production", `
    + 'so the bundle would carry development branches. Run "npm run build:demo" (scripts/build-demo.js pins it).',
  );
}

// The config bundler inlines ../vite.config.mts, whose module scope reads these. Cleared here
// as belt and braces; the plugin-name filter below is the load-bearing exclusion.
delete process.env.KANGENTIC_SENTRY_TOKEN;
delete process.env.SENTRY_AUTH_TOKEN;

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(demoDir, '..');
const DEMO_BASE = '/demo/';
const DEMO_HTML_INPUT = path.join(demoDir, 'index.html');
const MOCK_SCRIPT_PATH = path.join(repoRoot, 'tests', 'ui', 'mock-electron-api.js');
const BOOT_SCRIPT_PATH = path.join(demoDir, 'boot.js');
const WEBVIEW_SHIM_PATH = path.join(demoDir, 'webview-shim.js');


function readAppVersion(): string {
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof packageJson.version !== 'string' || packageJson.version === '') {
    throw new Error('[demo] package.json has no usable "version"; the web build stamps it into the frame.');
  }
  return packageJson.version;
}

async function flattenPlugins(option: PluginOption): Promise<Plugin[]> {
  const resolved = await option;
  if (!resolved) return [];
  if (Array.isArray(resolved)) {
    const nested = await Promise.all(resolved.map((entry) => flattenPlugins(entry)));
    return nested.flat();
  }
  return [resolved];
}

interface PlannedAsset { fileName: string; source: string | Uint8Array }

/**
 * The five classic scripts run before first paint on every frame, and Vite never sees them, so
 * they used to ship as written: boot.js and the mock are mostly comments, and the seed is
 * generated with its applier's indentation and comments intact. Minified they come to about a
 * third of the gzipped bytes for boot.js and the mock and four fifths for the seed (demo/README.md,
 * What the page ships). Each is an IIFE or assigns to `window`, and with no output format set
 * esbuild leaves top-level names alone, so the globals the scripts share stay as they are. The hash
 * is taken over the minified bytes, which are the ones a visitor caches.
 */
function minifyClassicScript(name: string, source: string): string {
  return transformSync(source, { loader: 'js', minify: true, legalComments: 'none', sourcefile: name }).code;
}

interface ArtifactViewerBuild {
  ARTIFACT_VIEWER: { sourceDir: string; staticFiles: string[]; outFile: string };
  artifactViewerBuildOptions: (projectDir: string, outfile: string, options?: { minify?: boolean }) => BuildOptions;
}
const artifactViewerBuild = createRequire(import.meta.url)('../scripts/build-artifact-viewer.js') as ArtifactViewerBuild;

/**
 * The Artifacts view's canvas viewer, built with the options the desktop build uses
 * (scripts/build-artifact-viewer.js), as the files main's loopback server serves at `/viewer/`.
 */
function buildArtifactViewerFiles(): Array<{ name: string; source: string | Uint8Array }> {
  const { ARTIFACT_VIEWER, artifactViewerBuildOptions } = artifactViewerBuild;
  const built = buildSync({ ...artifactViewerBuildOptions(repoRoot, path.join(repoRoot, ARTIFACT_VIEWER.outFile), { minify: true }), write: false });
  const script = built.outputFiles?.[0];
  if (!script) throw new Error('[demo] the artifact viewer bundle came out empty.');
  return [
    { name: ARTIFACT_VIEWER.outFile, source: script.contents },
    ...ARTIFACT_VIEWER.staticFiles.map((file) => ({ name: file, source: readFileSync(path.join(repoRoot, ARTIFACT_VIEWER.sourceDir, file)) })),
  ];
}

/** The faces a recorded board is drawn in: the latin sans at the regular and bold weights, and the latin mono. */
const BOARD_FACE_NAMES = new Set(['roboto-latin-400.woff2', 'roboto-latin-700.woff2', 'inconsolata-latin-400.woff2']);

/**
 * The viewer page and every recorded artifact (tests/captures/helpers/demo-artifacts.ts), served
 * as the loopback server serves them: the viewer in a folder named by its own hash, and each
 * artifact's files under `a/<token>/` beside it, which is where the viewer looks. Returns what
 * the mock's `localArtifacts.urls` answers with, by artifact id.
 */
function planArtifactAssets(base: string, files: PlannedAsset[], artifacts: Record<string, DemoArtifact>): Record<string, { page: string; token: string }> {
  const viewerFiles = buildArtifactViewerFiles();
  const viewerHash = createHash('sha256');
  for (const file of viewerFiles) viewerHash.update(`${file.name}\0`).update(file.source);
  const viewerDir = `viewer-${viewerHash.digest('hex').slice(0, 8)}`;
  for (const file of viewerFiles) files.push({ fileName: `${viewerDir}/${file.name}`, source: file.source });
  const faces = demoFontFaces(repoRoot, { primaryOnly: true })
    .filter((face) => BOARD_FACE_NAMES.has(face.name))
    .map((face) => ({ family: face.family, weight: face.weight, bytes: readFileSync(face.file) }));
  if (faces.length !== BOARD_FACE_NAMES.size) throw new Error(`[demo] a recorded board's faces are missing: found ${faces.length} of ${BOARD_FACE_NAMES.size}.`);
  const faceStyle = bakedFaceStyle(faces, DEMO_FONT_STACKS);
  const viewers: Record<string, { page: string; token: string }> = {};
  for (const [artifactId, recorded] of Object.entries(artifacts)) {
    const token = demoArtifactToken(recorded);
    const segments = servedSegments(recorded.artifact);
    for (const [folder, folderFiles] of Object.entries(recorded.folders)) {
      const segment = segments[folder];
      if (!segment) throw new Error(`[demo] the recorded artifact ${artifactId} holds a folder its artifact.json lists no version for: ${folder}`);
      for (const file of folderFiles) {
        const source = /\.html?$/i.test(file.relativePath) ? bakeBoardHtml(file.bytes.toString('utf8'), faceStyle) : file.bytes;
        files.push({ fileName: `a/${token}/${segment}/${file.relativePath}`, source });
      }
    }
    viewers[artifactId] = { page: `${base}${viewerDir}/index.html`, token };
  }
  console.log(`[demo] artifact viewer emitted in ${viewerDir}/, with ${Object.keys(viewers).length} recorded artifacts`);
  return viewers;
}

/**
 * Each recorded version's still (loadDemoArtifactStills), emitted as a file of its own under a
 * hashed name, and the URL by `id:version` the mock's `localArtifacts.still` answers with. An
 * `<img>` takes the URL as it takes main's data URL, and no frame carries the pictures in its seed.
 */
function planArtifactStills(base: string, files: PlannedAsset[], artifacts: Record<string, DemoArtifact>): Record<string, string> {
  const stills: Record<string, string> = {};
  for (const [key, bytes] of Object.entries(loadDemoArtifactStills(artifacts))) {
    const fileName = hashedName(`artifact-stills/${key.replace(':', '-v')}.jpg`, bytes);
    files.push({ fileName, source: bytes });
    stills[key] = `${base}${fileName}`;
  }
  console.log(`[demo] artifact stills emitted: ${Object.keys(stills).length}`);
  return stills;
}

/**
 * Each board's Copy image picture (loadDemoArtifactPictures), emitted as a file of its own under a
 * hashed name, and the URL by `id:version:board` the web demo's Copy fetches (demo/artifact-copy.ts).
 * Nothing fetches one until a visitor copies, so no frame pays for them. The name leaves out the
 * version, so a board no version changed is one file every version's key points at.
 */
function planArtifactPictures(base: string, files: PlannedAsset[], artifacts: Record<string, DemoArtifact>): Record<string, string> {
  const pictures: Record<string, string> = {};
  const emitted = new Set<string>();
  for (const [key, bytes] of Object.entries(loadDemoArtifactPictures(artifacts))) {
    const [artifactId, , board] = key.split(':');
    const fileName = hashedName(`artifact-pictures/${artifactId}-${board}.png`, bytes);
    if (!emitted.has(fileName)) {
      emitted.add(fileName);
      files.push({ fileName, source: bytes });
    }
    pictures[key] = `${base}${fileName}`;
  }
  console.log(`[demo] artifact board pictures: ${Object.keys(pictures).length} keys in ${emitted.size} files`);
  return pictures;
}

/**
 * A content hash in the file name, as Vite gives its own chunks. GitHub Pages caches every file
 * for ten minutes, and a visitor mid-session across a release must never pair a new seed with an
 * old recording: a recording replays only into the grid its seed describes, and a stale one
 * lands two frames' text on one row. index.html and stage.html stay unhashed, as entry points.
 */
function hashedName(name: string, source: string | Uint8Array): string {
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 8);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? `${name}-${hash}` : `${name.slice(0, dot)}-${hash}${name.slice(dot)}`;
}

/**
 * Everything the page fetches besides Vite's bundle, planned once so the HTML tags and the
 * emitted files agree on the hashed names: one JSON file per recording under `recordings/` (the
 * timed stream, the serialized final frame, its last lines, its grid, and how the capture ended),
 * then the four classic scripts in the order they must execute. The recording's frame timeline
 * stays in the fixture and is not shipped: a terminal on any other grid plays the stream through
 * the page's own emulator (demo/replay-emulator.ts), and the timeline was a third to half of
 * every file. The seed embeds only each
 * session's final frame (a still and a first paint need nothing more); the streams are fetched
 * when a terminal mounts.
 */
function planDemoAssets(version: string, base: string): { scripts: string[]; files: PlannedAsset[] } {
  const recordings = loadDemoRecordings();
  const files: PlannedAsset[] = [];
  // Each index entry carries the grid its recording was made at beside the file name, so the
  // seed can decide at a terminal's first resize, before any fetch, whether to hold the terminal
  // at that grid (demo-dataset.ts, the sessions.resize wrapper).
  interface IndexEntry { file: string; cols: number; rows: number; tiled?: IndexEntry }
  const emitRecording = (entry: DemoRecordingEntry): IndexEntry => {
    const source = JSON.stringify({ serialized: entry.serialized, stream: entry.stream, peek: entry.peek, cols: entry.cols, rows: entry.rows, stopReason: entry.stopReason });
    const fileName = hashedName(`recordings/${entry.file}`, source);
    files.push({ fileName, source });
    return { file: fileName.slice('recordings/'.length), cols: entry.cols, rows: entry.rows };
  };
  // A session's tiled sibling rides on its index entry, so the seed can pair the two layouts the
  // way it pairs a Command Terminal's two boots (demo-dataset.ts, layoutFor).
  const indexEntryOf = (entry: DemoRecordingEntry): IndexEntry => {
    const indexed = emitRecording(entry);
    return entry.tiled ? { ...indexed, tiled: emitRecording(entry.tiled) } : indexed;
  };
  // A browser send also carries what the agent says after the note and how the Monitor's peek
  // moves, since those are new; its index entry names the note it plays for and when on its clock
  // the note went in and Enter followed (demo-dataset.ts, playSend).
  const emitSend = (entry: DemoSendEntry): IndexEntry & { note: string; atMs: number; enterAtMs: number } => {
    const source = JSON.stringify({ serialized: entry.serialized, stream: entry.stream, peek: entry.peek, cols: entry.cols, rows: entry.rows, stopReason: entry.stopReason, peekTimeline: entry.peekTimeline, messageTrail: entry.messageTrail });
    const fileName = hashedName(`recordings/${entry.file}`, source);
    files.push({ fileName, source });
    return { file: fileName.slice('recordings/'.length), cols: entry.cols, rows: entry.rows, note: entry.note, atMs: entry.atMs, enterAtMs: entry.enterAtMs };
  };
  // Read once: every version folder of every recorded artifact, which the artifact sends and both
  // asset planners below take.
  const recordedArtifacts = loadDemoArtifacts();
  // An artifact send is a browser send that also names what its notes are held to (demo/artifact-send.ts)
  // and the record on each side of its save: `rests` as the scene opens (the version the notes
  // were on), and `lands`, the version its reply saved, which the seed adds where the recording
  // was cut on that save (demo-dataset.ts, scheduleSendClock).
  // A record that ends at the send's own version is a re-record in progress: the first turn was
  // recorded again and the sends come next, and their capture reads its Send input from this build
  // (scripts/lib/demo-artifact-send.mjs, sceneSendInput). The send is then left out, and said so.
  // demo-artifact-send-seeded.test.ts fails a committed send whose version is missing.
  const emitArtifactSend = (entry: DemoArtifactSendEntry) => {
    const recorded = recordedArtifacts[entry.artifactId];
    if (!recorded) throw new Error(`[demo] ${entry.file} sends notes on artifact ${entry.artifactId}, which nothing recorded.`);
    const newest = Math.max(...recorded.artifact.versions.map((version) => version.number));
    if (newest === entry.version) {
      console.warn(`[demo] ${entry.file} left out: ${entry.artifactId} ends at v${entry.version}, so its send is being recorded again and Send plays nothing`);
      return null;
    }
    if (!recorded.artifact.versions.some((version) => version.number === entry.version + 1)) {
      throw new Error(`[demo] ${entry.file}'s reply saved no v${entry.version + 1} in the recorded artifact ${entry.artifactId}.`);
    }
    return {
      ...emitSend(entry),
      artifactId: entry.artifactId,
      version: entry.version,
      boardFiles: entry.boardFiles,
      rests: artifactAsOfVersion(recorded.artifact, entry.version),
      lands: artifactAsOfVersion(recorded.artifact, entry.version + 1),
    };
  };
  // The agent transcripts the conversation viewer shows, one file per session the manifest
  // marks, under their own directory: a still frame fetches no recording, and a transcript is
  // fetched only when a viewer opens.
  const transcripts: Record<string, { file: string }> = {};
  for (const [sessionId, entries] of Object.entries(loadDemoTranscripts())) {
    const source = JSON.stringify({ entries });
    const fileName = hashedName(`transcripts/${sessionId}.json`, source);
    files.push({ fileName, source });
    transcripts[sessionId] = { file: fileName.slice('transcripts/'.length) };
  }
  // The Knowledge Graph's maps, one file fetched the first time a frame opens the graph
  // (demo-dataset.ts, seededKnowledgeGraph). Nothing on a board reads them, and inline they were
  // most of the seed's weight.
  const knowledgeGraphSource = JSON.stringify(shippedKnowledgeGraph());
  const knowledgeGraphFile = hashedName('graph/knowledge-graph.json', knowledgeGraphSource);
  files.push({ fileName: knowledgeGraphFile, source: knowledgeGraphSource });
  const index = {
    base: `${base}recordings/`,
    sessions: Object.fromEntries(Object.entries(recordings.sessions).map(([id, entry]) => [id, indexEntryOf(entry)])),
    spawns: Object.fromEntries(Object.entries(recordings.spawns).map(([key, entry]) => [key, indexEntryOf(entry)])),
    terminals: Object.fromEntries(Object.entries(recordings.terminals).map(([id, entry]) => [id, indexEntryOf(entry)])),
    resumes: Object.fromEntries(Object.entries(recordings.resumes).map(([id, entry]) => [id, indexEntryOf(entry)])),
    // A workflow agent that asked what to build carries the request a scene types back, and when
    // on its clock the keys and the Enter went in (demo-dataset.ts, the workflow request). The
    // frame before the request stays in the recording file, for the tests.
    workflowAgents: Object.fromEntries(Object.entries(recordings.workflowAgents).map(([id, entry]) => {
      const indexed = indexEntryOf(entry);
      if (!entry.followUp) return [id, indexed];
      const { atMs, enterAtMs, keyMs, text } = entry.followUp;
      return [id, { ...indexed, followUp: { atMs, enterAtMs, keyMs, text } }];
    })),
    sends: Object.fromEntries(Object.entries(recordings.sends).map(([id, entry]) => [id, emitSend(entry)])),
    artifactSends: Object.fromEntries(Object.entries(recordings.artifactSends).flatMap(([id, entry]) => {
      const emitted = emitArtifactSend(entry);
      return emitted ? [[id, emitted]] : [];
    })),
    geometry: recordings.geometry,
    transcriptsBase: `${base}transcripts/`,
    transcripts,
    knowledgeGraph: `${base}${knowledgeGraphFile}`,
  };
  const tiledCount = Object.values(index.sessions).filter((entry) => entry.tiled).length;
  console.log(`[demo] recordings emitted: ${Object.keys(index.sessions).length} sessions (${tiledCount} with a tiled sibling), ${Object.keys(index.spawns).length} spawn boots, ${Object.keys(index.terminals).length} terminal boots, ${Object.keys(index.resumes).length} resume boots, ${Object.keys(index.workflowAgents).length} workflow agents, ${Object.keys(index.sends).length} browser sends, ${Object.keys(index.artifactSends).length} artifact sends, ${Object.keys(transcripts).length} transcripts, the Knowledge Graph (${Math.round(knowledgeGraphSource.length / 1024)} KB)`);
  // The guest pages: what each project's dev URL shows, for the Browser pane's iframe
  // stand-in (demo/webview-shim.js). Keyed by the URL the pane shows, valued by the hashed file.
  const guestPages: Record<string, string> = {};
  for (const project of DEMO_PROJECTS) {
    if (!project.dev_url || !project.guest_page) continue;
    const source = readFileSync(path.join(demoDir, 'guest', project.guest_page), 'utf8');
    const fileName = hashedName(`guest/${project.guest_page}`, source);
    files.push({ fileName, source });
    guestPages[project.dev_url] = `${base}${fileName}`;
  }
  console.log(`[demo] guest pages emitted: ${Object.keys(guestPages).length}`);
  const artifactViewers = planArtifactAssets(base, files, recordedArtifacts);
  const artifactStills = planArtifactStills(base, files, recordedArtifacts);
  const artifactPictures = planArtifactPictures(base, files, recordedArtifacts);
  // Each scene-only row's recorded sessions, one classic script per row (demo-dataset.ts,
  // buildDemoSceneRowScripts), which the seed leaves out. demo/boot.js writes a row's script into
  // the page ahead of the seed only on a frame whose scene names the row, so no other frame loads
  // it. Keyed by task id, valued by the URL boot.js writes.
  const seedMaps = loadSeedMaps();
  const sceneRowScripts: Record<string, string> = {};
  for (const [taskId, written] of Object.entries(buildDemoSceneRowScripts(seedMaps))) {
    const source = minifyClassicScript(`scene-rows/${taskId}.js`, written);
    const fileName = hashedName(`scene-rows/${taskId}.js`, source);
    files.push({ fileName, source });
    sceneRowScripts[taskId] = `${base}${fileName}`;
    console.log(`[demo] scene-only row script emitted: ${fileName} (${Math.round(source.length / 1024)} KB)`);
  }
  // The frame each recorded browser send's session rests on, one classic script per session
  // (demo-dataset.ts, buildDemoSendFrameScripts). demo/boot.js writes it ahead of the seed only on a
  // frame whose scene shows that session finished; in the seed it was heap in every frame.
  const sendFrameScripts: Record<string, string> = {};
  for (const [sessionId, written] of Object.entries(buildDemoSendFrameScripts(seedMaps.sendFrames))) {
    const source = minifyClassicScript(`send-frames/${sessionId}.js`, written);
    const fileName = hashedName(`send-frames/${sessionId}.js`, source);
    files.push({ fileName, source });
    sendFrameScripts[sessionId] = `${base}${fileName}`;
    console.log(`[demo] send rest frame emitted: ${fileName} (${Math.round(source.length / 1024)} KB)`);
  }
  // The faces every frame draws in (scripts/lib/demo-fonts.mjs), one hashed file each under fonts/.
  // demo/boot.js registers them from this list, waits for the awaited ones before it reports ready,
  // and puts the stacks first in --font-sans and --font-mono, so a frame never measures or draws in
  // the visitor's own faces.
  const fontFaces = demoFontFaces(repoRoot).map((face) => {
    const bytes = readFileSync(face.file);
    const fileName = hashedName(`fonts/${face.name}`, bytes);
    files.push({ fileName, source: bytes });
    return { family: face.family, weight: face.weight, url: `${base}${fileName}`, unicodeRange: face.unicodeRange, awaited: face.awaited, metrics: face.metrics };
  });
  const demoFonts = { faces: fontFaces, stacks: DEMO_FONT_STACKS, terminalLineHeight: DEMO_TERMINAL_LINE_HEIGHT };
  console.log(`[demo] fonts emitted: ${fontFaces.length} faces, ${fontFaces.filter((face) => face.awaited).length} awaited before ready`);
  const scripts = [
    { name: 'demo-scenes.js', source: buildScenesScript(version, sceneRowScripts, `window.__demoRecordings = ${JSON.stringify(index)};\nwindow.__demoGuestPages = ${JSON.stringify(guestPages)};\nwindow.__demoSendFrameScripts = ${JSON.stringify(sendFrameScripts)};\nwindow.__demoFonts = ${JSON.stringify(demoFonts)};\nwindow.__mockArtifactViewers = ${JSON.stringify(artifactViewers)};\nwindow.__mockArtifactStills = ${JSON.stringify(artifactStills)};\nwindow.__demoArtifactPictures = ${JSON.stringify(artifactPictures)};\n`) },
    { name: 'demo-boot.js', source: readFileSync(BOOT_SCRIPT_PATH, 'utf8') },
    { name: 'demo-webview.js', source: readFileSync(WEBVIEW_SHIM_PATH, 'utf8') },
    { name: 'mock-electron-api.js', source: readFileSync(MOCK_SCRIPT_PATH, 'utf8') },
    { name: 'demo-seed.js', source: buildSeedScript(version, seedMaps) },
  ].map((script) => {
    const source = minifyClassicScript(script.name, script.source);
    return { fileName: hashedName(script.name, source), source };
  });
  files.push(...scripts);
  return { scripts: scripts.map((script) => script.fileName), files };
}

/**
 * The field names each POPULATED nested block of `AppConfig` carries, so `demo/boot.js` can refuse
 * a `state=` blob that names only some of them.
 *
 * A config override is merged with a shallow `Object.assign`, twice (boot.js into
 * `__mockConfigOverrides`, then the mock into its own defaults), so a nested block REPLACES the
 * default rather than merging into it. Naming one field of `monitor` therefore leaves the other
 * six undefined, on settings nothing in the frame shows. The scene registry's own test catches
 * that for `SCENES`; a hand-written `state=` URL has no such check, and that is the audience the
 * README points at this escape hatch. Emitted rather than restated in boot.js, which is a classic
 * script and cannot import the type.
 *
 * Empty and non-object defaults are skipped: they have no shape to match, and a map keyed by
 * project id (`workspaceByProject`) is meant to carry only the entries a scene names.
 */
function nestedConfigShape(): Record<string, string[]> {
  const shape: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(DEFAULT_CONFIG) as Array<[string, unknown]>) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const fields = Object.keys(value);
    if (fields.length === 0) continue;
    shape[key] = fields;
  }
  return shape;
}

/**
 * The scene-only task ids the seed carries (DEMO_SCENE_TASKS), so `demo/boot.js` can refuse a
 * `state=` blob whose `rows` names one it does not, rather than booting a frame without the card.
 * Beside them, the script each row's recorded sessions ride in, which boot.js writes for the rows
 * a frame names.
 */
function buildScenesScript(version: string, sceneRowScripts: Record<string, string>, recordingsScript: string): string {
  const sceneRowIds = DEMO_SCENE_TASKS.map((task) => task.id);
  return `window.__demoScenes = ${JSON.stringify(SCENES)};\nwindow.__demoVersion = ${JSON.stringify(version)};\nwindow.__demoConfigShape = ${JSON.stringify(nestedConfigShape())};\nwindow.__demoSceneRowIds = ${JSON.stringify(sceneRowIds)};\nwindow.__demoSceneRowScripts = ${JSON.stringify(sceneRowScripts)};\n${recordingsScript}`;
}

/** The frame every scene is authored at: the site's 1600 by 1000 (demo/stage.html). */
const SCENE_FRAME = { width: 1600, height: 1000 };

/**
 * The hand-off to the site: which scenes this deployment serves, what each shows (the alt text a
 * docs figure carries), what each frame does before it reveals (`reach`: config alone, or clicks or
 * a pose; every scene boots), and which app version they
 * belong to. Emitted UNHASHED beside index.html so the site's build can fetch it by a stable URL;
 * generated from the same SCENES the page boots, so the two cannot drift. No timestamp: the build
 * stays reproducible, and the version is the only freshness that matters.
 */
function buildScenesManifest(version: string): string {
  const scenes = Object.values(SCENES).map((scene) => ({
    name: scene.name,
    reach: scene.reach,
    alt: scene.alt,
    description: scene.description,
  }));
  return `${JSON.stringify({ version, frame: SCENE_FRAME, scenes }, null, 2)}\n`;
}

/**
 * The recorded maps keyed by session id, loaded once and split by the dataset between the seed and
 * the scene-only rows' scripts (demo-dataset.ts, splitSceneRowData), so the two halves come from
 * the same read.
 */
function loadSeedMaps() {
  return {
    scrollback: loadDemoScrollback(),
    changes: loadDemoChanges(),
    peeks: loadDemoPeeks(),
    ends: loadDemoEnds(),
    openFrames: loadDemoOpenFrames(),
    tiledFrames: loadDemoTiledFrames(),
    peekTimelines: loadDemoPeekTimelines(),
    messageTrails: loadDemoMessageTrails(),
    history: loadDemoHistory(),
    sendFrames: loadDemoSendFrames(),
  };
}

function buildSeedScript(version: string, seedMaps: ReturnType<typeof loadSeedMaps>): string {
  const { scrollback, changes, peeks, ends, openFrames, tiledFrames, peekTimelines, messageTrails, history } = seedMaps;
  console.log(`[demo] recorded terminal sessions: ${Object.keys(scrollback).length}, with a working-tree diff: ${Object.keys(changes).length}, with an open frame: ${Object.keys(openFrames).length}, with tiled frames: ${Object.keys(tiledFrames).length}, with an agent message trail: ${Object.keys(messageTrails).length}; the scene-only rows' sessions ride in their own scripts`);
  return [
    '// Generated by demo/vite.config.mts from tests/captures/helpers/demo-dataset.ts and the',
    '// recordings in tests/captures/fixtures/demo/.',
    'window.__demoApplyFixture = function () {',
    buildDemoPreConfig({
      scrollback, changes, peeks, ends, openFrames, tiledFrames,
      peekTimelines,
      messageTrails,
      messageTrailMaxEntries: MESSAGE_TRAIL_MAX_ENTRIES,
      liveTailMs: readLiveTailMs(),
      appVersion: version,
      cellWidths: buildCellWidthTable(),
      history,
      // Written into the page by demo/boot.js from the scripts planDemoAssets emits, on a frame
      // whose scene shows a recorded send's session finished.
      sendFrames: 'separate',
      // Fetched from the file planDemoAssets emits, when a frame opens the graph.
      knowledgeGraph: 'fetched',
      // Written into the page by demo/boot.js from the scripts planDemoAssets emits, for the rows a
      // frame names.
      sceneRowData: 'separate',
    }),
    '};',
    'window.__demoBoot.afterSeed();',
    '',
  ].join('\n');
}

function demoStaticSitePlugin(version: string): Plugin {
  let resolvedBase = DEMO_BASE;
  let emittedHtmlName = 'demo/index.html';
  let planned: ReturnType<typeof planDemoAssets> | null = null;
  const plan = (): ReturnType<typeof planDemoAssets> => planned ?? (planned = planDemoAssets(version, resolvedBase));
  return {
    name: 'kangentic:demo-static-site',
    enforce: 'post',
    configResolved(config) {
      resolvedBase = config.base;
      emittedHtmlName = normalizePath(path.relative(config.root, DEMO_HTML_INPUT));
    },
    transformIndexHtml: {
      order: 'pre',
      handler: () => plan().scripts.map((name) => ({
        tag: 'script',
        // Explicit: the default is head-prepend, ahead of <meta charset>.
        injectTo: 'head' as const,
        attrs: { src: `${resolvedBase}${name}`, 'vite-ignore': true },
      })),
    },
    generateBundle: {
      order: 'post',
      handler(_outputOptions, bundle) {
        for (const file of plan().files) this.emitFile({ type: 'asset', fileName: file.fileName, source: file.source });
        // The host the page hands over to when opened directly (demo/stage.html): the frame at
        // the site's 1600 by 1000, scaled to the window, so the recordings always fit.
        this.emitFile({ type: 'asset', fileName: 'stage.html', source: readFileSync(path.join(demoDir, 'stage.html'), 'utf8') });
        // The scene list the site reads at build time; unhashed, like the two entry pages.
        this.emitFile({ type: 'asset', fileName: 'scenes.json', source: buildScenesManifest(version) });
        console.log(`[demo] scenes.json emitted: ${Object.keys(SCENES).length} scenes`);

        const html = bundle[emittedHtmlName];
        if (html === undefined || html.type !== 'asset') {
          const htmlNames = Object.keys(bundle).filter((key) => key.endsWith('.html'));
          throw new Error(`[demo] vite:build-html did not emit "${emittedHtmlName}" (html files in the bundle: ${htmlNames.join(', ') || 'none'})`);
        }
        delete bundle[emittedHtmlName];
        this.emitFile({ type: 'asset', fileName: 'index.html', originalFileName: DEMO_HTML_INPUT, source: html.source });
      },
    },
  };
}

export default defineConfig(async ({ mode }: ConfigEnv): Promise<UserConfig> => {
  const baseConfigFactory = (await import('../vite.config.mts')).default;
  const baseConfig = baseConfigFactory({ mode: 'production', command: 'build', isSsrBuild: false, isPreview: false });
  const basePlugins = await flattenPlugins(baseConfig.plugins ?? []);
  const keptPlugins = basePlugins.filter((plugin) => !plugin.name.startsWith('sentry-'));
  const droppedCount = basePlugins.length - keptPlugins.length;
  console.log(`[demo] mode ${mode}: production semantics forced; Sentry plugins dropped: ${droppedCount}`);
  const version = readAppVersion();
  console.log(`[demo] app version stamped into the frame: ${version}`);

  return {
    ...baseConfig,
    mode: 'production',
    base: DEMO_BASE,
    define: { ...baseConfig.define, __KANGENTIC_DEV__: 'false' },
    plugins: [...keptPlugins, demoStaticSitePlugin(version)],
    build: {
      ...baseConfig.build,
      sourcemap: false,
      outDir: 'dist/demo',
      emptyOutDir: true,
      rolldownOptions: { ...baseConfig.build?.rolldownOptions, input: DEMO_HTML_INPUT },
    },
  };
});
