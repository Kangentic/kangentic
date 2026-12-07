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
 * can refuse a saved sign-in at any time, and that is also where a link whose
 * first ask failed is asked again. `loadSignIns` asks again for every link seen,
 * after a Connect dialog saves a sign-in and on an HMR re-sync. Only the newest
 * ask for a link may answer it, so a slow answer never overwrites a newer one.
 *
 * HMR: instance-pinned (Pattern E) + re-synced via loadSignIns() in App.tsx's
 * vite:afterUpdate (Pattern B). tests/unit/hmr-resync.test.ts enforces both.
 */
export interface PrSignInStore {
  /** Each link asked about: the host's name when it has no sign-in, else null. */
  missingByUrl: Record<string, string | null>;
  /** Links asked for in this tick and not sent yet. */
  pendingUrls: string[];
  /** Each link with an ask in flight, to the number of the newest ask for it. */
  askInFlight: Record<string, number>;
  /** The number the last ask took. */
  askCount: number;
  /** Ask for one link, unless it was asked before or is being asked. */
  request: (prUrl: string) => void;
  /**
   * Ask again for one link a pill's tip is about to show, unless an ask for it
   * is in flight. A sign-in the host refused while the pill was up changes no
   * task, so nothing else re-asks.
   */
  recheck: (prUrl: string) => void;
  /** Ask again for every link asked before. */
  loadSignIns: () => Promise<void>;
}

/** The most links one ask sends: main reads no more than this from one call. */
export const PR_SIGN_IN_ASK_LIMIT = 500;

async function askMain(prUrls: string[]): Promise<Record<string, string | null> | null> {
  try {
    const missing = await window.electronAPI.git.prSignInsMissing(prUrls);
    return Object.fromEntries(prUrls.map((prUrl) => [prUrl, missing[prUrl] ?? null]));
  } catch (error) {
    reportRendererFailure('pr-sign-in', 'load', error);
    return null;
  }
}

const prSignInStoreInitializer: StateCreator<PrSignInStore> = (set, get) => {
  /**
   * Ask main about `prUrls`, in batches main reads whole, and keep each answer
   * only while this is still the newest ask for its link. A failed batch leaves
   * its links as they were, with no ask in flight, so a later recheck asks again.
   */
  const ask = async (prUrls: string[]): Promise<void> => {
    if (prUrls.length === 0) return;
    const askNumber = get().askCount + 1;
    const askInFlight = { ...get().askInFlight };
    for (const prUrl of prUrls) askInFlight[prUrl] = askNumber;
    set({ askCount: askNumber, askInFlight });

    const batches: string[][] = [];
    for (let start = 0; start < prUrls.length; start += PR_SIGN_IN_ASK_LIMIT) {
      batches.push(prUrls.slice(start, start + PR_SIGN_IN_ASK_LIMIT));
    }
    await Promise.all(batches.map(async (batch) => {
      const answers = await askMain(batch);
      const current = get();
      const ours = batch.filter((prUrl) => current.askInFlight[prUrl] === askNumber);
      if (ours.length === 0) return;
      const nextInFlight = { ...current.askInFlight };
      for (const prUrl of ours) delete nextInFlight[prUrl];
      if (answers === null) {
        set({ askInFlight: nextInFlight });
        return;
      }
      const changed = ours.filter((prUrl) => !(prUrl in current.missingByUrl) || current.missingByUrl[prUrl] !== answers[prUrl]);
      if (changed.length === 0) {
        set({ askInFlight: nextInFlight });
        return;
      }
      const missingByUrl = { ...current.missingByUrl };
      for (const prUrl of changed) missingByUrl[prUrl] = answers[prUrl];
      set({ askInFlight: nextInFlight, missingByUrl });
    }));
  };

  return {
    missingByUrl: {},
    pendingUrls: [],
    askInFlight: {},
    askCount: 0,

    request: (prUrl) => {
      const { missingByUrl, pendingUrls, askInFlight } = get();
      if (prUrl === '' || prUrl in missingByUrl || prUrl in askInFlight || pendingUrls.includes(prUrl)) return;
      set({ pendingUrls: [...pendingUrls, prUrl] });
      // The first ask of a tick sends the batch once the rest have joined it.
      if (pendingUrls.length > 0) return;
      queueMicrotask(() => {
        const batch = get().pendingUrls;
        set({ pendingUrls: [] });
        void ask(batch);
      });
    },

    recheck: (prUrl) => {
      if (prUrl === '' || prUrl in get().askInFlight) return;
      void ask([prUrl]);
    },

    loadSignIns: () => ask(Object.keys(get().missingByUrl)),
  };
};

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
