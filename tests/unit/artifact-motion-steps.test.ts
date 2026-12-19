/**
 * A motion check's steps (#1508): what `kangentic_artifact_picture` takes as `steps`, the limits
 * that keep one call to a few seconds of the capture queue, and the strip its answer shows.
 * Each refusal names the step, so the agent can fix it and call again.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_PICTURE_LABEL_LENGTH,
  MAX_STEPS,
  MAX_WHEEL_DELTA,
  MotionStepMiss,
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

  it('holds the step count at MAX_STEPS: 24 pass, 25 are refused', () => {
    const waits = (count: number) => Array.from({ length: count }, () => ({ wait: 1 }));
    expect(motionStepsOf([...waits(MAX_STEPS - 1), { picture: 'a' }])).toHaveProperty('steps');
    expect(errorOf([...waits(MAX_STEPS), { picture: 'a' }])).toContain(`at most ${MAX_STEPS} steps`);
  });

  it.each([
    ['a string', 'click'],
    ['a number', 7],
    ['an array', [{ wait: 1 }]],
    ['null', null],
  ])('refuses a step that is %s', (_label, entry) => {
    expect(errorOf([{ picture: 'a' }, entry])).toContain('Step 1 needs exactly one of');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['over the limit', 'x'.repeat(MAX_PICTURE_LABEL_LENGTH + 1)],
    ['a number', 5],
    ['null', null],
  ])('refuses a picture label that is %s', (_label, label) => {
    expect(errorOf([{ picture: label }])).toContain('Step 0: picture');
  });

  it('accepts a picture label of exactly the limit, and trims it', () => {
    const label = 'x'.repeat(MAX_PICTURE_LABEL_LENGTH);
    expect(motionStepsOf([{ picture: label }])).toEqual({ steps: [{ picture: label }] });
    // The limit counts the raw text, before trimming.
    expect(motionStepsOf([{ picture: `  ${'x'.repeat(10)}  ` }])).toEqual({ steps: [{ picture: 'x'.repeat(10) }] });
  });

  it.each([
    ['negative', -1],
    ['fractional', 0.5],
    ['a string', '100'],
  ])('refuses a wait that is %s', (_label, wait) => {
    expect(errorOf([{ wait }, { picture: 'a' }])).toContain('Step 0: wait');
  });

  it('holds the total wait at MAX_TOTAL_WAIT_MS exactly', () => {
    expect(MAX_TOTAL_WAIT_MS).toBe(8_000);
    expect(motionStepsOf([{ wait: 3000 }, { wait: 3000 }, { wait: 2000 }, { picture: 'a' }])).toHaveProperty('steps');
    expect(errorOf([{ wait: 3000 }, { wait: 3000 }, { wait: 2001 }, { picture: 'a' }])).toContain(`more than ${MAX_TOTAL_WAIT_MS} ms`);
  });

  it('holds a wheel to MAX_WHEEL_DELTA either way', () => {
    expect(motionStepsOf([{ wheel: { deltaY: MAX_WHEEL_DELTA } }, { picture: 'a' }])).toHaveProperty('steps');
    expect(motionStepsOf([{ wheel: { deltaY: -MAX_WHEEL_DELTA } }, { picture: 'a' }])).toHaveProperty('steps');
    expect(errorOf([{ wheel: { deltaY: MAX_WHEEL_DELTA + 1 } }, { picture: 'a' }])).toContain('Step 0: wheel');
    expect(errorOf([{ wheel: { deltaX: -MAX_WHEEL_DELTA - 1 } }, { picture: 'a' }])).toContain('Step 0: wheel');
  });

  it('takes a wheel with deltaX alone, and counts a null delta as 0', () => {
    expect(motionStepsOf([{ wheel: { deltaX: 40 } }, { picture: 'a' }])).toEqual({
      steps: [{ wheel: { deltaX: 40, deltaY: 0, shiftKey: false } }, { picture: 'a' }],
    });
    expect(motionStepsOf([{ wheel: { deltaX: null, deltaY: 100 } }, { picture: 'a' }])).toEqual({
      steps: [{ wheel: { deltaX: 0, deltaY: 100, shiftKey: false } }, { picture: 'a' }],
    });
    expect(errorOf([{ wheel: { deltaX: null, deltaY: null } }, { picture: 'a' }])).toContain('Step 0: wheel');
  });

  it('carries shiftKey only when it is exactly true', () => {
    const shiftOf = (shiftKey: unknown) => {
      const result = motionStepsOf([{ wheel: { deltaY: 10, shiftKey } }, { picture: 'a' }]);
      if (!('steps' in result) || !result.steps) throw new Error('expected steps');
      const [first] = result.steps;
      return 'wheel' in first ? first.wheel.shiftKey : null;
    };
    expect(shiftOf(true)).toBe(true);
    expect(shiftOf(false)).toBe(false);
    expect(shiftOf('true')).toBe(false);
    expect(shiftOf(1)).toBe(false);
  });

  it('refuses a wheel selector that is present but not a selector, and drops a null one', () => {
    expect(errorOf([{ wheel: { selector: '', deltaY: 10 } }, { picture: 'a' }])).toContain("wheel's selector");
    expect(errorOf([{ wheel: { selector: 5, deltaY: 10 } }, { picture: 'a' }])).toContain("wheel's selector");
    const result = motionStepsOf([{ wheel: { selector: null, deltaY: 10 } }, { picture: 'a' }]);
    if (!('steps' in result) || !result.steps) throw new Error('expected steps');
    const [first] = result.steps;
    expect(first).toEqual({ wheel: { deltaX: 0, deltaY: 10, shiftKey: false } });
    expect(first).not.toHaveProperty('wheel.selector');
  });

  it('refuses a click selector over 500 characters, and trims one at the limit', () => {
    expect(errorOf([{ click: 'a'.repeat(501) }, { picture: 'a' }])).toContain('Step 0: click');
    const atLimit = 'a'.repeat(500);
    expect(motionStepsOf([{ click: atLimit }, { picture: 'a' }])).toEqual({ steps: [{ click: atLimit }, { picture: 'a' }] });
    expect(motionStepsOf([{ click: '  .b  ' }, { picture: 'a' }])).toEqual({ steps: [{ click: '.b' }, { picture: 'a' }] });
  });
});

describe('MotionStepMiss', () => {
  it.each([
    ['invalid', 'Step 3 names something that is not a CSS selector.'],
    ['missing', 'Nothing on the board matches the selector in step 3.'],
    ['left_board', "The board's page was gone by step 3. A step before it may have followed a link."],
  ] as const)('says %s and names the step', (reason, message) => {
    const miss = new MotionStepMiss(3, reason);
    expect(miss.message).toBe(message);
    expect(miss.stepIndex).toBe(3);
    expect(miss.reason).toBe(reason);
    expect(miss).toBeInstanceOf(Error);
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
    // The first and last pixels of the strip are ground too: the fill covers every byte.
    expect(pixel(strip, 0, 0)).toEqual([0x80, 0x80, 0x80, 0xff]);
    expect(pixel(strip, strip.width - 1, strip.height - 1)).toEqual([0x80, 0x80, 0x80, 0xff]);
    expect(strip.bitmap.length).toBe(strip.width * strip.height * 4);
  });
});
