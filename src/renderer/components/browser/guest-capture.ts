import { MARK_CAPTURE_HOLD_SCRIPT, MARK_CAPTURE_RELEASE_SCRIPT } from './inspectScript';
import type { NativeImageLike, WebviewElement } from './webview-types';

// A `<webview>` call can come back with nothing, or never settle, while the guest
// has not produced a frame (a young guest on a slow machine, or one already being
// captured). A caller that awaits it bare hangs with no error, so every wait on
// the guest goes through a bound here.

export const GUEST_CALL_TIMEOUT_MS = 3000;
export const CAPTURE_RETRY_DELAY_MS = 500;

/** `work`'s answer, or null when it has not settled in time. A rejection passes through. */
export async function withinTimeout<T>(work: Promise<T>, timeoutMs: number = GUEST_CALL_TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export interface GuestFrame {
  image: NativeImageLike;
  /** The image as a PNG data URL, encoded once here. */
  dataUrl: string;
}

const EMPTY_PNG_DATA_URL = 'data:image/png;base64,';

const OUTLINE_HOLD_TIMEOUT_MS = 500;

/** Runs a Mark outline script, giving up quietly: a guest that cannot run it has no outline to show. */
async function runOutlineScript(webview: WebviewElement, script: string): Promise<void> {
  if (typeof webview.executeJavaScript !== 'function') return;
  // report-ok: a guest that navigated or is gone has no outline to hold off.
  await withinTimeout(webview.executeJavaScript(script).catch(() => null), OUTLINE_HOLD_TIMEOUT_MS);
}

/** One capture of the guest: null when it timed out or held no pixels. A rejection passes through. */
export async function captureGuestFrame(webview: WebviewElement): Promise<GuestFrame | null> {
  // Mark's hover outline sits on the element a pick just took, so the capture
  // of that pick holds it off.
  await runOutlineScript(webview, MARK_CAPTURE_HOLD_SCRIPT);
  try {
    const image = await withinTimeout(webview.capturePage());
    if (!image) return null;
    const dataUrl = image.toDataURL();
    return dataUrl.length > EMPTY_PNG_DATA_URL.length ? { image, dataUrl } : null;
  } finally {
    void runOutlineScript(webview, MARK_CAPTURE_RELEASE_SCRIPT);
  }
}

/** Captures until a frame comes back, or null after `attempts` of them gave none. */
export async function captureGuestFrameWithRetry(webview: WebviewElement, attempts: number): Promise<GuestFrame | null> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await new Promise<void>((resolve) => setTimeout(resolve, CAPTURE_RETRY_DELAY_MS));
    const frame = await captureGuestFrame(webview);
    if (frame) return frame;
  }
  return null;
}
