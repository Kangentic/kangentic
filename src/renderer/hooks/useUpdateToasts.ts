import { useEffect } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useConfigStore } from '../stores/config-store';
import { useToastStore, type ToastAction } from '../stores/toast-store';
import { useUpdaterStore } from '../stores/updater-store';
import { newUpdateToastDecision } from '../lib/update-notices';
import { focusTopBoardTerminal } from '../utils/focus-top-board-terminal';
import { reportRendererFailure } from '../utils/renderer-failure';

interface UpdateToastModuleState {
  /** The pending version the "A new update" toast last told about, before its config write lands. */
  toldPendingVersion: string | null;
}

// This guard must SURVIVE Fast Refresh rather than reset with it: the team
// dogfoods from `npm start`, and a per-refresh reset would toast again on every
// renderer edit. The persisted config marker is the durable guard; this closes
// the async gap between a toast and its write. The object lives in
// `import.meta.hot.data` from the start, not in a dispose stash: Vite runs a
// dispose only for the module that accepts the update, and this plain module
// is re-evaluated on the way to App.tsx's boundary.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const toastModuleState: UpdateToastModuleState = import.meta.hot?.data?.updateToastModuleState
  ?? { toldPendingVersion: null };

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.updateToastModuleState = toastModuleState;
}

function openUpdatesPage(): void {
  useUpdaterStore.getState().openPage();
}

function closeUpdateToast(): void {
  const { newUpdateToastId, setNewUpdateToastId } = useUpdaterStore.getState();
  if (newUpdateToastId === null) return;
  useToastStore.getState().dismissToast(newUpdateToastId);
  setNewUpdateToastId(null);
}

/**
 * The toast's Restart to update, the same restart the Updates page's button asks
 * for. It opens the page only when agents still work, since the page has the wait
 * and Cancel. A call that failed (already reported) leaves the toast up to try again.
 * So does a restart that asks for a password: a cancelled prompt leaves the app
 * open, and this version is never toasted again.
 */
async function restartFromToast(): Promise<void> {
  const answer = await useUpdaterStore.getState().restartToUpdate();
  if (answer === null) return;
  if (answer === 'restarting' && useUpdaterStore.getState().status.passwordRequired) return;
  closeUpdateToast();
  if (answer === 'waiting') openUpdatesPage();
}

/**
 * The "A new update" toast (task #1264), and what leaving the Updates page
 * records when the launch opened on it (task #1425). Called once from App.tsx.
 *
 * The toast is persistent, once per new version: "A new update to Kangentic is
 * available" with Restart to update, and a click on the card opens the Updates
 * page. A newer version while it is still up changes it in place. Nothing toasts
 * while the page is open, since the page already shows it. The version is recorded in
 * `lastSeenReleaseNotesVersion`, so a relaunch does not toast it again.
 */
export function useUpdateToasts(): void {
  const configLoading = useConfigStore((state) => state.loading);
  const lastSeenReleaseNotesVersion = useConfigStore((state) => state.config.lastSeenReleaseNotesVersion);
  const phase = useUpdaterStore((state) => state.status.phase);
  const pendingVersion = useUpdaterStore((state) => state.status.version);
  const passwordRequired = useUpdaterStore((state) => state.status.passwordRequired);
  const pageOpen = useUpdaterStore((state) => state.pageOpen);
  const landing = useUpdaterStore((state) => state.landing);

  // A new update is ready.
  useEffect(() => {
    // Told already this run, while the config write is still on its way: a
    // dismissed toast stays dismissed.
    const lastTold = toastModuleState.toldPendingVersion ?? lastSeenReleaseNotesVersion;
    const decision = newUpdateToastDecision({ configLoading, phase, pendingVersion, lastSeenReleaseNotesVersion: lastTold, pageOpen, landing });
    if (decision === 'none' || !pendingVersion) return;
    toastModuleState.toldPendingVersion = pendingVersion;

    if (decision === 'toast') {
      const version = pendingVersion;
      const toastStore = useToastStore.getState();
      const message = i18n._(msg`Version ${{ version }} is ready to install.`);
      const { newUpdateToastId, setNewUpdateToastId } = useUpdaterStore.getState();
      const action: ToastAction = {
        label: i18n._(msg`Restart to update`),
        icon: passwordRequired ? 'lock' : 'update',
        ...(passwordRequired ? { tip: i18n._(msg`Asks for your password`) } : {}),
        onClick: () => { void restartFromToast(); },
      };
      const toastStillUp = newUpdateToastId !== null
        && toastStore.toasts.some((toast) => toast.id === newUpdateToastId);
      if (toastStillUp && newUpdateToastId !== null) {
        toastStore.updateToast(newUpdateToastId, { message, action });
      } else {
        setNewUpdateToastId(toastStore.addToast({
          title: i18n._(msg`A new update to Kangentic is available`),
          message,
          variant: 'info',
          persistent: true,
          action,
          onOpen: openUpdatesPage,
          onDismiss: () => useUpdaterStore.getState().setNewUpdateToastId(null),
        }));
      }
    }
    void useConfigStore
      .getState()
      .updateConfig({ lastSeenReleaseNotesVersion: pendingVersion })
      .catch((error: unknown) => { reportRendererFailure('config', 'seen_update_version', error); });
  }, [configLoading, landing, lastSeenReleaseNotesVersion, pageOpen, passwordRequired, pendingVersion, phase]);

  // The page shows the update, so opening it, by the card or any other way,
  // takes the toast down. So does a blocked install, whose button would do
  // nothing; the page says what blocks it.
  const installBlocked = phase === 'blocked';
  useEffect(() => {
    if (pageOpen || installBlocked) closeUpdateToast();
  }, [pageOpen, installBlocked]);

  // The user left the page this launch opened on, by any route. Only now does
  // the version count as seen: a quit with the page still up opens on it again.
  useEffect(() => {
    if (!landing || pageOpen) return;
    const { appVersion, updateConfig } = useConfigStore.getState();
    // An update that finished downloading behind the page was shown on it. Marked
    // before `landing` clears, or the effect above would toast it.
    const toldVersion = (phase === 'ready' || phase === 'waiting') && pendingVersion ? pendingVersion : null;
    if (toldVersion !== null) toastModuleState.toldPendingVersion = toldVersion;
    useUpdaterStore.getState().endLanding();
    void updateConfig({
      ...(appVersion !== null ? { lastWhatsNewShownVersion: appVersion } : {}),
      ...(toldVersion !== null ? { lastSeenReleaseNotesVersion: toldVersion } : {}),
    }).catch((error: unknown) => { reportRendererFailure('config', 'seen_installed_version', error); });
    focusTopBoardTerminal();
  }, [landing, pageOpen, pendingVersion, phase]);
}
