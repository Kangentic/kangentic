/**
 * demo/compare-posters.mjs lists what the owner is asked to approve before a demo refresh goes live.
 * A still it leaves out is published unseen, so this pins that a changed, new or missing still is
 * always listed, that an identical one never is, and that a scene the gate knows to redraw on each
 * shoot is marked rather than dropped.
 *
 * Tier: Unit.
 */
import { describe, expect, it } from 'vitest';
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
  };
  const candidate = {
    'manifest.json': new Uint8Array([2]),
    'board.rust.frame.png': still(GRAY, { color: RED, size: 10 }),
    'boards.rust.frame.png': still(RED),
    'knowledge-graph.rust.frame.png': still(GRAY, { color: RED, size: 4 }),
    'welcome.rust.frame.png': still(GRAY),
  };
  const { compared, changes } = comparePosterSets(live, candidate, gateHelpers);

  it('lists a changed, a new and a missing still, and leaves out an identical one', () => {
    expect(compared).toBe(5);
    expect(changes.map(({ file, change, pixels }) => ({ file, change, pixels }))).toEqual([
      { file: 'board.rust.frame.png', change: 'changed', pixels: 100 },
      { file: 'boards.rust.frame.png', change: 'added', pixels: null },
      { file: 'knowledge-graph.rust.frame.png', change: 'changed', pixels: 16 },
      { file: 'card-drag.clay.frame.png', change: 'removed', pixels: null },
    ]);
  });

  it('marks a scene every shoot redraws and puts it last, with the named scenes first', () => {
    expect(changes.filter(({ redrawn }) => redrawn).map(({ scene }) => scene)).toEqual(['knowledge-graph']);
    expect(orderChanges(changes, ['boards']).map(({ scene }) => scene)).toEqual(['boards', 'board', 'card-drag', 'knowledge-graph']);
  });

  it('lists a still whose size changed', () => {
    const resized = new PNG({ width: 20, height: 40 });
    const result = comparePosterSets({ 'board.rust.frame.png': still(GRAY) }, { 'board.rust.frame.png': new Uint8Array(PNG.sync.write(resized)) }, gateHelpers);
    expect(result.changes).toMatchObject([{ change: 'changed', pixels: null }]);
  });
});

it('halvePng halves each side and averages the four pixels', () => {
  const half = PNG.sync.read(halvePng(still([0, 0, 0], { color: [200, 100, 40], size: 1 })));
  expect([half.width, half.height]).toEqual([20, 20]);
  expect([...half.data.subarray(0, 8)]).toEqual([50, 25, 10, 255, 0, 0, 0, 255]);
});
