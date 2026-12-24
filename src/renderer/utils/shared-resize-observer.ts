/**
 * One `ResizeObserver` for every element that only needs to hear that its
 * size changed, so a board with hundreds of cards does not make one observer
 * per card (#1330: the card's PR pill). A callback runs with the entry for its
 * own element. An element is observed once however many callbacks it has.
 */
import { reportRendererFailure } from './renderer-failure';

type ResizeCallback = (entry: ResizeObserverEntry) => void;

// hmr-safe: a re-evaluation starts a fresh observer and map, and the two copies
// share nothing. A caller whose effect did not re-run stays on the old copy's
// observer, which still calls it, and its unsubscribe closes over that same copy.
const callbacksByElement = new Map<Element, Set<ResizeCallback>>();
// hmr-safe: created lazily with the map above, for the same reason.
let observer: ResizeObserver | null = null;

function sharedObserver(): ResizeObserver {
  if (!observer) {
    observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const callbacks = callbacksByElement.get(entry.target);
        if (!callbacks) continue;
        for (const callback of callbacks) {
          try {
            callback(entry);
          } catch (error) {
            // One subscriber's failure must not skip every other element in this batch.
            reportRendererFailure('resize-observer', 'callback', error);
          }
        }
      }
    });
  }
  return observer;
}

/**
 * Calls `callback` whenever `element` resizes. Only the first callback on an
 * element also runs once after the element is first laid out, so a caller
 * measures once itself rather than waiting for that call. Returns the
 * unsubscribe.
 */
export function observeResize(element: Element, callback: ResizeCallback): () => void {
  let callbacks = callbacksByElement.get(element);
  if (!callbacks) {
    callbacks = new Set();
    callbacksByElement.set(element, callbacks);
    sharedObserver().observe(element);
  }
  callbacks.add(callback);
  return () => {
    const current = callbacksByElement.get(element);
    if (!current) return;
    current.delete(callback);
    if (current.size === 0) {
      callbacksByElement.delete(element);
      observer?.unobserve(element);
    }
  };
}
