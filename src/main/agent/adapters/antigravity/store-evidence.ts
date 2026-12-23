import fs from 'node:fs';
import path from 'node:path';
import { cliPathForTarget, placeFromStored } from '../../shared/cli-target';
import { isPlainRecord } from '../../shared/plain-record';
import { antigravityConversationsDir, antigravityLastConversationsPath } from './data-paths';
import { normalizeForCompare } from './trust-manager';
import type { SessionIdStoreEvidence, SessionIdStoreEvidenceOptions } from '../../../../shared/types';

/** A conversation's own file, never the `-shm` and `-wal` beside it. */
const CONVERSATION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/;
/** A file system's clock can sit a little behind the spawn's. */
const SPAWN_SLACK_MS = 1000;

/** The conversations made since `sinceMs`, by id. One whose creation time cannot be read counts as made since. */
async function conversationsMadeSince(directory: string, sinceMs: number): Promise<string[]> {
  const ids = (await fs.promises.readdir(directory)).flatMap((name) => CONVERSATION_FILE.exec(name)?.[1] ?? []);
  const made = await Promise.all(ids.map(async (id) => {
    const stats = await fs.promises.stat(path.join(directory, `${id}.db`));
    // Another agy writing to an older conversation moves its write time only.
    const createdBefore = stats.birthtimeMs > 0 && stats.birthtimeMs < sinceMs;
    return stats.mtimeMs >= sinceMs && !createdBefore ? id : null;
  }));
  return made.filter((id): id is string => id !== null);
}

/** agy's map of each folder to its newest conversation. Empty when there is none to read. */
async function readFolderMap(mapPath: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(mapPath, 'utf8'));
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    // report-ok: with no map a new conversation cannot be tied to a folder, which the caller answers `unknown`.
    return {};
  }
}

/**
 * Whether agy's store holds a conversation for a session whose id was never seen
 * (`sessionId.storeEvidence`, Sentry DESKTOP-56).
 *
 * Measured on 1.6.3 (2026-12-23): agy makes `conversations/<uuid>.db` within 2 s of
 * its first prompt and names the folder's conversation in `last_conversations.json`
 * in the same second. One nobody typed into made neither in 30 s. So no
 * conversation made since the spawn is `absent`, whatever else the store holds.
 *
 * `present` needs that map to tie an unclaimed new conversation to this folder.
 * agy 1.1.13 wrote the map only as it exited, so there a new conversation has no
 * folder yet and reads `unknown`, as does any store that could not be read. A host's
 * store is not on this computer.
 */
export async function antigravityStoreEvidence(options: SessionIdStoreEvidenceOptions): Promise<SessionIdStoreEvidence> {
  const place = placeFromStored(options.cliTarget ?? null);
  if (place?.kind === 'ssh' || !options.spawnedAt) return 'unknown';
  let made: string[];
  try {
    made = await conversationsMadeSince(antigravityConversationsDir(place), options.spawnedAt.getTime() - SPAWN_SLACK_MS);
  } catch (error) {
    // report-ok: a missing folder is the answer; any other failure reads as unknown.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
  const unclaimed = made.filter((id) => !options.claimedSessionIds?.has(id));
  if (unclaimed.length === 0) return 'absent';

  const platform = place ? 'linux' : process.platform;
  const folder = normalizeForCompare(cliPathForTarget(options.cwd, place), platform);
  const folderOf = new Map<unknown, string>();
  for (const [key, id] of Object.entries(await readFolderMap(antigravityLastConversationsPath(place)))) {
    folderOf.set(id, normalizeForCompare(key, platform));
  }
  if (unclaimed.some((id) => folderOf.get(id) === folder)) return 'present';
  return unclaimed.every((id) => folderOf.has(id)) ? 'absent' : 'unknown';
}
