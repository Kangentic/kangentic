import { useCallback, useEffect, useRef, useState } from 'react';
import { movedPastSlop } from '../../../shared/artifacts/artifact-marks';
import { reportRendererFailure } from '../../utils/renderer-failure';

// Mark mode's canvas over the page (#1370 [17]). A press that moves past the
// click slop draws a stroke; one that does not is a click, which picks the
// page element under it. A move with nothing pressed is a hover, the wheel
// and a middle-button drag scroll the page, all through the host's callbacks.
//
// Strokes are in CSS px relative to the canvas's bounding rect. The canvas
// shows a stroke only until the page layer draws it, and the capture
// compositor blits any still showing when Send captures the page.

export interface DrawPoint {
  x: number;
  y: number;
}

export type Stroke = DrawPoint[];

/** `PointerEvent.button` and its `buttons` flag for the left button. */
const LEFT_BUTTON = 0;
const LEFT_BUTTON_FLAG = 1;
/** `PointerEvent.button` for the middle button. */
const MIDDLE_BUTTON = 1;

/**
 * What a `pointermove` does to a press when other buttons are in play. A chorded
 * press has `button` 0 with its flag set. A release of the left button under
 * another one leaves the flag off, and with nothing left to fire `pointerup`, that
 * move is the press's only end.
 */
export function chordedStrokeChange(
  pressed: boolean,
  event: { button: number; buttons: number },
): 'start' | 'end' | null {
  const leftHeld = (event.buttons & LEFT_BUTTON_FLAG) !== 0;
  if (!pressed && event.button === LEFT_BUTTON && leftHeld) return 'start';
  if (pressed && event.button === LEFT_BUTTON && !leftHeld) return 'end';
  return null;
}

interface UseDrawingOverlayOptions {
  enabled: boolean;
  color?: string;
  lineWidth?: number;
  /** Runs as a stroke starts, whichever way it started. */
  onStrokeStart?: () => void;
  /**
   * Takes a finished stroke. The canvas keeps drawing it until the returned
   * promise settles, then drops it: by then the page draws it, so the ink
   * never blinks out between the two.
   */
  onStrokeEnd?: (stroke: Stroke) => Promise<void> | void;
  /** A press that never moved past the click slop, at the point it started. */
  onClick?: (point: DrawPoint) => void;
  /** The pointer moved with nothing pressed, or left the canvas (null). */
  onHover?: (point: DrawPoint | null) => void;
  /** A wheel turn over the canvas, at its point. */
  onWheel?: (event: React.WheelEvent<HTMLCanvasElement>, point: DrawPoint) => void;
  /** A middle-button drag moved by `(deltaX, deltaY)` screen px, now at `point`. */
  onMiddleDrag?: (deltaX: number, deltaY: number, point: DrawPoint) => void;
}

/** A press on the canvas keeps focus where it is. The canvas takes no focus, so
 *  the default would drop it to `<body>` and off the note beside the drawing. */
function keepFocusOnCanvasPress(event: React.MouseEvent<HTMLCanvasElement>): void {
  event.preventDefault();
}

export function useDrawingOverlay({
  enabled,
  color = '#ff3b3b',
  lineWidth = 3,
  onStrokeStart,
  onStrokeEnd,
  onClick,
  onHover,
  onWheel,
  onMiddleDrag,
}: UseDrawingOverlayOptions) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const drawingRef = useRef(false);
  const currentStrokeRef = useRef<Stroke>([]);
  /** Where a left press started, until it moves past the slop (a stroke) or lifts (a click). */
  const pressStartRef = useRef<DrawPoint | null>(null);
  /** The last point of a middle-button drag. */
  const middleLastRef = useRef<DrawPoint | null>(null);

  const sizeCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    canvas.width = Math.floor(rect.width);
    canvas.height = Math.floor(rect.height);
  }, []);

  useEffect(() => {
    sizeCanvas();
    const observer = new ResizeObserver(() => sizeCanvas());
    if (canvasRef.current) observer.observe(canvasRef.current);
    return () => observer.disconnect();
  }, [sizeCanvas]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of strokes) {
      if (stroke.length === 0) continue;
      ctx.beginPath();
      stroke.forEach((point, index) => {
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      ctx.stroke();
    }
  }, [strokes, color, lineWidth]);

  const pointFromEvent = useCallback((event: React.PointerEvent<HTMLCanvasElement>): DrawPoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);

  const releaseCapture = useCallback((pointerId: number) => {
    try {
      canvasRef.current?.releasePointerCapture(pointerId);
    } catch {
      // report-ok: the capture was already released by the browser (fast drags
      // can fire pointerLeave + pointerUp in close succession; the second
      // release throws InvalidPointerId on some browser builds).
    }
  }, []);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!enabled) return;
    const point = pointFromEvent(event);
    if (!point) return;
    if (event.button === MIDDLE_BUTTON) {
      middleLastRef.current = point;
      canvasRef.current?.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== LEFT_BUTTON) return;
    // A click or a stroke: the move past the slop decides.
    pressStartRef.current = point;
    canvasRef.current?.setPointerCapture(event.pointerId);
  }, [enabled, pointFromEvent]);

  const startStroke = useCallback((start: DrawPoint, point: DrawPoint) => {
    drawingRef.current = true;
    const started: Stroke = [start, point];
    currentStrokeRef.current = started;
    setStrokes((previous) => [...previous, started]);
    onHover?.(null);
    onStrokeStart?.();
  }, [onHover, onStrokeStart]);

  const onPointerUp = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (middleLastRef.current) {
      middleLastRef.current = null;
      releaseCapture(event.pointerId);
      return;
    }
    const pressStart = pressStartRef.current;
    pressStartRef.current = null;
    if (!drawingRef.current) {
      if (!pressStart) return;
      releaseCapture(event.pointerId);
      // A lift outside the canvas is not a click on the page.
      if (event.type === 'pointerup') onClick?.(pressStart);
      return;
    }
    drawingRef.current = false;
    const finished = currentStrokeRef.current;
    if (onStrokeEnd && finished.length > 0) {
      void Promise.resolve(onStrokeEnd(finished))
        .catch((error: unknown) => {
          // The stroke leaves the canvas below without ever becoming an annotation mark.
          reportRendererFailure('browser', 'stroke_end', error);
        })
        .finally(() => setStrokes((previous) => previous.filter((stroke) => stroke !== finished)));
    }
    releaseCapture(event.pointerId);
    currentStrokeRef.current = [];
  }, [onClick, onStrokeEnd, releaseCapture]);

  const onPointerLeave = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    onHover?.(null);
    onPointerUp(event);
  }, [onHover, onPointerUp]);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!enabled) return;
    const point = pointFromEvent(event);
    if (!point) return;
    const middleLast = middleLastRef.current;
    if (middleLast) {
      middleLastRef.current = point;
      onMiddleDrag?.(point.x - middleLast.x, point.y - middleLast.y, point);
      return;
    }
    // The left button going down or up with another one held, push-to-talk above
    // all, reports as a move and fires neither `pointerdown` nor `pointerup`.
    const change = chordedStrokeChange(drawingRef.current || pressStartRef.current !== null, event);
    if (change === 'start') {
      onPointerDown(event);
      return;
    }
    if (change === 'end') {
      onPointerUp(event);
      return;
    }
    const pressStart = pressStartRef.current;
    if (!drawingRef.current) {
      if (!pressStart) {
        onHover?.(point);
        return;
      }
      if (movedPastSlop(pressStart.x, pressStart.y, point.x, point.y)) startStroke(pressStart, point);
      return;
    }
    // Capture the new array at schedule time. Without this, fast drags
    // race onPointerUp/onPointerLeave: if up fires between the setStrokes
    // schedule and flush, the updater reads currentStrokeRef.current
    // AFTER it was reset to [] and commits an empty stroke, blanking the
    // visible drawing.
    const nextStroke = [...currentStrokeRef.current, point];
    currentStrokeRef.current = nextStroke;
    setStrokes((previous) => {
      const next = previous.slice();
      next[next.length - 1] = nextStroke;
      return next;
    });
  }, [enabled, onMiddleDrag, onHover, onPointerDown, onPointerUp, pointFromEvent, startStroke]);

  const onWheelEvent = useCallback((event: React.WheelEvent<HTMLCanvasElement>) => {
    if (!enabled || !onWheel) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    onWheel(event, { x: event.clientX - rect.left, y: event.clientY - rect.top });
  }, [enabled, onWheel]);

  // Reset transient draw state whenever enabled toggles. Catches the case
  // where the user toggles the mode off and on again to "kick" stuck state.
  useEffect(() => {
    drawingRef.current = false;
    currentStrokeRef.current = [];
    pressStartRef.current = null;
    middleLastRef.current = null;
  }, [enabled]);

  return {
    canvasRef,
    strokes,
    handlers: {
      onMouseDown: keepFocusOnCanvasPress,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onPointerLeave,
      onWheel: onWheelEvent,
    },
  };
}
