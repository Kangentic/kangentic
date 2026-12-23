/**
 * Whether a Browser pane's `<webview>` guest exists for an owner without having
 * registered yet.
 *
 * A pane registers its guest on the page's `dom-ready`, so `open_pane` can wait
 * out its bound for two different reasons: the page is still loading, or no pane
 * ever mounted and no page was requested at all. The timeout said "the page may
 * be slow to load" for both. When the pane never mounted (a Command Terminal's
 * hold released the moment it was set), that sent the agent looking for a fault
 * in the page. This tells the two apart.
 *
 * A guest's owner is read off its jar, as the passkey guard reads it: the
 * session `fromPartition` returns is the same object as the guest's. A project's
 * Command Terminals share one jar, so a guest the registry already holds is
 * another terminal's page that loaded, and is left out.
 *
 * The answer is likely, not certain. The jar can also hold another terminal's
 * page that is still loading, or a live link page, which never registers. And a
 * page that closed itself while loading leaves no guest behind. So the timeout
 * calls its cause probable.
 */

import { session, webContents } from 'electron';
import { browserPartitionForOwner } from '../../shared/browser/browser-partition';
import { browserPaneRegistry } from './browser-pane-registry';

export function hasUnregisteredGuest(projectId: string, ownerKey: string): boolean {
  const ownerSession = session.fromPartition(browserPartitionForOwner(projectId, ownerKey));
  return webContents.getAllWebContents().some((contents) =>
    !contents.isDestroyed()
    && contents.getType() === 'webview'
    && contents.session === ownerSession
    && browserPaneRegistry.getByWebContentsId(contents.id) === undefined);
}
