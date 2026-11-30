import { useEffect, useState, type RefObject } from 'react';

/**
 * The border-box height of the element `ref` points at, kept current by a
 * ResizeObserver, or null before the first measure and while nothing is attached.
 *
 * The observer reports once on `observe`, so the first value arrives in the
 * frame the element is laid out; a caller draws its own fallback until then.
 * The ref is read once on mount: attach it to an element that is always rendered.
 */
export function useElementHeight(ref: RefObject<HTMLElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const borderBox = entry?.borderBoxSize?.[0];
      setHeight(borderBox ? borderBox.blockSize : element.getBoundingClientRect().height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return height;
}
