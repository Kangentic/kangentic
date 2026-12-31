/**
 * What changes on the site if this poster set goes live: every still of a new set compared to the
 * live one, and a page of the ones that differ, old beside new. /refresh-demo saves that page for
 * the owner to approve before anything is published.
 *
 *   npm run demo:compare -- --candidate <demo-posters-x.y.z.zip> --out <folder>
 *     --first <scene,scene>   scenes to show at the top: the ones the change is about
 *     --live <zip>            compare to this set and download nothing
 *
 * The live set is the one its scenes.json names, or the release's asset when the live demo was
 * deployed before scenes.json named one. Compare two sets shot on Linux, as the workflow shoots
 * them: a still shot on Windows or macOS draws its text another way, and every scene would differ.
 *
 * Writes index.html, its images at half size, and compare.json into <folder>. Exits 0 whether or
 * not anything differs, and 1 only when it could not compare.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSync } from 'esbuild';
import { strFromU8, unzipSync } from 'fflate';
import { PNG } from 'pngjs';
import { DEMO_SITE_URL, readLiveDemo, releaseTagName } from '../scripts/lib/demo-refresh.mjs';
import { isEntrypoint } from '../scripts/lib/is-entrypoint.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_DOWNLOADS = 'https://github.com/Kangentic/kangentic/releases/download';

/** Kinds of GATE_KNOWN_DIFFERENCES whose pixels move from one shoot to the next with nothing changed. */
const REDRAWN_KINDS = ['graph-labels', 'pixels'];

/**
 * The gate's own pixel comparison and its known differences (tests/captures/helpers/poster-gate.ts),
 * bundled because this script runs in plain node.
 */
function loadGateHelpers() {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-demo-compare-'));
  try {
    const bundlePath = path.join(bundleDir, 'poster-gate.cjs');
    buildSync({
      entryPoints: [path.join(repoRoot, 'tests', 'captures', 'helpers', 'poster-gate.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: bundlePath,
      logLevel: 'warning',
    });
    return createRequire(import.meta.url)(bundlePath);
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
}

/** `board.rust.frame.png` as { scene: 'board', theme: 'rust' }, `hero.rust.2x.png` as the hero at 2x. */
function describeStill(file) {
  const [scene, theme, size] = file.split('.');
  return { scene, theme, label: scene === 'hero' ? `hero ${theme} ${size}` : `${scene} ${theme}` };
}

/**
 * Every still that is new, gone or different, in the candidate's order. `redrawn` marks one whose
 * scene the gate knows to draw differently on each shoot, so a difference there may mean nothing.
 *
 * @param {Record<string, Uint8Array>} liveEntries
 * @param {Record<string, Uint8Array>} candidateEntries
 */
export function comparePosterSets(liveEntries, candidateEntries, { comparePixels, countedPixels, PIXEL_COMPARISON, GATE_KNOWN_DIFFERENCES }) {
  const files = [...new Set([...Object.keys(candidateEntries), ...Object.keys(liveEntries)])].filter((file) => file.endsWith('.png'));
  const changes = [];
  for (const file of files) {
    const live = liveEntries[file];
    const candidate = candidateEntries[file];
    const still = describeStill(file);
    const redrawn = (GATE_KNOWN_DIFFERENCES[still.scene] ?? []).some(({ kind }) => REDRAWN_KINDS.includes(kind));
    if (live === undefined || candidate === undefined) {
      changes.push({ file, ...still, change: live === undefined ? 'added' : 'removed', pixels: null, redrawn });
      continue;
    }
    if (Buffer.from(live).equals(Buffer.from(candidate))) continue;
    const comparison = comparePixels(Buffer.from(live), Buffer.from(candidate));
    const pixels = comparison.sizeMismatch === null ? countedPixels(comparison, PIXEL_COMPARISON.linux) : null;
    if (pixels === 0) continue;
    changes.push({ file, ...still, change: 'changed', pixels, redrawn });
  }
  return { compared: files.length, changes };
}

/** Named scenes first in the order given, then the rest, then the scenes every shoot redraws. */
export function orderChanges(changes, firstScenes) {
  const rank = ({ scene, redrawn }) => {
    const named = firstScenes.indexOf(scene);
    if (named !== -1) return named;
    return firstScenes.length + (redrawn ? 1 : 0);
  };
  return [...changes].sort((left, right) => rank(left) - rank(right));
}

/** A PNG at half its width and height, each pixel the mean of the four it covers. */
export function halvePng(bytes) {
  const source = PNG.sync.read(Buffer.from(bytes));
  const width = Math.floor(source.width / 2);
  const height = Math.floor(source.height / 2);
  const half = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const above = (y * 2 * source.width + x * 2) * 4;
      const below = above + source.width * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const sum = source.data[above + channel] + source.data[above + 4 + channel] + source.data[below + channel] + source.data[below + 4 + channel];
        half.data[(y * width + x) * 4 + channel] = Math.round(sum / 4);
      }
    }
  }
  return PNG.sync.write(half);
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const CHANGE_WORDS = { added: 'new still', removed: 'no longer in the set', changed: 'changed' };

function describeChange({ change, pixels }) {
  if (change !== 'changed') return CHANGE_WORDS[change];
  return pixels === null ? 'changed size' : `${pixels.toLocaleString('en-US')} pixels changed`;
}

function renderPage(changes, { liveName, candidateName, firstScenes }) {
  const figure = (caption, image, label) => (image === null
    ? `<figure><figcaption>${caption}</figcaption><p class="none">Not in this set</p></figure>`
    : `<figure><figcaption>${caption}</figcaption><img src="${image}" alt="${escapeHtml(`${label}, ${caption}`)}"></figure>`);
  const section = (change) => `<section><h2>${escapeHtml(change.label)}</h2><p>${describeChange(change)}</p><div class="pair">${figure('Live now', change.liveImage, change.label)}${figure('After', change.candidateImage, change.label)}</div></section>`;
  const group = (heading, note, members) => (members.length === 0 ? '' : `<h1>${heading}</h1>${note}${members.map(section).join('\n')}`);
  const named = changes.filter(({ scene }) => firstScenes.includes(scene));
  const redrawn = changes.filter((change) => !named.includes(change) && change.redrawn);
  const others = changes.filter((change) => !named.includes(change) && !change.redrawn);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Demo stills, live and after</title><style>
:root { color-scheme: light dark; }
body { margin: 24px; font: 15px/1.5 system-ui, sans-serif; }
h1 { font-size: 22px; margin: 32px 0 4px; } h2 { font-size: 17px; margin: 24px 0 0; } p { margin: 0 0 8px; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(480px, 1fr)); gap: 16px; }
figure { margin: 0; } figcaption { font-weight: 600; margin-bottom: 4px; }
img { width: 100%; height: auto; display: block; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); }
.none { padding: 48px 16px; text-align: center; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); }
</style></head><body>
<p>Live now: ${escapeHtml(liveName)}. After: ${escapeHtml(candidateName)}. ${changes.length} still(s) differ.</p>
${group('Scenes this change is about', '', named)}
${group(named.length > 0 ? 'Other scenes that changed' : 'Scenes that changed', '', others)}
${group('Scenes every shoot draws a little differently', '<p>These can differ with nothing changed: a map camera at rest, or bars drawn to a running clock.</p>', redrawn)}
</body></html>
`;
}

/** The live set's bytes and a name for it, checked against the hash scenes.json gives when it gives one. */
async function downloadLiveSet() {
  const fetchOk = async (url) => {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response;
  };
  const live = readLiveDemo(await (await fetchOk(new URL(`scenes.json?t=${Date.now()}`, DEMO_SITE_URL))).json());
  const url = live.posters === null
    ? `${RELEASE_DOWNLOADS}/${releaseTagName(live.version)}/demo-posters-${live.version}.zip`
    : new URL(live.posters.file, DEMO_SITE_URL).href;
  const bytes = new Uint8Array(await (await fetchOk(url)).arrayBuffer());
  if (live.posters !== null) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== live.posters.sha256) throw new Error(`${url} has sha256 ${sha256}, not the ${live.posters.sha256} the live scenes.json names`);
  }
  return { name: `${live.version} r${live.revision}`, bytes };
}

async function main() {
  const { values } = parseArgs({
    options: { candidate: { type: 'string' }, out: { type: 'string' }, first: { type: 'string', default: '' }, live: { type: 'string' } },
  });
  if (!values.candidate || !values.out) throw new Error('usage: npm run demo:compare -- --candidate <zip> --out <folder> [--first <scene,scene>] [--live <zip>]');
  const candidateEntries = unzipSync(fs.readFileSync(values.candidate));
  const live = values.live ? { name: path.basename(values.live), bytes: fs.readFileSync(values.live) } : await downloadLiveSet();
  const liveEntries = unzipSync(live.bytes);

  // A scene named wrong would drop out of the top group without a word.
  const firstScenes = values.first.split(',').map((scene) => scene.trim()).filter(Boolean);
  const manifest = JSON.parse(strFromU8(candidateEntries['manifest.json']));
  const unknown = firstScenes.filter((scene) => !Object.hasOwn(manifest.scenes, scene));
  if (unknown.length > 0) throw new Error(`--first names ${unknown.join(', ')}, which the new set has no scene for`);

  const { compared, changes } = comparePosterSets(liveEntries, candidateEntries, loadGateHelpers());
  const ordered = orderChanges(changes, firstScenes);
  fs.rmSync(path.join(values.out, 'stills'), { recursive: true, force: true });
  fs.mkdirSync(path.join(values.out, 'stills'), { recursive: true });
  const writeStill = (entries, file, side) => {
    if (entries[file] === undefined) return null;
    const image = `stills/${file.replace(/\.png$/, '')}.${side}.png`;
    fs.writeFileSync(path.join(values.out, image), halvePng(entries[file]));
    return image;
  };
  const withImages = ordered.map((change) => ({ ...change, liveImage: writeStill(liveEntries, change.file, 'live'), candidateImage: writeStill(candidateEntries, change.file, 'after') }));
  fs.writeFileSync(path.join(values.out, 'index.html'), renderPage(withImages, { liveName: live.name, candidateName: path.basename(values.candidate), firstScenes }));
  fs.writeFileSync(path.join(values.out, 'compare.json'), `${JSON.stringify({ live: live.name, compared, changes: withImages }, null, 2)}\n`);

  console.log(`[demo:compare] ${compared} stills compared to ${live.name}; ${changes.length} differ.`);
  for (const change of ordered) console.log(`  ${change.label}: ${describeChange(change)}${change.redrawn ? ' (redrawn on every shoot)' : ''}`);
  const unchangedNamed = firstScenes.filter((scene) => !changes.some((change) => change.scene === scene));
  if (unchangedNamed.length > 0) console.log(`[demo:compare] named, but no different from what is live: ${unchangedNamed.join(', ')}`);
  console.log(`[demo:compare] ${path.join(values.out, 'index.html')}`);
}

if (isEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(`[demo:compare] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
