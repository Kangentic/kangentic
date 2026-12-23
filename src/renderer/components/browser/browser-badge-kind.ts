import type { BrowserCrashKind } from '../../../shared/browser/browser-crash';
import type { IconBadgeKind } from '../IconBadge';

/**
 * The badge on the Browser button of a task window and of a Command Terminal,
 * while a page is on. A stopped page outranks the drive: it answers no call.
 */
export function browserBadgeKind(crash: BrowserCrashKind | undefined, driving: boolean): IconBadgeKind {
  if (crash) return 'problems';
  return driving ? 'running' : 'idle';
}
