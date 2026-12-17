/**
 * The Browser pane's engine, as a browser tool reports it (kangentic.com #192).
 *
 * The pane is a `<webview>` in Kangentic's own Electron, and Electron's Chromium
 * trails Chrome stable: Electron 45 shipped Chromium 156 while visitors ran
 * Chrome 159. Chrome 158 started blocking script `focus()` in a sandboxed frame,
 * so an agent checking a page in the pane saw it pass where it failed for every
 * visitor. Naming the engine in `kangentic_browser_open_pane` and
 * `kangentic_browser_list_panes` lets an agent say which Chromium it checked on
 * and ask the user to confirm in their own browser, without running eval.
 *
 * Main and every guest run the same binary, so main's `process.versions` is the
 * pane's engine. It is this computer's, hence `location: 'local'`.
 */

export interface BrowserEngine {
  /** Chromium's full version, as `process.versions.chrome` gives it. */
  chromium: string;
  /** The Chromium major, the number Chrome's release notes and chromestatus use. */
  chromiumMajor: number | null;
  electron: string;
  location: 'local';
  note: string;
}

export function browserEngine(): BrowserEngine {
  const chromium = process.versions.chrome ?? 'unknown';
  const parsedMajor = Number.parseInt(chromium, 10);
  const chromiumMajor = Number.isFinite(parsedMajor) ? parsedMajor : null;
  const label = chromiumMajor === null ? 'an unknown Chromium' : `Chromium ${chromiumMajor}`;
  return {
    chromium,
    chromiumMajor,
    electron: process.versions.electron ?? 'unknown',
    location: 'local',
    note: `The pane runs ${label}, which can trail Chrome stable. When a result depends on recent browser behavior (focus, sandboxed frames, permissions, a new CSS or API feature), say which Chromium you checked on and ask the user to confirm in their own browser.`,
  };
}
