import { useEffect } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useConfigStore } from '../stores/config-store';
import { useToastStore } from '../stores/toast-store';
import { useUpdaterStore } from '../stores/updater-store';
import { newUpdateToastDecision, shouldShowUpdatedToast } from '../lib/should-show-updated-toast';
import { reportRendererFailure } from '../utils/renderer-failure';

// This guard must SURVIVE Fast Refresh rather than reset with it: the team
// dogfoods from `npm start`, and a per-refresh reset would toast "Updated to"
// again on every renderer edit. The persisted config marker is the durable
// guard; this only closes the async gap between the toast and that write.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
let updatedToastEvaluated: boolean = import.meta.hot?.data?.updatedToastEvaluated ?? false;

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.dispose((data: Record<string, unknown>) => {
    data.updatedToastEvaluated = updatedToastEvaluated;
  });
}

function openUpdatesPage(): void {
  useUpdaterStore.getState().openPage();
}

/**
 * The two update toasts (task #1264), called once from App.tsx:
 *
 * - **A new update (decision 2A).** Persistent, once per new version: "A new
 *   update to Kangentic is available" with See update, which opens the Updates
 *   page. A newer version while it is still up changes it in place. Nothing
 *   toasts while the page is open, since the page already shows it. The version
 *   is recorded in `lastSeenReleaseNotesVersion`, so a relaunch does not toast it again.
 * - **After the restart (decision 5A).** Timed, once per installed version:
 *   "Updated to vX", whose card opens the Updates page.
 */
export function useUpdateToasts(): void {
  const appVersion = useConfigStore((state) => state.appVersion);
  const configLoading = useConfigStore((state) => state.loading);
  const lastWhatsNewShownVersion = useConfigStore((state) => state.config.lastWhatsNewShownVersion);
  const lastSeenReleaseNotesVersion = useConfigStore((state) => state.config.lastSeenReleaseNotesVersion);
  const phase = useUpdaterStore((state) => state.status.phase);
  const pendingVersion = useUpdaterStore((state) => state.status.version);
  const pageOpen = useUpdaterStore((state) => state.pageOpen);

  // A new update is ready.
  useEffect(() => {
    const decision = newUpdateToastDecision({ configLoading, phase, pendingVersion, lastSeenReleaseNotesVersion, pageOpen });
    if (decision === 'none' || !pendingVersion) return;

    if (decision === 'toast') {
      const version = pendingVersion;
      const toastStore = useToastStore.getState();
      const message = i18n._(msg`Version ${{ version }} is ready to install.`);
      const { newUpdateToastId, setNewUpdateToastId } = useUpdaterStore.getState();
      const toastStillUp = newUpdateToastId !== null
        && toastStore.toasts.some((toast) => toast.id === newUpdateToastId);
      if (toastStillUp && newUpdateToastId !== null) {
        toastStore.updateToast(newUpdateToastId, { message });
      } else {
        setNewUpdateToastId(toastStore.addToast({
          title: i18n._(msg`A new update to Kangentic is available`),
          message,
          variant: 'info',
          persistent: true,
          action: { label: i18n._(msg`See update`), icon: 'update', onClick: openUpdatesPage },
          onDismiss: () => useUpdaterStore.getState().setNewUpdateToastId(null),
        }));
      }
    }
    void useConfigStore
      .getState()
      .updateConfig({ lastSeenReleaseNotesVersion: pendingVersion })
      .catch((error: unknown) => { reportRendererFailure('config', 'seen_update_version', error); });
  }, [configLoading, lastSeenReleaseNotesVersion, pageOpen, pendingVersion, phase]);

  // The page shows the update, so opening it, by See update or any other way,
  // takes the toast down.
  useEffect(() => {
    if (!pageOpen) return;
    const { newUpdateToastId, setNewUpdateToastId } = useUpdaterStore.getState();
    if (newUpdateToastId === null) return;
    useToastStore.getState().dismissToast(newUpdateToastId);
    setNewUpdateToastId(null);
  }, [pageOpen]);

  // After the restart that installed an update.
  useEffect(() => {
    if (updatedToastEvaluated) return;
    const decision = shouldShowUpdatedToast({ appVersion, configLoading, lastWhatsNewShownVersion });
    if (decision === 'wait') return;
    updatedToastEvaluated = true;
    if (decision !== 'open' || appVersion === null) return;

    const version = appVersion;
    const previousVersion = lastWhatsNewShownVersion;
    useToastStore.getState().addToast({
      title: i18n._(msg`Updated to v${{ version }}`),
      message: previousVersion
        ? i18n._(msg`See what changed since v${{ previousVersion }}.`)
        : i18n._(msg`See what changed in this release.`),
      variant: 'success',
      onOpen: openUpdatesPage,
    });
    // Recorded when the toast shows, so a quit before it closes still counts.
    void useConfigStore
      .getState()
      .updateConfig({ lastWhatsNewShownVersion: version })
      .catch((error: unknown) => { reportRendererFailure('config', 'updated_toast_version', error); });
  }, [appVersion, configLoading, lastWhatsNewShownVersion]);
}
