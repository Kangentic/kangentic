import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import { reportRendererFailure } from '../utils/renderer-failure';

/**
 * Which pull request links live on a host Kangentic holds no sign-in for, so a PR
 * pill's tip can say "Connect Bitbucket in Backlog > Import Tasks". Main answers
 * from the saved sign-ins (`git.prSignInsMissing`); this keeps the answer per link.
 *
 * A pill asks for its link once (`request`), and the asks of one render are sent
 * together. It asks again as its tip starts to open (`recheck`), since the host
 * can refuse a saved sign-in at any time. `loadSignIns` asks again for every link
 * seen, after a Connect dialog saves a sign-in and on an HMR re-sync.
 *
 * HMR: instance-pinned (Pattern E) + re-synced via loadSignIns() in App.tsx's
 * vite:afterUpdate (Pattern B). tests/unit/hmr-resync.test.ts enforces both.
 */
export interface PrSignInStore {
  /** Each link asked about: the host's name when it has no sign-in, else null. */
  missingByUrl: Record<string, string | null>;
  /** Links asked for in this tick and not sent yet. */
  pendingUrls: string[];
  /** Ask for one link, unless it was asked before. */
  request: (prUrl: string) => void;
  /**
   * Ask again for one link a pill's tip is about to show. A sign-in the host
   * refused while the pill was up changes no task, so nothing else re-asks.
   */
  recheck: (prUrl: string) => void;
  /** Ask again for every link asked before. */
  loadSignIns: () => Promise<void>;
}

async function askMain(prUrls: string[]): Promise<Record<string, string | null> | null> {
  if (prUrls.length === 0) return {};
  try {
    const missing = await window.electronAPI.git.prSignInsMissing(prUrls);
    return Object.fromEntries(prUrls.map((prUrl) => [prUrl, missing[prUrl] ?? null]));
  } catch (error) {
    reportRendererFailure('pr-sign-in', 'load', error);
    return null;
  }
}

const prSignInStoreInitializer: StateCreator<PrSignInStore> = (set, get) => ({
  missingByUrl: {},
  pendingUrls: [],

  request: (prUrl) => {
    const { missingByUrl, pendingUrls } = get();
    if (prUrl === '' || prUrl in missingByUrl || pendingUrls.includes(prUrl)) return;
    set({ pendingUrls: [...pendingUrls, prUrl] });
    // The first ask of a tick sends the batch once the rest have joined it.
    if (pendingUrls.length > 0) return;
    queueMicrotask(() => {
      const batch = get().pendingUrls;
      set({ pendingUrls: [] });
      void askMain(batch).then((answers) => {
        // A failed read leaves the links unasked, so a later render asks again.
        if (answers !== null) set({ missingByUrl: { ...get().missingByUrl, ...answers } });
      });
    });
  },

  recheck: (prUrl) => {
    if (prUrl === '' || !(prUrl in get().missingByUrl)) return;
    void askMain([prUrl]).then((answers) => {
      if (answers !== null) set({ missingByUrl: { ...get().missingByUrl, ...answers } });
    });
  },

  loadSignIns: async () => {
    const answers = await askMain(Object.keys(get().missingByUrl));
    if (answers !== null) set({ missingByUrl: { ...get().missingByUrl, ...answers } });
  },
});

function createPrSignInStore() {
  return create<PrSignInStore>()(prSignInStoreInitializer);
}

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this module's
// only runtime export is the non-component hook, so it is not a Fast Refresh boundary;
// without pinning, a re-eval could hand a second store to part of the tree.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedPrSignInStore: ReturnType<typeof createPrSignInStore> | undefined = import.meta.hot?.data?.prSignInStore;
if (preservedPrSignInStore) refreshPinnedStore(preservedPrSignInStore, prSignInStoreInitializer);

export const usePrSignInStore = preservedPrSignInStore ?? createPrSignInStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.prSignInStore = usePrSignInStore;
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
