import fs from 'node:fs';
import { cliPathForTarget, placeFromStored, type CliPlace } from '../../shared/cli-target';
import type {
  SessionHistoryParseResult,
  SessionIdStoreEvidence,
  SessionIdStoreEvidenceOptions,
  StoredCliTarget,
} from '../../../../shared/types';
import { pathStoreEvidence } from '../../shared/store-evidence';
import { SESSION_ID_CAPTURE_CEILING_MS } from '../../../pty/lifecycle/session-id-manager';
import { parseWireJsonl } from './wire-parser';
import { kimiMainWirePath, kimiSessionIndexPath } from './kimi-home';
import { findKimiSessionDir, kimiSessionsForWorkDir } from './session-index';
import { kimiModelByAlias } from './config-toml';

/**
 * Locator and parser for Kimi Code CLI's session history,
 * `<KIMI_CODE_HOME>/sessions/<workspaceId>/<sessionId>/agents/main/wire.jsonl`
 * (`en/configuration/data-locations.md`, Kimi Code CLI 2.4.1, read
 * 2026-11-03).
 *
 * A session is found by its id through `session_index.jsonl`, which names
 * each session's folder outright, so no folder name is computed. A new
 * session exists only once its first message is sent ("No session yet - one
 * will be created on your first message", the TUI's startup notice), and
 * Kangentic types that message in after the TUI is ready, so the locator and
 * the id capture wait longer than the 1.x CLI needed.
 *
 * Built from the docs and source, not yet checked against a real run.
 */
export class KimiSessionHistoryParser {
  /**
   * The main agent's `wire.jsonl` for a known session id, polled for up to
   * about 10 s while the CLI writes its first record.
   */
  static async locate(options: {
    agentSessionId: string;
    cwd: string;
    cliTarget?: StoredCliTarget | null;
  }): Promise<string | null> {
    const place = placeFromStored(options.cliTarget);
    // The live reader stays off for a session on an SSH host: its wire arrives in the mirror as a copy, and a
    // resume's backfill would read as fresh usage.
    if (place?.kind === 'ssh') return null;
    const maxAttempts = 20;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const found = locateKimiWireFile(options.agentSessionId, place);
      if (found) return found;
      await sleep(500);
    }
    return null;
  }

  /**
   * The id of the session this spawn started, read from the index: the newest
   * session for this working directory (as the CLI saw it) whose folder was
   * made after the spawn, and whose id no other session claimed.
   *
   * The session folder and its index line appear only when the first message
   * is sent, and a Command Terminal has no opening prompt, so that is whenever
   * its user types. The poll therefore runs until `shouldContinue` answers no
   * or the capture ceiling passes, not for a fixed span: it stopped at 90 s, so
   * a first message sent later was never captured (Sentry DESKTOP-6Z on 0.69.0).
   * It reads once a second for the first 90 s and every 5 s after, with one last
   * read just inside the ceiling. An unchanged index is not read again, since
   * `readKimiSessionIndex` re-reads it only when its size or mtime moved, so a
   * poll costs a stat of the index, a pass over its cached lines, and one stat of
   * the newest candidate's folder.
   *
   * A session another session claimed (`claimedSessionIds`) is passed over and
   * the poll goes on, so a scan that runs this long does not take a sibling's
   * session. Two terminals in one folder that both have no id stay ambiguous:
   * the caller drops a match two close spawns could share
   * (`SessionIdManager.folderMatchConflict`), and the output anchors
   * (`Session: <id>` on a resume, `kimi -r <id>` at exit) cover what that leaves
   * with no id. The CLI records `process.cwd()`, which has symlinks resolved, so
   * both spellings of a cwd reached through a link are compared.
   */
  static async captureSessionIdFromFilesystem(options: {
    spawnedAt: Date;
    cwd: string;
    cliTarget?: StoredCliTarget | null;
    /** For tests. Without it the ceiling and `shouldContinue` end the poll. */
    maxAttempts?: number;
    shouldContinue?: () => boolean;
    claimedSessionIds?: () => ReadonlySet<string>;
  }): Promise<string | null> {
    const place = placeFromStored(options.cliTarget);
    if (place?.kind === 'ssh') return null;
    const spawnedAtMs = options.spawnedAt.getTime();
    const floorMs = spawnedAtMs - spawnClockSlackMs(place);
    const cliWorkDirs = cliWorkDirsOf(options.cwd, place);
    const maxAttempts = options.maxAttempts ?? Infinity;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const found = newestSessionSince(cliWorkDirs, floorMs, place, options.claimedSessionIds?.());
      if (found) return found;
      const elapsedMs = Date.now() - spawnedAtMs;
      const pollIntervalMs = elapsedMs < FAST_POLL_SPAN_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
      const untilLastReadMs = SCAN_LAST_READ_MS - elapsedMs;
      if (untilLastReadMs <= 0) return null;
      await sleep(Math.min(pollIntervalMs, untilLastReadMs));
      if (options.shouldContinue && !options.shouldContinue()) return null;
    }
    return null;
  }

  /**
   * Whether the index holds a session this spawn made, for the session-id
   * report only: `absent` says this session has no conversation on disk, which
   * text typed into the TUI and never sent leaves (Kimi makes the session at
   * the first message). A fixed word, never a path.
   *
   * With `spawnedAt`, `present` needs a session of this working directory whose
   * folder was made at or after the spawn (with the capture's slack) and whose
   * id is not in `claimedSessionIds`, an id another session of this run holds.
   * The match has no upper bound, because the first message can come minutes
   * after the spawn. A sibling whose id nobody captured still reads as this
   * session's, which only moves the answer toward `present`, the side that
   * reports. A missing index is `absent`, an index that cannot be opened is
   * `unknown`, and so is a session on an SSH host, whose index is not on this
   * computer. Without `spawnedAt` it is the file check.
   */
  static async storeEvidence(options: SessionIdStoreEvidenceOptions): Promise<SessionIdStoreEvidence> {
    const place = placeFromStored(options.cliTarget ?? null);
    if (place?.kind === 'ssh') return 'unknown';
    // `readKimiSessionIndex` answers an empty list for a missing file and a failed read alike, so
    // the file check and the open tell them apart. A file that stats but cannot be opened would
    // otherwise read as a clean `absent`.
    const indexPath = kimiSessionIndexPath(place);
    const file = await pathStoreEvidence(indexPath, 'file');
    if (file !== 'present' || !options.spawnedAt) return file;
    if (!(await opensForReading(indexPath))) return 'unknown';
    const floorMs = options.spawnedAt.getTime() - spawnClockSlackMs(place);
    const found = newestSessionSince(cliWorkDirsOf(options.cwd, place), floorMs, place, options.claimedSessionIds);
    return found ? 'present' : 'absent';
  }

  static parse(content: string, mode: 'full' | 'append'): SessionHistoryParseResult {
    return KimiSessionHistoryParser.parseWith(content, mode);
  }

  /** One session's parser: it remembers each open call's tool across chunks. */
  static createParse(): (content: string, mode: 'full' | 'append') => SessionHistoryParseResult {
    const openToolNames = new Map<string, string>();
    return (content, mode) => KimiSessionHistoryParser.parseWith(content, mode, openToolNames);
  }

  private static parseWith(
    content: string,
    mode: 'full' | 'append',
    openToolNames?: Map<string, string>,
  ): SessionHistoryParseResult {
    return parseWireJsonl(content, mode, {
      contextWindowForAlias: (alias) => kimiModelByAlias(alias)?.maxContextSize ?? null,
      displayNameForAlias: (alias) => kimiModelByAlias(alias)?.displayName ?? null,
      openToolNames,
    });
  }
}

/** The main agent's wire file for a session id, when it exists. */
export function locateKimiWireFile(agentSessionId: string, place: CliPlace | null = null): string | null {
  const sessionDir = findKimiSessionDir(agentSessionId, place);
  if (!sessionDir) return null;
  const wirePath = kimiMainWirePath(sessionDir);
  try {
    return fs.existsSync(wirePath) ? wirePath : null;
  } catch {
    return null;
  }
}

/** Slack below the spawn time for a session folder's creation, for clock skew. */
const SPAWN_CLOCK_SLACK_MS = 5_000;
/**
 * The same for a WSL distro, whose folders carry the distro's clock, which can
 * drift from this computer's after a sleep (OpenCode's load marker uses 30 s too).
 */
const DISTRO_SPAWN_CLOCK_SLACK_MS = 30_000;
/**
 * When the scan makes its last read, measured from the spawn: one second inside
 * `SESSION_ID_CAPTURE_CEILING_MS`, past which the manager reports the session as
 * never captured. The manager's `shouldContinue` stays true for as long as the
 * row exists with no id and its PTY runs, so without this a terminal left open
 * all day would poll all day. Past it the exit hint can still carry the id. The
 * last read lands before the manager's ceiling timer, so a first message sent
 * up to a second before the ceiling is still captured, and the report built at
 * the ceiling reads `fs_scan=empty`, not `pending`.
 */
const SCAN_LAST_READ_MS = SESSION_ID_CAPTURE_CEILING_MS - 1_000;
/** The span after the spawn polled once a second, which a prompt typed at once lands in. */
const FAST_POLL_SPAN_MS = 90_000;
const FAST_POLL_INTERVAL_MS = 1_000;
const SLOW_POLL_INTERVAL_MS = 5_000;

function spawnClockSlackMs(place: CliPlace | null): number {
  return place?.kind === 'wsl' ? DISTRO_SPAWN_CLOCK_SLACK_MS : SPAWN_CLOCK_SLACK_MS;
}

/** Whether the file opens for reading. */
async function opensForReading(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.promises.open(filePath, 'r');
    await handle.close();
    return true;
  } catch {
    // report-ok: an index that cannot be opened is the answer here (`unknown`), not a defect.
    return false;
  }
}

/** The working directory as the CLI spells it: the target's path, or both host spellings. */
function cliWorkDirsOf(cwd: string, place: CliPlace | null): string[] {
  return place ? [cliPathForTarget(cwd, place)] : hostWorkDirSpellings(cwd);
}

/** A cwd as the host spells it, and with its symlinks resolved when that differs. */
function hostWorkDirSpellings(cwd: string): string[] {
  try {
    return [cwd, fs.realpathSync.native(cwd)];
  } catch {
    return [cwd];
  }
}

/**
 * The newest session of the working directory whose folder was made at or
 * after `floorMs`, passing over the ids in `skip` (claimed by other sessions).
 */
function newestSessionSince(
  cliWorkDirs: readonly string[],
  floorMs: number,
  place: CliPlace | null,
  skip?: ReadonlySet<string>,
): string | null {
  const candidates = kimiSessionsForWorkDir(cliWorkDirs, place);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    if (skip?.has(candidate.sessionId)) continue;
    let createdAtMs: number;
    try {
      const stat = fs.statSync(candidate.sessionDir);
      createdAtMs = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    } catch {
      // The folder is not there yet, or was removed: not this spawn's.
      continue;
    }
    if (createdAtMs >= floorMs) return candidate.sessionId;
    // Candidates run oldest first, so every one before this is older still. A
    // folder with many sessions costs one stat per poll, not one per session.
    return null;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
