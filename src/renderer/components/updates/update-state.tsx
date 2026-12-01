import { CloudBackup, CloudCheck, CloudDownload, CloudExclamationPoint } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import type { UpdatePhase, UpdateStatus } from '../../../shared/types';

/** An update the user has something to do about: ready, waiting on agents, or blocked. */
export function updateNeedsAttention(phase: UpdatePhase): boolean {
  return phase === 'ready' || phase === 'waiting' || phase === 'blocked';
}

/**
 * The cloud that is the updater's state, on the rail's Update item and the
 * Updates page header (task #1264): a check when up to date, a turning cloud
 * while it checks (it breathes, opacity only), a download while it downloads,
 * and an exclamation once there is something to do. Lucide glyphs are
 * `currentColor`; the call site sets the tone and wraps the swap in an `IconSlot`.
 */
export function UpdateStateIcon({ phase, size }: { phase: UpdatePhase; size: number }) {
  if (phase === 'checking') return <CloudBackup size={size} className="animate-pulse" aria-hidden />;
  if (phase === 'downloading') return <CloudDownload size={size} aria-hidden />;
  if (updateNeedsAttention(phase)) return <CloudExclamationPoint size={size} aria-hidden />;
  return <CloudCheck size={size} aria-hidden />;
}

/** The Update item's hover text: the state in words, never the item's own name. */
export function useUpdateStateTip(status: UpdateStatus): string {
  const { t } = useLingui();
  const version = status.version ?? '';
  switch (status.phase) {
    case 'checking':
      return t`Checking for updates`;
    case 'downloading':
      return t`Downloading version ${version}`;
    case 'ready':
      return t`Version ${version} is ready to install`;
    case 'waiting':
      return t`Restarts into version ${version} once agents finish`;
    case 'blocked':
      return t`This install cannot update itself`;
    case 'up-to-date':
      return t`Kangentic is up to date`;
    default:
      return status.supported ? t`Release notes and updates` : t`This build does not update itself`;
  }
}
