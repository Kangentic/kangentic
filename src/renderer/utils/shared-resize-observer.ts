/**
 * One `ResizeObserver` for every element that only needs to hear that its
 * size changed, so a board with hundreds of cards does not make one observer
 * per card (#1330: the card's PR pill). A callback runs with the entry for its
 * own element. An element is observed once however many callbacks it has.
 */
type ResizeCallback = (entry: ResizeObserverEntry) => void;

// hmr-safe: a re-evaluation starts a fresh observer and map. Elements observed
// through the old module stay on the old observer, and their cleanup closes
// over the old functions, so nothing is lost or observed twice.
const callbacksByElement = new Map<Element, Set<ResizeCallback>>();
// hmr-safe: created lazily with the map above, for the same reason.
let observer: ResizeObserver | null = null;

function sharedObserver(): ResizeObserver {
  if (!observer) {
    observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const callbacks = callbacksByElement.get(entry.target);
        if (!callbacks) continue;
        for (const callback of callbacks) callback(entry);
      }
    });
  }
  return observer;
}

/** Calls `callback` whenever `element` resizes, and once after it is first laid out. Returns the unsubscribe. */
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
