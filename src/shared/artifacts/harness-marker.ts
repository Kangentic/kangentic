/**
 * The attribute a page's own harness puts on a style sheet it injects: styles that dress the
 * page for a host (the web demo's still and embed rules, its faces, its extension shield) and
 * are not the app's. A capture of the page (`serializePageScript`,
 * `src/main/artifacts/local/page-serializer.ts`) reads no sheet whose element carries it, so a
 * design kit keeps only the app's own styles (#1495). `demo/boot.js` is a classic script that
 * imports nothing, so it writes the same name out, and `tests/unit/harness-marker.test.ts` holds
 * the two in step.
 */
export const HARNESS_STYLE_ATTRIBUTE = 'data-kangentic-harness';
