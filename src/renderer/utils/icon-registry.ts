/**
 * Column and shortcut icons by persisted name, without lucide-react's whole icon map.
 *
 * A column's icon (and a command shortcut's) is stored as a kebab-case name, so resolving any name
 * once meant importing all of lucide's `icons` (about 1,800 glyphs). That map is most of an eager
 * renderer chunk and, in the web demo, 2.3 MB of a page's first frame (demo/README.md, What the page
 * ships). So a name resolves in two tiers:
 *
 * - `CORE_ICONS`, named imports of every icon the default board, the shortcut presets and the demo
 *   dataset use, resolved synchronously. `tests/unit/default-swimlanes-seed-parity.test.ts` keeps
 *   every shipped default in this set, so a stock board never loads the map.
 * - The full map in `icon-catalog.ts`, loaded by `loadIconCatalog()` when the icon picker opens or
 *   when a name outside the core set has to paint. `loadBoard` and `loadShortcuts` await
 *   `ensureIcons` before they publish names, so a project switch paints its icons on the first
 *   frame. A surface that meets a non-core name first (a Monitor bundle, a workflow step) paints
 *   the fallback until the map lands, once per session.
 *
 * A name is in one of three states: known (core, or in the loaded map), pending (not core and the
 * map is not loaded), or unknown (the map is loaded and has no such name; the MCP column tools take
 * any string). Pending and unknown both resolve to `undefined`, which every caller already treats
 * as "no such icon": the role default, a dot, or Hammer.
 */
import type React from 'react';
import {
  Brush, Bug, CircleCheckBig, ClipboardCheck, Code, FlaskConical, FolderOpen, GitBranch, GitCommitHorizontal, GitFork,
  Hammer, Layers, Map as MapGlyph, Merge, SquareTerminal, Stethoscope, Terminal, Wrench, Zap,
} from 'lucide-react';
import { sharedModuleState } from '../stores/hmr-store-pin';

/** Generic icon component type, not tied to any icon library. */
export type IconComponent = React.ComponentType<{
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: React.CSSProperties;
}>;

export interface IconEntry {
  name: string;
  component: IconComponent;
  label: string;
}

/**
 * Convert PascalCase to kebab-case (e.g. GitBranch to git-branch). This is how every persisted name
 * was made, and it differs from lucide's own file names for about 100 icons (`calendar1`, not
 * `calendar-1`), so it is the only derivation a lookup may use.
 */
export function toKebabCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** Convert PascalCase to a spaced display label (e.g. GitBranch to Git Branch). */
export function toDisplayLabel(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

/**
 * The icons a board, a shortcut or the web demo names out of the box: the default columns
 * (`src/main/db/migrations/default-data.ts`), the web demo's Bugfixes columns (Bug, Stethoscope,
 * Wrench, ClipboardCheck), Hammer (a shortcut with no icon), Zap and the shortcut presets' icons.
 * Zap was the default before #1368, so a shortcut saved earlier may still name it. The full map
 * holds these same component objects, so nothing remounts when it arrives.
 */
export const CORE_ICONS: ReadonlyMap<string, IconComponent> = new Map<string, IconComponent>(
  Object.entries({
    Brush, Bug, CircleCheckBig, ClipboardCheck, Code, FlaskConical, FolderOpen, GitBranch, GitCommitHorizontal, GitFork,
    Hammer, Layers, Map: MapGlyph, Merge, SquareTerminal, Stethoscope, Terminal, Wrench, Zap,
  }).map(([key, component]) => [toKebabCase(key), component as IconComponent]),
);

/**
 * Names lucide has renamed, old to new, in the kebab form `toKebabCase` writes. A column or a shortcut
 * saved one of these, and lucide drops an old name from its `icons` map even while the old React
 * export lives on as an alias, so without this a saved icon falls back to its role default, a dot or
 * Hammer. A stored name is never rewritten: this is read at lookup time, so a name stays as saved and
 * an older build sharing a `kangentic.json` still reads it.
 *
 * Fifteen of these point at a redrawn glyph rather than the same drawing: `bold`, `heading`, `copyright`,
 * `square-m`, and the four parking icons became letter icons, the four fold and unfold icons became
 * the axis arrows, and `accessibility`, `bike` and `person-standing` became the person icons. Lucide's
 * own aliases do the same, and a slightly different glyph beats a dot. The centerline square and
 * triangle pairs keep their drawing under an axis name; the square pair's orientation word flips, as
 * lucide's alias does, and so does the square-split pair's. The two `flip-*2` names are the triangle
 * pair's name before lucide called it centerline, a catalog name as late as lucide 1.17. The link,
 * unlink and navigation pairs keep their drawing under a new name. A key keeps a digit attached
 * (`link2`, not lucide's `link-2` file name), because that is what `toKebabCase` makes of `Link2`.
 */
export const LEGACY_ICON_NAMES: ReadonlyMap<string, string> = new Map<string, string>([
  ['accessibility', 'person-wheelchair-mobility'],
  ['archive-restore', 'archive-arrow-up'],
  ['badge-alert', 'badge-exclamation-point'],
  ['battery-warning', 'battery-exclamation-point'],
  ['bike', 'person-cycling'],
  ['bold', 'letter-b'],
  ['book-alert', 'book-exclamation-point'],
  ['circle-alert', 'circle-exclamation-point'],
  ['circle-arrow-out-down-left', 'circle-arrow-down-left-exit'],
  ['circle-arrow-out-down-right', 'circle-arrow-down-right-exit'],
  ['circle-arrow-out-up-left', 'circle-arrow-up-left-exit'],
  ['circle-arrow-out-up-right', 'circle-arrow-up-right-exit'],
  ['circle-parking', 'circle-letter-p'],
  ['circle-parking-off', 'circle-letter-poff'],
  ['clock-alert', 'clock-exclamation-point'],
  ['cloud-alert', 'cloud-exclamation-point'],
  ['copyright', 'circle-letter-c'],
  ['flip-horizontal2', 'carets-to-axis-dashed-horizontal'],
  ['flip-vertical2', 'carets-to-axis-dashed-vertical'],
  ['fold-horizontal', 'arrows-to-axis-dashed-vertical'],
  ['fold-vertical', 'arrows-to-axis-dashed-horizontal'],
  ['heading', 'letter-h'],
  ['link2', 'link-horizontal'],
  ['link2-off', 'link-horizontal-off'],
  ['mail-warning', 'mail-exclamation-point'],
  ['message-circle-warning', 'message-circle-exclamation-point'],
  ['message-square-warning', 'message-square-exclamation-point'],
  ['navigation2', 'navigation-vertical'],
  ['navigation2-off', 'navigation-vertical-off'],
  ['octagon-alert', 'octagon-exclamation-point'],
  ['person-standing', 'person-arms-spread'],
  ['rectangle-landscape-play', 'rectangle-horizontal-play'],
  ['search-alert', 'search-exclamation-point'],
  ['shield-alert', 'shield-exclamation-point'],
  ['square-arrow-out-down-left', 'square-arrow-down-left-exit'],
  ['square-arrow-out-down-right', 'square-arrow-down-right-exit'],
  ['square-arrow-out-up-left', 'square-arrow-up-left-exit'],
  ['square-arrow-out-up-right', 'square-arrow-up-right-exit'],
  ['square-centerline-dashed-horizontal', 'square-axis-dashed-vertical'],
  ['square-centerline-dashed-vertical', 'square-axis-dashed-horizontal'],
  ['square-m', 'square-letter-m'],
  ['square-parking', 'square-letter-p'],
  ['square-parking-off', 'square-letter-poff'],
  ['square-split-horizontal', 'square-axis-vertical'],
  ['square-split-vertical', 'square-axis-horizontal'],
  ['triangle-alert', 'triangle-exclamation-point'],
  ['triangles-centerline-dashed-horizontal', 'carets-to-axis-dashed-horizontal'],
  ['triangles-centerline-dashed-vertical', 'carets-to-axis-dashed-vertical'],
  ['unfold-horizontal', 'arrows-from-axis-dashed-vertical'],
  ['unfold-vertical', 'arrows-from-axis-dashed-horizontal'],
  ['unlink', 'link-broken'],
  ['unlink2', 'link-horizontal-broken'],
]);

/** The name a persisted icon goes by now. Every lookup and comparison against the catalog uses this. */
export function canonicalIconName(name: string): string {
  return LEGACY_ICON_NAMES.get(name) ?? name;
}

type IconCatalogModule = typeof import('./icon-catalog');

interface IconCatalogState {
  /** The loaded map, or null until something loads it. */
  module: IconCatalogModule | null;
  /** An import in flight. */
  promise: Promise<IconCatalogModule> | null;
  version: number;
  listeners: Set<() => void>;
}

// Shared by every evaluation of this module (HMR Pattern A), so an edit here neither drops the loaded
// map (every non-core icon would paint its fallback again) nor splits the listeners: an icon that
// subscribed through an earlier copy still hears a load this one starts. The cost is that an edit to
// icon-catalog.ts itself, once the map has loaded, shows only after a reload.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const iconCatalog = sharedModuleState<IconCatalogState>(hotData, 'iconCatalog', () => ({
  module: null,
  promise: null,
  version: 0,
  listeners: new Set(),
}));

/** The component for a name, or undefined when the name is pending or unknown. */
export function resolveIcon(name: string | null | undefined): IconComponent | undefined {
  if (!name) return undefined;
  const canonicalName = canonicalIconName(name);
  return CORE_ICONS.get(canonicalName) ?? iconCatalog.module?.CATALOG.get(canonicalName);
}

/** The full map when it has already loaded, so a picker reopened later paints its grid at once. */
export function getLoadedIconCatalog(): IconCatalogModule | null {
  return iconCatalog.module;
}

/** True while a name cannot be answered without the full map. */
export function isIconPending(name: string | null | undefined): boolean {
  return Boolean(name) && iconCatalog.module === null && !CORE_ICONS.has(canonicalIconName(name as string));
}

/**
 * Loads the full map once. A failed load is not cached here, so the next call imports again. In
 * Chromium that import rejects at once: the engine keeps a failed module fetch for the life of the
 * document, so only a reload fetches the chunk again, which is why the picker's failure line says
 * to restart rather than to reopen it.
 */
export function loadIconCatalog(): Promise<IconCatalogModule> {
  if (iconCatalog.module) return Promise.resolve(iconCatalog.module);
  if (!iconCatalog.promise) {
    iconCatalog.promise = import('./icon-catalog').then(
      (loaded) => {
        iconCatalog.module = loaded;
        iconCatalog.promise = null;
        iconCatalog.version += 1;
        for (const listener of iconCatalog.listeners) listener();
        return loaded;
      },
      (error: unknown) => {
        iconCatalog.promise = null;
        throw error;
      },
    );
  }
  return iconCatalog.promise;
}

/** Starts the full map's load ahead of a picker opening (a hover or focus on its button). */
export function warmIconCatalog(): void {
  loadIconCatalog().catch(() => undefined);
}

/**
 * Null when every name already resolves (or is empty), so a caller adds no await on the normal
 * path. Otherwise a promise that settles once the full map has loaded or failed to; it never
 * rejects, because a missing icon falls back and must not fail the load that asked.
 */
export function ensureIcons(names: Iterable<string | null | undefined>): Promise<void> | null {
  for (const name of names) {
    if (isIconPending(name)) {
      // report-ok: the icon chunk did not load. A missing icon falls back, the load that asked
      // goes on, and the icon picker shows the failed load itself.
      return loadIconCatalog().then(() => undefined, () => undefined);
    }
  }
  return null;
}

/** For `useSyncExternalStore`: notified once, when the full map lands. */
export function subscribeIconCatalog(listener: () => void): () => void {
  iconCatalog.listeners.add(listener);
  return () => {
    iconCatalog.listeners.delete(listener);
  };
}

export function getIconCatalogVersion(): number {
  return iconCatalog.version;
}
