import { create, type StateCreator } from 'zustand';
import { useConfigStore } from './config-store';
import { refreshPinnedStore } from './hmr-store-pin';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

/** The icon on a persistent toast's button, one per kind of action. */
export type ToastActionIcon = 'review' | 'settings' | 'retry' | 'update' | 'lock';

export interface ToastAction {
  label: string;
  icon?: ToastActionIcon;
  /** Hover text for what the label does not say, such as a password the button will ask for. */
  tip?: string;
  onClick: () => void;
}

/**
 * A toast in the stack. Every toast has a title (what happened, in a few
 * words) and a body (`message`: the task, the place or the detail). A timed
 * toast closes on its own once its countdown runs out, and the countdown
 * holds while the pointer is over it. A persistent toast stays until closed,
 * and only a persistent toast carries a button: a timed one could leave while
 * the user reaches for it.
 *
 * The countdown lives here rather than in the component so a Fast Refresh
 * does not restart it (see the instance pin at the bottom).
 */
export interface Toast {
  id: string;
  title: string;
  /** A short tag after the title on a soft tint, such as an artifact's version ("v4"). */
  titleTag?: string;
  message: string;
  variant: ToastVariant;
  persistent: boolean;
  /** A timed toast's whole countdown in ms; 0 for a persistent toast. */
  durationMs: number;
  /** The countdown left when it last stopped running, or when it was raised. */
  remainingMs: number;
  /** When the countdown last started running (epoch ms). Null while held, and for a persistent toast. */
  runningSince: number | null;
  action?: ToastAction;
  /** A click on the card opens what the toast is about (a task, a list, a workflow, a folder). */
  onOpen?: () => void;
  /** When what the toast reports happened (UTC ISO 8601), shown as its age. */
  since?: string;
  /** A persistent toast's: runs when the user closes the card with its X. */
  onDismiss?: () => void;
  /**
   * Main sent this failure's report to Sentry in this run, so the card draws its
   * reported line (`ToastItem`). Set from `ipcFailureToastFields`, never composed
   * by a call site.
   */
  reported?: boolean;
}

interface ToastFields {
  /** What happened, in a few words. */
  title: string;
  /** A short tag drawn after the title on a soft tint, such as an artifact's version. */
  titleTag?: string;
  /** The body: the task, the place or the detail, as one sentence. */
  message: string;
  variant?: ToastVariant;
  since?: string;
  onOpen?: () => void;
  /** The failure was reported to Sentry (`ipcFailureToastFields`); the card draws its reported line. */
  reported?: boolean;
}

/** A toast that closes on its own after `durationMs` (the Notifications setting by default). */
export interface TimedToastInput extends ToastFields {
  persistent?: false;
  durationMs?: number;
  /** A timed toast has no button: it could close while the user reaches for it. Give it `onOpen` instead. */
  action?: never;
}

/** A toast that stays until closed. The only kind that carries a button. */
export interface PersistentToastInput extends ToastFields {
  persistent: true;
  action?: ToastAction;
  /**
   * Runs when the user closes the card with its X, and never when code dismisses
   * it (`dismissToast`), so it can record a user's answer: the first-launch
   * language suggestion reads closing it as "do not ask again".
   */
  onDismiss?: () => void;
}

export type ToastInput = TimedToastInput | PersistentToastInput;

/** What `updateToast` may change in place: the words, the age, the button, the reported line. */
export type ToastPatch = Partial<Pick<Toast, 'title' | 'message' | 'variant' | 'since' | 'action' | 'onOpen' | 'reported'>>;

interface ToastStore {
  toasts: Toast[];
  addToast: (input: ToastInput) => string;
  /** Change a toast in place, keeping its spot in the stack and its countdown. */
  updateToast: (id: string, patch: ToastPatch) => void;
  dismissToast: (id: string) => void;
  /** Stop a timed toast's countdown (the pointer is over it). */
  holdCountdown: (id: string, now: number) => void;
  /** Start a held countdown again from where it stopped. */
  releaseCountdown: (id: string, now: number) => void;
}

/** The countdown a toast has left at `now`. */
export function countdownRemaining(toast: Pick<Toast, 'remainingMs' | 'runningSince'>, now: number): number {
  if (toast.runningSince === null) return toast.remainingMs;
  return Math.max(0, toast.remainingMs - (now - toast.runningSince));
}

/** Build a stored toast from what a caller passed. */
export function resolveToast(input: ToastInput, id: string, defaultDurationMs: number, now: number): Toast {
  const persistent = input.persistent === true;
  const durationMs = persistent ? 0 : (input.durationMs ?? defaultDurationMs);
  return {
    id,
    title: input.title,
    titleTag: input.titleTag,
    message: input.message,
    variant: input.variant ?? 'info',
    persistent,
    durationMs,
    remainingMs: durationMs,
    runningSince: persistent ? null : now,
    action: input.action,
    onOpen: input.onOpen,
    since: input.since,
    onDismiss: input.persistent === true ? input.onDismiss : undefined,
    reported: input.reported === true ? true : undefined,
  };
}

/**
 * Hold the stack to `maxCount`, dropping the oldest timed toasts first. A
 * persistent toast is waiting for the user, and its button can be the only
 * way to what it reports (the leftover-process Review list), so routine
 * toasts never push it out. Only when the persistent toasts alone overflow
 * the limit do the oldest of them go. The newest toast always shows.
 */
export function withinToastLimit(toasts: Toast[], maxCount: number): Toast[] {
  let excess = toasts.length - Math.max(maxCount, 1);
  if (excess <= 0) return toasts;
  const dropped = new Set<string>();
  const olderToasts = toasts.slice(0, -1);
  for (const closesOnItsOwn of [true, false]) {
    for (const toast of olderToasts) {
      if (excess === 0) break;
      if (!toast.persistent === closesOnItsOwn) {
        dropped.add(toast.id);
        excess -= 1;
      }
    }
  }
  return toasts.filter((toast) => !dropped.has(toast.id));
}

function mapToast(toasts: Toast[], id: string, change: (toast: Toast) => Toast): Toast[] {
  let changed = false;
  const next = toasts.map((toast) => {
    if (toast.id !== id) return toast;
    const updated = change(toast);
    if (updated !== toast) changed = true;
    return updated;
  });
  return changed ? next : toasts;
}

const toastStoreInitializer: StateCreator<ToastStore> = (set) => ({
  toasts: [],

  addToast: (input) => {
    const id = crypto.randomUUID();
    const toastConfig = useConfigStore.getState().config.notifications.toasts;
    const toast = resolveToast(input, id, toastConfig.durationSeconds * 1000, Date.now());
    set((state) => ({
      toasts: withinToastLimit([...state.toasts, toast], toastConfig.maxCount),
    }));
    return id;
  },

  updateToast: (id, patch) => {
    set((state) => ({ toasts: mapToast(state.toasts, id, (toast) => ({ ...toast, ...patch })) }));
  },

  dismissToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((toast) => toast.id !== id),
    }));
  },

  holdCountdown: (id, now) => {
    set((state) => ({
      toasts: mapToast(state.toasts, id, (toast) => (toast.persistent || toast.runningSince === null
        ? toast
        : { ...toast, remainingMs: countdownRemaining(toast, now), runningSince: null })),
    }));
  },

  releaseCountdown: (id, now) => {
    set((state) => ({
      toasts: mapToast(state.toasts, id, (toast) => (toast.persistent || toast.runningSince !== null
        ? toast
        : { ...toast, runningSince: now })),
    }));
  },
});

const createToastStore = () => create<ToastStore>(toastStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md). Every
// other pinned store raises toasts through the copy of this module it was built
// with, so a second store would take those toasts where nothing draws them. The
// pin also keeps the toasts on screen, and their countdowns, across an update.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedToastStore: ReturnType<typeof createToastStore> | undefined = import.meta.hot?.data?.toastStore;
if (preservedToastStore) refreshPinnedStore(preservedToastStore, toastStoreInitializer);

export const useToastStore = preservedToastStore ?? createToastStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.toastStore = useToastStore;
  // Self-accept: Vite re-runs this module (the refresh above then hands over any
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
