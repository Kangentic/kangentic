import { useState } from 'react';
import { CircleExclamationPoint, LoaderCircle, RefreshCw } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { hostHeldByAnotherInstallation } from '../../../shared/remote/host-held';
import { describeHostLinkDetail } from '../../i18n/host-status-copy';
import type { Project } from '../../../shared/types';
import { useSshStore } from '../../stores/ssh-store';
import { Tooltip } from '../Tooltip';

/**
 * A strip above the board, only while the open project's host is not connected (#913). The board is a
 * local database, so it keeps working; what stops is anything that needs the host. The strip says that
 * the agents on the host keep running, and offers Reconnect while the host is unreachable. When the
 * helper refused because another installation holds the host, the strip shows that sentence instead.
 * It is neutral while the link comes back by itself, and red once the wait is over. Amber stays
 * reserved for "an agent needs you". A connected host, or a project on this computer, draws nothing.
 */
export function HostDegradedStrip({ project }: { project: Project }) {
  const { t } = useLingui();
  const hostId = project.remote?.hostId ?? null;
  const status = useSshStore((state) => (hostId ? state.hosts.find((candidate) => candidate.host.id === hostId) : undefined));
  const reconnectHost = useSshStore((state) => state.reconnectHost);
  const [reconnecting, setReconnecting] = useState(false);

  if (!status || status.state === 'connected') return null;

  const hostName = status.host.name;
  const unreachable = status.state === 'unreachable';
  const waiting = status.state === 'connecting' || status.state === 'reconnecting';
  // The helper's sentence, in the session's language. Other reasons stay on the settings row.
  const heldDetail = unreachable && hostHeldByAnotherInstallation(status.detail)
    ? describeHostLinkDetail(status.detail)
    : null;

  async function handleReconnect(): Promise<void> {
    setReconnecting(true);
    try {
      await reconnectHost(status?.host.id ?? '');
    } catch {
      // report-ok: main's IPC wrap reports a handler's rejection. The host's row in Settings
      // shows the reason, and the strip stays until the state changes.
    } finally {
      setReconnecting(false);
    }
  }

  return (
    <div
      role="status"
      data-testid="host-degraded-strip"
      data-host-state={status.state}
      className={`flex items-center gap-2 border-b px-4 py-1.5 text-xs ${
        unreachable ? 'border-danger/40 bg-danger/10 text-danger' : 'border-edge bg-surface-hover/40 text-fg-muted'
      }`}
    >
      {waiting ? <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" /> : <CircleExclamationPoint size={13} className="shrink-0" aria-hidden="true" />}
      {/* The held sentence carries the other computer's name, which can run past the strip, so its tip holds it whole. */}
      <Tooltip label={heldDetail ?? ''}>
        <span className="min-w-0 flex-1 truncate" data-testid="host-degraded-text">
          {heldDetail
            ? heldDetail
            : unreachable
              ? <Trans>{hostName} is unreachable. Its agents keep running.</Trans>
              : <Trans>Reconnecting to {hostName}. Its agents keep running.</Trans>}
        </span>
      </Tooltip>
      {unreachable ? (
        <button
          type="button"
          disabled={reconnecting}
          onClick={() => void handleReconnect()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded border border-current/40 px-2 py-0.5 hover:bg-surface-hover/60 disabled:opacity-50"
          data-testid="host-degraded-reconnect"
          aria-label={t`Reconnect to ${hostName}`}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <Trans>Reconnect</Trans>
        </button>
      ) : null}
    </div>
  );
}
