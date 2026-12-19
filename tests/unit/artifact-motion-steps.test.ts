/**
 * A motion check's steps (#1508): what `kangentic_artifact_picture` takes as `steps`, the limits
 * that keep one call to a few seconds of the capture queue, and the strip its answer shows.
 * Each refusal names the step, so the agent can fix it and call again.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_STEP_PICTURES,
  MAX_STEP_WAIT_MS,
  MAX_TOTAL_WAIT_MS,
  motionStepsOf,
  stripBitmap,
  type FrameBitmap,
} from '../../src/main/artifacts/local/motion-steps';

function errorOf(raw: unknown): string {
  const result = motionStepsOf(raw);
  if (!('error' in result)) throw new Error('expected a refusal');
  return result.error;
}

describe('motionStepsOf', () => {
  it('takes no steps as a plain picture', () => {
    expect(motionStepsOf(undefined)).toEqual({});
    expect(motionStepsOf(null)).toEqual({});
  });

  it('keeps the steps in order, trimmed, with a wheel\'s missing fields filled', () => {
    const result = motionStepsOf([
      { picture: ' rest ' },
      { click: ' [data-option="B7"] ' },
      { wait: 400 },
      { wheel: { deltaY: 600 } },
      { wheel: { selector: '.view', deltaY: 120, shiftKey: true } },
      { picture: 'B7 panned' },
    ]);
    expect(result).toEqual({
      steps: [
        { picture: 'rest' },
        { click: '[data-option="B7"]' },
        { wait: 400 },
        { wheel: { deltaX: 0, deltaY: 600, shiftKey: false } },
        { wheel: { selector: '.view', deltaX: 0, deltaY: 120, shiftKey: true } },
        { picture: 'B7 panned' },
      ],
    });
  });

  it('names the step that is wrong', () => {
    expect(errorOf([{ picture: 'a' }, { wait: 1, click: 'b' }])).toContain('Step 1');
    expect(errorOf([{ picture: 'a' }, { hover: '.b' }])).toContain('Step 1: hover is not a step');
    expect(errorOf([{ click: '' }, { picture: 'a' }])).toContain('Step 0: click');
    expect(errorOf([{ wheel: { deltaY: 0 } }, { picture: 'a' }])).toContain('Step 0: wheel');
    expect(errorOf([{ wheel: { deltaY: 'down' } }, { picture: 'a' }])).toContain('Step 0: wheel');
  });

  it('holds a call to its limits: one wait, all waits, and the pictures', () => {
    expect(errorOf([{ wait: MAX_STEP_WAIT_MS + 1 }, { picture: 'a' }])).toContain(`0 to ${MAX_STEP_WAIT_MS}`);
    expect(errorOf([{ wait: 2.5 }, { picture: 'a' }])).toContain('whole milliseconds');
    const waits = Array.from({ length: Math.ceil(MAX_TOTAL_WAIT_MS / MAX_STEP_WAIT_MS) + 1 }, () => ({ wait: MAX_STEP_WAIT_MS }));
    expect(errorOf([...waits, { picture: 'a' }])).toContain(`more than ${MAX_TOTAL_WAIT_MS} ms`);
    const pictures = Array.from({ length: MAX_STEP_PICTURES + 1 }, (_unused, index) => ({ picture: `moment ${index}` }));
    expect(errorOf(pictures)).toContain(`at most ${MAX_STEP_PICTURES} pictures`);
  });

  it('refuses steps that picture nothing, and a list that is not one', () => {
    expect(errorOf([{ click: '.b' }, { wait: 100 }])).toContain('at least one');
    expect(errorOf([])).toContain('list of steps');
    expect(errorOf({ picture: 'a' })).toContain('list of steps');
  });
});

/** A frame of one color, BGRA. */
function solid(width: number, height: number, blue: number): FrameBitmap {
  const bitmap = Buffer.alloc(width * height * 4);
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    bitmap[offset] = blue;
    bitmap[offset + 3] = 0xff;
  }
  return { width, height, bitmap };
}

function pixel(frame: FrameBitmap, x: number, y: number): number[] {
  const offset = (y * frame.width + x) * 4;
  return [...frame.bitmap.subarray(offset, offset + 4)];
}

describe('stripBitmap', () => {
  it('lays every frame side by side in order, top-aligned, on a gray ground', () => {
    const strip = stripBitmap([solid(10, 6, 0x11), solid(20, 4, 0x22)]);
    // 16 of room around and between them.
    expect(strip.width).toBe(16 + 10 + 16 + 20 + 16);
    expect(strip.height).toBe(16 + 6 + 16);
    expect(pixel(strip, 16, 16)).toEqual([0x11, 0, 0, 0xff]);
    expect(pixel(strip, 16 + 9, 16 + 5)).toEqual([0x11, 0, 0, 0xff]);
    expect(pixel(strip, 16 + 10 + 16, 16)).toEqual([0x22, 0, 0, 0xff]);
    // Under the shorter frame, and between the two, is the ground.
    expect(pixel(strip, 16 + 10 + 16, 16 + 5)).toEqual([0x80, 0x80, 0x80, 0xff]);
    expect(pixel(strip, 16 + 10 + 4, 16)).toEqual([0x80, 0x80, 0x80, 0xff]);
  });
});
