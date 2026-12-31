/**
 * demo/compare-posters.mjs lists what the owner is asked to approve before a demo refresh goes live.
 * A still it leaves out is published unseen, so this pins that a changed, new or missing still is
 * always listed, that an identical one never is, and that a scene the gate knows to redraw on each
 * shoot is marked rather than dropped. The command is run over two small sets, so what it lists
 * reaches the page the owner reads.
 *
 * Tier: Unit.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { PNG } from 'pngjs';
import { comparePosterSets, halvePng, orderChanges } from '../../demo/compare-posters.mjs';
import * as gateHelpers from '../captures/helpers/poster-gate';

type Color = [number, number, number];

/** A solid PNG, with a block of another color in it when one is given. */
function still(color: Color, block?: { color: Color; size: number }): Uint8Array {
  const image = new PNG({ width: 40, height: 40 });
  for (let pixel = 0; pixel < 1600; pixel += 1) {
    const inBlock = block !== undefined && pixel % 40 < block.size && Math.floor(pixel / 40) < block.size;
    image.data.set([...(inBlock ? block.color : color), 255], pixel * 4);
  }
  return new Uint8Array(PNG.sync.write(image));
}

const GRAY: Color = [120, 120, 120];
const RED: Color = [255, 0, 0];

describe('comparePosterSets', () => {
  const live = {
    'manifest.json': new Uint8Array([1]),
    'board.rust.frame.png': still(GRAY),
    'card-drag.clay.frame.png': still(GRAY),
    'knowledge-graph.rust.frame.png': still(GRAY),
    'welcome.rust.frame.png': still(GRAY),
    'activity-overlay.rust.frame.png': still(GRAY),
    'browser-annotations.rust.frame.png': still(GRAY),
  };
  const candidate = {
    'manifest.json': new Uint8Array([2]),
    'board.rust.frame.png': still(GRAY, { color: RED, size: 10 }),
    'boards.rust.frame.png': still(RED),
    'knowledge-graph.rust.frame.png': still(GRAY, { color: RED, size: 4 }),
    'welcome.rust.frame.png': still(GRAY),
    'activity-overlay.rust.frame.png': still(GRAY, { color: RED, size: 3 }),
    'browser-annotations.rust.frame.png': still(GRAY, { color: RED, size: 2 }),
  };
  const { compared, changes } = comparePosterSets(live, candidate, gateHelpers);

  it('lists a changed, a new and a missing still, and leaves out an identical one', () => {
    expect(compared).toBe(7);
    expect(changes.map(({ file, change, pixels }) => ({ file, change, pixels }))).toEqual([
      { file: 'board.rust.frame.png', change: 'changed', pixels: 100 },
      { file: 'boards.rust.frame.png', change: 'added', pixels: null },
      { file: 'knowledge-graph.rust.frame.png', change: 'changed', pixels: 16 },
      { file: 'activity-overlay.rust.frame.png', change: 'changed', pixels: 9 },
      { file: 'browser-annotations.rust.frame.png', change: 'changed', pixels: 4 },
      { file: 'card-drag.clay.frame.png', change: 'removed', pixels: null },
    ]);
  });

  it('marks a scene every shoot redraws and puts it last, with the named scenes first', () => {
    // browser-annotations has a known difference between OSes, not between two shoots on one.
    expect(changes.filter(({ redrawn }) => redrawn).map(({ scene }) => scene)).toEqual(['knowledge-graph', 'activity-overlay']);
    expect(orderChanges(changes, ['boards']).map(({ scene }) => scene))
      .toEqual(['boards', 'board', 'browser-annotations', 'card-drag', 'knowledge-graph', 'activity-overlay']);
  });

  it('lists a still whose size changed', () => {
    const resized = new PNG({ width: 20, height: 40 });
    const result = comparePosterSets({ 'board.rust.frame.png': still(GRAY) }, { 'board.rust.frame.png': new Uint8Array(PNG.sync.write(resized)) }, gateHelpers);
    expect(result.changes).toMatchObject([{ change: 'changed', pixels: null }]);
  });
});

// --live names the old set on disk, so nothing is downloaded. The command bundles the gate's helpers
// with esbuild first, which is slow on a loaded machine.
describe('the demo:compare command', { timeout: 60_000 }, () => {
  function compare(first: string): { status: number | null; stderr: string; page: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-compare-'));
    try {
      const writeSet = (name: string, scenes: Record<string, Uint8Array>): string => {
        const manifest = { scenes: Object.fromEntries(Object.keys(scenes).map((scene) => [scene, {}])) };
        const stills = Object.fromEntries(Object.entries(scenes).map(([scene, bytes]) => [`${scene}.rust.frame.png`, bytes]));
        const zipPath = path.join(root, name);
        fs.writeFileSync(zipPath, zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), ...stills }));
        return zipPath;
      };
      const liveZip = writeSet('live.zip', { board: still(GRAY), welcome: still(GRAY), 'card-drag': still(GRAY) });
      const candidateZip = writeSet('candidate.zip', { board: still(RED), welcome: still(GRAY), boards: still(RED) });
      const out = path.join(root, 'out');
      const script = path.resolve(__dirname, '../../demo/compare-posters.mjs');
      const result = spawnSync(process.execPath, [script, '--candidate', candidateZip, '--live', liveZip, '--out', out, '--first', first], { encoding: 'utf8' });
      const pagePath = path.join(out, 'index.html');
      return { status: result.status, stderr: result.stderr, page: fs.existsSync(pagePath) ? fs.readFileSync(pagePath, 'utf8') : '' };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('puts every changed, new and missing still on the page', () => {
    const { status, stderr, page } = compare('boards');
    expect(status, stderr).toBe(0);
    for (const label of ['board rust', 'boards rust', 'card-drag rust']) expect(page).toContain(`<h2>${label}</h2>`);
    expect(page).not.toContain('<h2>welcome rust</h2>');
  });

  it('exits 1 naming a --first scene the new set does not have', () => {
    const { status, stderr } = compare('boards,bord');
    expect(stderr).toContain('--first names bord');
    expect(status).toBe(1);
  });
});

it('halvePng halves each side and averages the four pixels', () => {
  const half = PNG.sync.read(halvePng(still([0, 0, 0], { color: [200, 100, 40], size: 1 })));
  expect([half.width, half.height]).toEqual([20, 20]);
  expect([...half.data.subarray(0, 8)]).toEqual([50, 25, 10, 255, 0, 0, 0, 255]);
});
