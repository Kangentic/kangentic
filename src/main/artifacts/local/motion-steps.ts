/**
 * A motion check (#1508): `kangentic_artifact_picture` with `steps` clicks, scrolls, waits and
 * pictures a live prototype in the same hidden still page a picture uses, so the Design agent can
 * see a transition it drew without a Browser pane or a server of its own. The page is one per call,
 * waits in the one-at-a-time capture queue, and is destroyed after.
 *
 * Time is real time at the still page's own frame rate, and input is dispatched by a script in the
 * board's frame. That adds no debugger to the page. CDP's virtual time
 * (`Emulation.setVirtualTimePolicy`) would make frames repeat exactly, but it is marked
 * experimental, needs a debugger attached to every hidden page, and a prototype the owner plays
 * runs in real time anyway. The limits below keep one call to a few seconds of the queue.
 */

/** One step of a motion check, run in order. */
export type MotionStep =
  | { wait: number }
  | { click: string }
  | { wheel: { selector?: string; deltaX: number; deltaY: number; shiftKey: boolean } }
  | { picture: string };

/** The longest one wait may be, in milliseconds. */
export const MAX_STEP_WAIT_MS = 3_000;
/** The most all of a call's waits may add up to, so one check holds the capture queue for seconds, not minutes. */
export const MAX_TOTAL_WAIT_MS = 8_000;
/** The most pictures one call takes. */
export const MAX_STEP_PICTURES = 6;
/** The most steps one call runs. */
export const MAX_STEPS = 24;
/** The longest a picture's label may be. */
export const MAX_PICTURE_LABEL_LENGTH = 60;
/** The largest scroll one wheel step sends, in pixels, either way. */
export const MAX_WHEEL_DELTA = 5_000;
const MAX_STEP_SELECTOR_LENGTH = 500;

/**
 * Why a step could not run: its selector is not one, it finds nothing on the board, or the board's
 * page was gone by then, as when an earlier click followed a link.
 */
export class MotionStepMiss extends Error {
  constructor(readonly stepIndex: number, readonly reason: 'invalid' | 'missing' | 'left_board') {
    super(motionStepMissMessage(stepIndex, reason));
    this.name = 'MotionStepMiss';
  }
}

function motionStepMissMessage(stepIndex: number, reason: MotionStepMiss['reason']): string {
  if (reason === 'invalid') return `Step ${stepIndex} names something that is not a CSS selector.`;
  if (reason === 'missing') return `Nothing on the board matches the selector in step ${stepIndex}.`;
  return `The board's page was gone by step ${stepIndex}. A step before it may have followed a link.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectorOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_STEP_SELECTOR_LENGTH ? value.trim() : null;
}

function deltaOf(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_WHEEL_DELTA ? value : null;
}

/**
 * The steps an agent passed, checked, or the sentence that says which one is wrong. Undefined when
 * it passed none. Each step has exactly one of wait, click, wheel or picture.
 */
export function motionStepsOf(raw: unknown): { steps?: MotionStep[] } | { error: string } {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'steps is a list of steps, each one of { "wait": ms }, { "click": selector }, { "wheel": { deltaY } } or { "picture": label }.' };
  if (raw.length > MAX_STEPS) return { error: `steps holds at most ${MAX_STEPS} steps.` };
  const steps: MotionStep[] = [];
  let waited = 0;
  let pictures = 0;
  for (const [index, entry] of raw.entries()) {
    const keys = isRecord(entry) ? Object.keys(entry) : [];
    if (!isRecord(entry) || keys.length !== 1) {
      return { error: `Step ${index} needs exactly one of wait, click, wheel or picture.` };
    }
    const [kind] = keys;
    const value = entry[kind];
    if (kind === 'wait') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_STEP_WAIT_MS) {
        return { error: `Step ${index}: wait is whole milliseconds from 0 to ${MAX_STEP_WAIT_MS}.` };
      }
      waited += value;
      if (waited > MAX_TOTAL_WAIT_MS) return { error: `The waits add up to more than ${MAX_TOTAL_WAIT_MS} ms. Picture fewer moments, or closer together.` };
      steps.push({ wait: value });
    } else if (kind === 'click') {
      const selector = selectorOf(value);
      if (selector === null) return { error: `Step ${index}: click is a CSS selector on the board, like "[aria-pressed] + button".` };
      steps.push({ click: selector });
    } else if (kind === 'wheel') {
      const fields = isRecord(value) ? value : null;
      const deltaX = fields ? deltaOf(fields.deltaX) : null;
      const deltaY = fields ? deltaOf(fields.deltaY) : null;
      if (!fields || deltaX === null || deltaY === null || (deltaX === 0 && deltaY === 0)) {
        return { error: `Step ${index}: wheel needs deltaX or deltaY, in pixels up to ${MAX_WHEEL_DELTA} either way.` };
      }
      const hasSelector = fields.selector !== undefined && fields.selector !== null;
      const selector = hasSelector ? selectorOf(fields.selector) : null;
      if (hasSelector && selector === null) return { error: `Step ${index}: wheel's selector is a CSS selector on the board.` };
      steps.push({ wheel: { ...(selector !== null ? { selector } : {}), deltaX, deltaY, shiftKey: fields.shiftKey === true } });
    } else if (kind === 'picture') {
      if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_PICTURE_LABEL_LENGTH) {
        return { error: `Step ${index}: picture is a short label for the moment, up to ${MAX_PICTURE_LABEL_LENGTH} characters, like "B7 panned".` };
      }
      pictures += 1;
      if (pictures > MAX_STEP_PICTURES) return { error: `steps takes at most ${MAX_STEP_PICTURES} pictures.` };
      steps.push({ picture: value.trim() });
    } else {
      return { error: `Step ${index}: ${kind} is not a step. Use wait, click, wheel or picture.` };
    }
  }
  if (pictures === 0) return { error: 'steps needs at least one { "picture": label }, or it pictures nothing.' };
  return { steps };
}

/**
 * Run in the board's own frame: press the element `selector` finds at its center, as a mouse would,
 * with the pointer and mouse events a prototype's own listeners read. 'ok', 'invalid' or 'missing'.
 */
export function clickScript(selector: string): string {
  return `(() => {
  let element;
  try { element = document.querySelector(${JSON.stringify(selector)}); } catch { return 'invalid'; }
  if (!element) return 'missing';
  const box = element.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, button: 0 };
  const pointer = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  element.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
  element.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }));
  if (typeof element.focus === 'function') element.focus({ preventScroll: true });
  element.dispatchEvent(new PointerEvent('pointerup', pointer));
  element.dispatchEvent(new MouseEvent('mouseup', at));
  element.dispatchEvent(new MouseEvent('click', at));
  return 'ok';
})()`;
}

/**
 * Run in the board's own frame: one wheel turn over the element `selector` finds, or the board's
 * center. A script's wheel event moves nothing by itself, so unless a listener took it, the nearest
 * box that scrolls is scrolled by the same amount, as a real wheel would. Shift turns a vertical
 * turn sideways, as it does in the browser. 'ok', 'invalid' or 'missing'.
 */
export function wheelScript(wheel: { selector?: string; deltaX: number; deltaY: number; shiftKey: boolean }): string {
  return `(() => {
  const wheel = ${JSON.stringify(wheel)};
  let element;
  if (wheel.selector !== undefined) {
    try { element = document.querySelector(wheel.selector); } catch { return 'invalid'; }
    if (!element) return 'missing';
  } else {
    element = document.elementFromPoint(innerWidth / 2, Math.min(innerHeight, document.documentElement.clientHeight) / 2) ?? document.documentElement;
  }
  const box = element.getBoundingClientRect();
  const sideways = wheel.shiftKey && wheel.deltaX === 0;
  const deltaX = sideways ? wheel.deltaY : wheel.deltaX;
  const deltaY = sideways ? 0 : wheel.deltaY;
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, view: window, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, deltaX: wheel.deltaX, deltaY: wheel.deltaY, deltaMode: 0, shiftKey: wheel.shiftKey });
  if (!element.dispatchEvent(event)) return 'ok';
  const scrolls = (node) => {
    const style = getComputedStyle(node);
    return (deltaY !== 0 && /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight)
      || (deltaX !== 0 && /(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth);
  };
  let target = element;
  while (target && target !== document.documentElement && !scrolls(target)) target = target.parentElement;
  (target && target !== document.documentElement ? target : (document.scrollingElement ?? document.documentElement)).scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
  return 'ok';
})()`;
}

/** One frame's pixels, BGRA rows top to bottom, as Electron's `toBitmap` gives them. */
export interface FrameBitmap {
  width: number;
  height: number;
  bitmap: Buffer;
}

/** The room between two frames in a strip, and around them. */
const STRIP_GAP = 16;
/** The strip's background between frames: a mid gray, so a light and a dark frame both stand off it. */
const STRIP_BACKGROUND = Buffer.from([0x80, 0x80, 0x80, 0xff]);

/**
 * Every frame side by side, top-aligned, in order, on a gray ground: the one picture of a motion
 * check the agent looks at, so seeing six moments costs one image, not six. Pure, so a test can
 * check it without Electron.
 */
export function stripBitmap(frames: readonly FrameBitmap[]): FrameBitmap {
  const width = frames.reduce((sum, frame) => sum + frame.width, 0) + STRIP_GAP * (frames.length + 1);
  const height = Math.max(0, ...frames.map((frame) => frame.height)) + STRIP_GAP * 2;
  // One native fill of the four-byte pixel, which tiles exactly: a strip is whole pixels.
  const bitmap = Buffer.alloc(width * height * 4, STRIP_BACKGROUND);
  let left = STRIP_GAP;
  for (const frame of frames) {
    const rowBytes = frame.width * 4;
    for (let row = 0; row < frame.height; row += 1) {
      frame.bitmap.copy(bitmap, ((STRIP_GAP + row) * width + left) * 4, row * rowBytes, (row + 1) * rowBytes);
    }
    left += frame.width + STRIP_GAP;
  }
  return { width, height, bitmap };
}
