import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliPathForTarget, hostPathForTarget, placeFromStored, type CliPlace } from '../../shared/cli-target';
import type { StoredCliTarget } from '../../../../shared/types';

/**
 * Single source of truth for Grok Build's on-disk layout.
 *
 * Grok 1.x (verified against grok 1.0.0 on Windows):
 *
 *   ~/.grok/sessions/<encodeURIComponent(cwd)>/<session-uuid>/
 *     updates.jsonl       - authoritative append-only ACP session/update log
 *     chat_history.jsonl  - raw model messages (system/user/assistant/
 *                           reasoning/tool_result records)
 *     summary.json        - session metadata (id, cwd, timestamps, model,
 *                           generated_title, reasoning_effort, git info)
 *
 * The 1.x directory key is the URL-encoded working directory exactly as
 * `encodeURIComponent` produces it (observed on disk:
 * `C%3A%5CUsers%5C...`).
 *
 * Grok 2.x unified (Cursor agent-host, measured on grok 2.0.15 against a
 * live SSH host): the conversation is Cursor's JSONL under
 *
 *   ~/.grok/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl
 *
 * and session totals sit in `~/.grok/agent-host/sessions/<id>/usage.json`
 * (rewritten in place, so an SSH offset-tail must not copy it). The slug is
 * Cursor's: every non-alphanumeric becomes `-`, runs of dashes collapse,
 * dashes at either end drop. `GROK_HOME` overrides `~/.grok` on both
 * layouts (documented in the 1.x user guide, 17-sessions.md /
 * 21-terminal-support.md).
 *
 * Because GrokAdapter declares `supportsCallerSessionId = true` (Kangentic
 * generates the UUID and passes `-s <uuid>` at spawn), every path here is a
 * deterministic construction - no filesystem scanning or capture race.
 *
 * A Grok installed in a WSL distro (`place`) keeps all of it in the distro,
 * under the `GROK_HOME` its own shell sets, else the distro's `~/.grok`,
 * keyed by the cwd it was given: the `/mnt` form of ours.
 */

/** Grok's config/data root: `$GROK_HOME` when set, else `~/.grok`. Read per-call so tests can redirect it. */
export function grokHomeDir(place: CliPlace | null = null): string {
  if (place?.kind === 'ssh') return path.join(place.localHome, '.grok');
  if (place) {
    const distroOverride = place.facts.env.GROK_HOME?.trim();
    return distroOverride?.startsWith('/') ? hostPathForTarget(distroOverride, place) : path.join(place.facts.homeUnc, '.grok');
  }
  const override = process.env.GROK_HOME;
  if (override && override.trim().length > 0) return override;
  return path.join(os.homedir(), '.grok');
}

/**
 * The per-cwd sessions directory key. Grok URL-encodes the raw absolute
 * cwd string (backslashes intact on Windows) with `encodeURIComponent`
 * semantics - verified byte-for-byte against a real session directory.
 * For a Grok in a WSL distro, the cwd it saw (`/mnt/c/...`).
 */
export function cwdToSessionsDirName(cwd: string, place: CliPlace | null = null): string {
  return encodeURIComponent(place ? cliPathForTarget(cwd, place) : cwd);
}

/** Absolute path to one session's directory. */
export function grokSessionDir(cwd: string, agentSessionId: string, place: CliPlace | null = null): string {
  return path.join(grokHomeDir(place), 'sessions', cwdToSessionsDirName(cwd, place), agentSessionId);
}

export function grokUpdatesJsonlPath(cwd: string, agentSessionId: string, place: CliPlace | null = null): string {
  return path.join(grokSessionDir(cwd, agentSessionId, place), 'updates.jsonl');
}

export function grokChatHistoryPath(cwd: string, agentSessionId: string, place: CliPlace | null = null): string {
  return path.join(grokSessionDir(cwd, agentSessionId, place), 'chat_history.jsonl');
}

/**
 * Grok 2.x unified project folder name. Same transform Cursor's agent-host
 * uses (`workspace-paths.js`): non-alphanumeric to `-`, collapse runs,
 * drop dashes at either end. Case stays as the working directory was given.
 */
export function grokAgentHostProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Absolute path of a Grok 2.x conversation JSONL.
 *
 * `~/.grok/agent-host/projects/<slug>/agent-transcripts/<sessionId>/<sessionId>.jsonl`
 *
 * On a host over SSH the slug is the folder on the host, and readers look
 * in this computer's mirror of the host's home. The file is append-only,
 * so the SSH helper may offset-tail it.
 */
export function grokAgentHostTranscriptPath(
  cwd: string,
  agentSessionId: string,
  place: CliPlace | null = null,
): string {
  const cliCwd = place ? cliPathForTarget(cwd, place) : cwd;
  return path.join(
    grokHomeDir(place),
    'agent-host',
    'projects',
    grokAgentHostProjectSlug(cliCwd),
    'agent-transcripts',
    agentSessionId,
    `${agentSessionId}.jsonl`,
  );
}

/**
 * Grok 2.x session totals. Rewritten in place on every turn, so an SSH
 * offset-tail must not copy it. Local readers may open it whole.
 */
export function grokAgentHostUsageJsonPath(
  agentSessionId: string,
  place: CliPlace | null = null,
): string {
  return path.join(grokHomeDir(place), 'agent-host', 'sessions', agentSessionId, 'usage.json');
}

function grokFileExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath);
    return true;
  } catch { // report-ok: a missing conversation file is the answer here, not a defect
    return false;
  }
}

/**
 * The conversation file a reader opens: the 2.x agent-host JSONL when it
 * is on disk, else the 1.x `chat_history.jsonl` path (which may itself be
 * missing; a read of an empty path comes back empty).
 */
export function grokTranscriptReadPath(
  cwd: string,
  agentSessionId: string,
  place: CliPlace | null = null,
): string {
  const agentHost = grokAgentHostTranscriptPath(cwd, agentSessionId, place);
  if (grokFileExists(agentHost)) return agentHost;
  return grokChatHistoryPath(cwd, agentSessionId, place);
}

/**
 * The conversation file when it is already on disk. 2.x wins when both
 * generations are present. Null when neither file is there.
 */
export function locateGrokTranscriptFile(
  cwd: string,
  agentSessionId: string,
  place: CliPlace | null = null,
): string | null {
  const agentHost = grokAgentHostTranscriptPath(cwd, agentSessionId, place);
  if (grokFileExists(agentHost)) return agentHost;
  const legacy = grokChatHistoryPath(cwd, agentSessionId, place);
  if (grokFileExists(legacy)) return legacy;
  return null;
}

/**
 * Locate the session's `updates.jsonl` by polling the deterministic path for
 * existence. The budget mirrors Claude's (~60s): the caller-owned-session-id
 * flow attaches the SessionHistoryReader at spawn, before the CLI has booted
 * and written its first update, so the file legitimately does not exist for
 * the first seconds. `locate` MUST confirm existence before returning -
 * SessionHistoryReader treats ENOENT on the initial read as "file
 * disappeared" and detaches.
 */
export async function locateGrokUpdatesFile(options: {
  agentSessionId: string;
  cwd: string;
  /** Where the CLI runs when it is not this machine (a WSL distro). */
  cliTarget?: StoredCliTarget | null;
  maxAttempts?: number;
}): Promise<string | null> {
  const place = placeFromStored(options.cliTarget ?? null);
  // A Grok on an SSH host keeps its sessions there, and this computer's mirror of the host's home
  // is empty, so nothing can appear: answer at once instead of polling for a minute.
  if (place?.kind === 'ssh') return null;
  const expected = grokUpdatesJsonlPath(options.cwd, options.agentSessionId, place);
  const maxAttempts = options.maxAttempts ?? 120; // ~60s at 500ms cadence
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (fs.existsSync(expected)) return expected;
    // Encoding-mismatch safety net: the session UUID is caller-generated
    // and globally unique, so once the CLI has had a few seconds to write
    // ANYTHING, a one-level scan of the sessions root finds our session
    // even if the cwd key was encoded differently than we computed (e.g. a
    // drive-letter casing difference on Windows). Checked every 10th
    // attempt to keep the common path cheap.
    if (attempt >= 10 && attempt % 10 === 0) {
      const scanned = findSessionDirAcrossCwds(options.agentSessionId, place);
      if (scanned) return scanned;
    }
    await sleep(500);
  }
  return findSessionDirAcrossCwds(options.agentSessionId, place);
}

/**
 * Scan `~/.grok/sessions/<any-cwd-key>/<sessionId>/updates.jsonl` for a
 * caller-owned session UUID. One readdir of the sessions root plus one
 * existsSync per cwd key - cheap, and unambiguous because the UUID is ours.
 */
function findSessionDirAcrossCwds(agentSessionId: string, place: CliPlace | null): string | null {
  const sessionsRoot = path.join(grokHomeDir(place), 'sessions');
  let cwdKeys: string[];
  try {
    cwdKeys = fs.readdirSync(sessionsRoot);
  } catch {
    return null;
  }
  for (const cwdKey of cwdKeys) {
    const candidate = path.join(sessionsRoot, cwdKey, agentSessionId, 'updates.jsonl');
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Unreadable entry (a file, a permissions issue) - skip.
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
