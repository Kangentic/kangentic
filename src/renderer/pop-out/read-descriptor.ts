import { isPopOutKind } from '../../shared/pop-out/pop-out';
import type { PopOutDescriptor, PopOutKind } from '../../shared/pop-out/pop-out';

// Who this window is. The ONLY renderer module that asks the preload: every
// other reader goes through the three functions here, so a warm window (built
// hidden, adopted later) is read the same way everywhere.
// `tests/unit/pop-out-read-descriptor.test.ts` fails a second reader.

/**
 * Read this renderer's pop-out descriptor, if any. It is one of two things: the
 * base64 additionalArguments payload main attaches when it builds a pop-out
 * window for an open (read from process.argv in preload, so it survives an
 * in-window reload), or the descriptor a warm window was adopted with
 * (`popOut:adopt`). The preload holds both and answers
 * `electronAPI.popOut.getDescriptor()` live, so the answer changes from null to
 * a descriptor at adoption. Never cache it at module scope outside the entry.
 *
 * A bare `#<kind>` URL hash is a redundant fallback for the param-less global
 * 'stats' surface only, in case a window is ever opened without the argv flag.
 *
 * Returns null for the main window, and for a warm window not adopted yet.
 */
export function readPopOutDescriptor(): PopOutDescriptor | null {
  const fromPreload = window.electronAPI?.popOut?.getDescriptor?.() ?? null;
  // Validate the kind before trusting it: the descriptor is JSON-parsed from argv in
  // preload without kind validation, and an unrecognized kind would throw from
  // getSurface() at mount. An invalid one falls through to the hash / full-app fallback.
  if (fromPreload && isPopOutKind(fromPreload.kind)) return fromPreload;

  // A warm window's hash names its kind too, and it has no descriptor yet.
  if (readWarmPopOutKind() !== null) return null;

  const hash = window.location.hash.replace(/^#/, '');
  if (hash && isPopOutKind(hash) && hash === 'stats') {
    return { kind: 'stats', params: {} };
  }
  return null;
}

/**
 * The kind this window was built warm for, or null for any other window. It
 * stays set after the window is adopted. Validated here, because the preload
 * passes the command-line value on as written.
 */
export function readWarmPopOutKind(): PopOutKind | null {
  const warmKind = window.electronAPI?.popOut?.warmKind ?? null;
  return warmKind !== null && isPopOutKind(warmKind) ? warmKind : null;
}

/**
 * True in every pop-out window, a warm one included, and false in the main
 * window. The question "am I the main window" is asked through this, never by
 * testing the descriptor: a warm window has none until it is adopted, and it
 * is not the main window at any point.
 */
export function isPopOutWindow(): boolean {
  return readPopOutDescriptor() !== null || readWarmPopOutKind() !== null;
}
