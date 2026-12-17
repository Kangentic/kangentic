/**
 * Node-side loader for the recorded artifacts in tests/captures/fixtures/demo/artifacts/, and
 * the shape the web build ships them in (#1370).
 *
 * Each folder is one artifact as an agent's save left it under
 * `<project>/.kangentic/artifacts/<taskId>/<artifactId>/`: its `artifact.json`, then an
 * `original/` and a `v<N>/` folder per version. The capture (scripts/lib/demo-mcp-capture.mjs,
 * writeArtifact) reads it back from the preview it recorded against and sanitizes it. Nothing
 * here is written by hand.
 *
 * The build serves each artifact at `a/<token>/<segment>/<file>` beside the viewer page, as main's
 * loopback server serves `/a/<token>/`. The segment is the one the Artifacts view asks for
 * (`versionUrlSegment` with the version's revision), so the view's own address resolves. The
 * token is a hash of the files, in the 48-hex shape the viewer accepts, so a new recording is a
 * new address that no cache holds.
 *
 * A static server adds nothing to a file, so the build bakes into each HTML file what the
 * loopback server and the demo's frame add elsewhere: the height reporter the viewer lays boards
 * out by, and the demo's faces. A board is a sandboxed frame with an opaque origin, so it can
 * fetch no font file from a server that sends no CORS header; the faces go in as `data:` URLs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { LocalArtifact } from '../../../src/shared/types';
import { ORIGINAL_FOLDER, versionRevision, versionUrlSegment } from '../../../src/shared/artifacts/local-artifacts';
import { beforeBodyEnd, boardHeightReporter } from '../../../src/artifact-viewer/board-height-reporter';
import { DEMO_FIXTURES_DIR } from './demo-scrollback';

export const DEMO_ARTIFACTS_DIR = path.join(DEMO_FIXTURES_DIR, 'artifacts');

/** One file of a saved version, by its path inside the version's folder. */
export interface DemoArtifactFile {
  relativePath: string;
  bytes: Buffer;
}

export interface DemoArtifact {
  artifact: LocalArtifact;
  /** By the folder each lives in on disk: `original` and `v<N>`. */
  folders: Record<string, DemoArtifactFile[]>;
}

function filesUnder(root: string, prefix = ''): DemoArtifactFile[] {
  const files: DemoArtifactFile[] = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...filesUnder(root, relativePath));
    else if (entry.isFile()) files.push({ relativePath, bytes: fs.readFileSync(path.join(root, relativePath)) });
  }
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Every recorded artifact, by id. A missing folder is no artifacts: the scene that needs one says so. */
export function loadDemoArtifacts(artifactsDir: string = DEMO_ARTIFACTS_DIR): Record<string, DemoArtifact> {
  const artifacts: Record<string, DemoArtifact> = {};
  if (!fs.existsSync(artifactsDir)) return artifacts;
  for (const entry of fs.readdirSync(artifactsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(artifactsDir, entry.name);
    const artifact = JSON.parse(fs.readFileSync(path.join(folder, 'artifact.json'), 'utf8')) as LocalArtifact;
    if (artifact.id !== entry.name) throw new Error(`${folder}/artifact.json names ${artifact.id}, not its folder`);
    const folders: Record<string, DemoArtifactFile[]> = {};
    for (const versionFolder of fs.readdirSync(folder, { withFileTypes: true })) {
      if (versionFolder.isDirectory()) folders[versionFolder.name] = filesUnder(path.join(folder, versionFolder.name));
    }
    artifacts[artifact.id] = { artifact, folders };
  }
  return artifacts;
}

/**
 * Each version's still as main rendered it in the preview the capture recorded against
 * (scripts/capture-demo-sessions.mjs, writeArtifactStills), keyed `id:version` as the mock's
 * `localArtifacts.still` reads them. They sit outside the artifact's folder, which the capture
 * replaces whole. An artifact with stills has one for every version it lists, and none for a
 * version it does not, so a still never shows another save's picture.
 */
export const DEMO_ARTIFACT_STILLS_DIR = path.join(DEMO_FIXTURES_DIR, 'artifact-stills');

/** What Finder or Explorer leaves in a folder someone opened, which is no still. */
function isFolderMetadata(name: string): boolean {
  return name.startsWith('.') || /^(?:thumbs\.db|desktop\.ini)$/i.test(name);
}

export function loadDemoArtifactStills(artifacts: Record<string, DemoArtifact>, stillsDir: string = DEMO_ARTIFACT_STILLS_DIR): Record<string, Buffer> {
  const stills: Record<string, Buffer> = {};
  if (!fs.existsSync(stillsDir)) return stills;
  for (const entry of fs.readdirSync(stillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const recorded = artifacts[entry.name];
    if (!recorded) throw new Error(`${path.join(stillsDir, entry.name)} holds stills for an artifact nothing recorded`);
    // A JPEG, as main draws a still (src/main/artifacts/local/artifact-still.ts).
    const listed = new Set(recorded.artifact.versions.map((version) => `v${version.number}.jpg`));
    const found = fs.readdirSync(path.join(stillsDir, entry.name)).filter((name) => !isFolderMetadata(name)).sort();
    for (const name of found) {
      if (!listed.has(name)) throw new Error(`${path.join(stillsDir, entry.name, name)} is a still for a version ${entry.name} does not list`);
      stills[`${entry.name}:${name.slice(1, -'.jpg'.length)}`] = fs.readFileSync(path.join(stillsDir, entry.name, name));
    }
    for (const name of listed) {
      if (!found.includes(name)) throw new Error(`${entry.name} has stills but none for ${name.slice(0, -'.jpg'.length)}; run "node scripts/capture-demo-sessions.mjs --only artifact-send --artifact-stills"`);
    }
  }
  return stills;
}

/**
 * Each board of each version as main's Copy image drew it in the capture's preview
 * (scripts/capture-demo-sessions.mjs, writeArtifactStills), keyed `id:version:board`. The web
 * demo's Copy puts that PNG on a visitor's clipboard, since a browser cannot draw a sandboxed
 * board. An artifact with pictures has one for every board of every version and none besides, so
 * Copy never hands over another save's board.
 */
export const DEMO_ARTIFACT_PICTURES_DIR = path.join(DEMO_FIXTURES_DIR, 'artifact-pictures');

/** The boards a recorded version's `canvas.json` lists. */
function boardCountOf(recorded: DemoArtifact, version: number): number {
  const manifest = recorded.folders[`v${version}`]?.find((file) => file.relativePath === 'canvas.json');
  if (!manifest) throw new Error(`${recorded.artifact.id} v${version} has no canvas.json`);
  const parsed: unknown = JSON.parse(manifest.bytes.toString('utf8'));
  const boards = typeof parsed === 'object' && parsed !== null ? (parsed as { boards?: unknown }).boards : undefined;
  if (!Array.isArray(boards) || boards.length === 0) throw new Error(`${recorded.artifact.id} v${version}'s canvas.json lists no boards`);
  return boards.length;
}

export function loadDemoArtifactPictures(artifacts: Record<string, DemoArtifact>, picturesDir: string = DEMO_ARTIFACT_PICTURES_DIR, stillsDir: string = DEMO_ARTIFACT_STILLS_DIR): Record<string, Buffer> {
  const pictures: Record<string, Buffer> = {};
  // The stills pass draws both, so an artifact with stills and no pictures is a capture from before
  // Copy had pictures, whose Copy would have nothing to put on the clipboard.
  for (const artifactId of Object.keys(artifacts)) {
    if (fs.existsSync(path.join(stillsDir, artifactId)) && !fs.existsSync(path.join(picturesDir, artifactId))) {
      throw new Error(`${artifactId} has stills but no board pictures for Copy image; run "node scripts/capture-demo-sessions.mjs --only artifact-send --artifact-stills"`);
    }
  }
  if (!fs.existsSync(picturesDir)) return pictures;
  for (const entry of fs.readdirSync(picturesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const recorded = artifacts[entry.name];
    if (!recorded) throw new Error(`${path.join(picturesDir, entry.name)} holds pictures for an artifact nothing recorded`);
    // A PNG, as main hands Copy image the clipboard (src/main/artifacts/local/artifact-still.ts).
    const listed = new Set<string>();
    for (const version of recorded.artifact.versions) {
      for (let board = 0; board < boardCountOf(recorded, version.number); board += 1) listed.add(`v${version.number}-${board}.png`);
    }
    const found = fs.readdirSync(path.join(picturesDir, entry.name)).filter((name) => !isFolderMetadata(name)).sort();
    for (const name of found) {
      const match = /^v(\d+)-(\d+)\.png$/.exec(name);
      if (!match || !listed.has(name)) throw new Error(`${path.join(picturesDir, entry.name, name)} is a picture of a board ${entry.name} does not list`);
      pictures[`${entry.name}:${match[1]}:${match[2]}`] = fs.readFileSync(path.join(picturesDir, entry.name, name));
    }
    for (const name of listed) {
      if (!found.includes(name)) throw new Error(`${entry.name} has board pictures but none for ${name.slice(0, -'.png'.length)}; run "node scripts/capture-demo-sessions.mjs --only artifact-send --artifact-stills"`);
    }
  }
  return pictures;
}

/** The folder each on-disk folder is served under: the segment the Artifacts view builds for it. */
export function servedSegments(artifact: LocalArtifact): Record<string, string> {
  const segments: Record<string, string> = {};
  if (artifact.original) segments[ORIGINAL_FOLDER] = ORIGINAL_FOLDER;
  for (const version of artifact.versions) {
    segments[`v${version.number}`] = versionUrlSegment(version.number, versionRevision(version.savedAt));
  }
  return segments;
}

/** The token an artifact is served under: 48 hex characters of a hash over its record and files. */
export function demoArtifactToken(recorded: DemoArtifact): string {
  const hash = createHash('sha256').update(JSON.stringify(recorded.artifact));
  for (const folder of Object.keys(recorded.folders).sort()) {
    for (const file of recorded.folders[folder]) hash.update(`${folder}/${file.relativePath}\0`).update(file.bytes);
  }
  return hash.digest('hex').slice(0, 48);
}

/** A face baked into a board: its family, weight and woff2 bytes. */
export interface BakedFace {
  family: string;
  weight: number;
  bytes: Buffer;
}

/** The `<style>` a board carries: each face as a `data:` URL, and rules that draw the board in them. */
export function bakedFaceStyle(faces: BakedFace[], stacks: { sans: string; mono: string }): string {
  const declarations = faces.map((face) => `@font-face{font-family:'${face.family}';font-weight:${face.weight};font-style:normal;font-display:block;src:url(data:font/woff2;base64,${face.bytes.toString('base64')}) format('woff2');}`);
  const rules = `html,body,body *{font-family:${stacks.sans}!important;font-synthesis:none;}`
    + `code,pre,kbd,samp,code *,pre *{font-family:${stacks.mono}!important;}`;
  return `<style data-demo-faces>${declarations.join('')}${rules}</style>`;
}

/**
 * Anything a board names off its own folder: a stylesheet link or an `@import` to another
 * origin (an agent's Google Fonts link). A static demo fetches nothing off its origin, and the
 * baked faces draw the text instead.
 */
const OFF_ORIGIN_LINK = /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\/[^>]*>/gi;
const OFF_ORIGIN_IMPORT = /@import\s+(?:url\()?\s*["']?(?:https?:)?\/\/[^;]*;/gi;

/** One HTML file as the demo serves it: off-origin links out, the faces in its head, the reporter last. */
export function bakeBoardHtml(html: string, faceStyle: string): string {
  const cleaned = html.replace(OFF_ORIGIN_LINK, '').replace(OFF_ORIGIN_IMPORT, '');
  const headEnd = cleaned.search(/<\/head>/i);
  const withFaces = headEnd === -1 ? `${faceStyle}${cleaned}` : `${cleaned.slice(0, headEnd)}${faceStyle}${cleaned.slice(headEnd)}`;
  // The demo's origin is the visitor's, which no build knows; the viewer checks the frame, not the origin.
  return beforeBodyEnd(withFaces, boardHeightReporter('*'));
}
