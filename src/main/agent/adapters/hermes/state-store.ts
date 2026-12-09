import type DatabaseType from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, ResumeTargetConfirmation, TurnEndConfirmation } from '../../../../shared/types';
import { isSqliteError } from '../../../db/sqlite-error';
import { timeSyncWork } from '../../../diagnostics/event-loop-lag';
import { reportAgentStateFailure } from '../../shared/agent-state-report';
import { loadBetterSqlite3 } from '../../shared/sqlite-loader';
import { HERMES_PROFILE } from './session-id';

/** Hermes uses a private state database per profile. Never give its path to a handoff. */
export function hermesStateDatabasePath(recordedProfile?: string): string {
  const userHome = os.homedir();
  const override = process.env.HERMES_HOME?.trim();
  const suffix = process.env.HERMES_DATA_DIR_SUFFIX ?? '';
  let home = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA?.trim() || path.join(userHome, 'AppData', 'Local'), `hermes${suffix}`)
    : path.join(userHome, `.hermes${suffix}`);
  if (override) {
    const expanded = override.replace(/\$\{([\w-]+)\}|\$([\w-]+)|%([\w-]+)%/g, (original, braced, bare, windows) => (
      windows && process.platform !== 'win32' ? original : process.env[braced ?? bare ?? windows] ?? original
    ));
    home = /^~(?:[\\/]|$)/.test(expanded) ? path.join(userHome, expanded.slice(1)) : expanded;
    if (!path.isAbsolute(home)) return '';
    if (path.basename(path.dirname(home)) === 'profiles') {
      if (!recordedProfile) return path.join(home, 'state.db');
      home = path.dirname(path.dirname(home));
    }
  }
  if (recordedProfile) {
    if (!HERMES_PROFILE.test(recordedProfile)) return '';
    return recordedProfile === 'default' ? path.join(home, 'state.db') : path.join(home, 'profiles', recordedProfile, 'state.db');
  }
  try {
    const profile = fs.readFileSync(path.join(home, 'active_profile'), 'utf8').trim();
    if (profile && profile !== 'default') {
      // The CLI refuses a stale or invalid profile instead of reading the default database.
      return HERMES_PROFILE.test(profile) ? path.join(home, 'profiles', profile, 'state.db') : '';
    }
  } catch {
    // report-ok: a missing or unreadable sticky-profile file is Hermes's default-home case.
  }
  return path.join(home, 'state.db');
}

/** One short read snapshot so a WAL commit cannot change the lineage halfway through a read. */
export function withHermesDatabase<Result>(
  dbPath: string,
  fallback: Result,
  read: (database: DatabaseType.Database) => Result,
  options?: { reportMissing?: boolean; missingFallback?: Result },
): Result {
  return timeSyncWork('transcript:parse-hermes', () => {
    try {
      if (!fs.statSync(dbPath, { throwIfNoEntry: false })) {
        if (options?.reportMissing) reportAgentStateFailure('hermes', 'agent_state_missing');
        return options?.missingFallback ?? fallback;
      }
      const Database = loadBetterSqlite3();
      if (!Database) {
        reportAgentStateFailure('hermes', 'agent_state_read');
        return fallback;
      }
      const database = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
      try {
        return database.transaction(() => read(database)).deferred();
      } finally {
        database.close();
      }
    } catch (error) {
      const layoutChanged = isSqliteError(error) && (error.code === 'SQLITE_SCHEMA'
        || (error.code === 'SQLITE_ERROR' && /^(?:no such (?:table|column):|malformed JSON$)/.test(error.message)));
      reportAgentStateFailure('hermes', layoutChanged ? 'agent_state_layout' : 'agent_state_read', error);
      return fallback;
    }
  });
}

interface HermesSessionRow {
  id: string;
  chat_id: string | null;
  cwd: string | null;
  end_reason: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

/** Follow only compression edges. A fork, reset, or delegate may also have a parent ID. */
export function readHermesLineage(database: DatabaseType.Database, sessionId: string): HermesSessionRow[] {
  const session = database.prepare<[string], HermesSessionRow>(
    'SELECT id, chat_id, cwd, end_reason, model, input_tokens, output_tokens FROM sessions WHERE id = ?',
  );
  const continuation = database.prepare<[string], HermesSessionRow>(`
    SELECT id, chat_id, cwd, end_reason, model, input_tokens, output_tokens FROM sessions
    WHERE parent_session_id = ?
      AND COALESCE(source, '') <> 'tool'
      AND (COALESCE(created_source, '') <> 'subagent' OR json_extract(model_config, '$._chat_adopted') IS NOT NULL)
      AND json_extract(model_config, '$._branched_from') IS NULL
      AND json_extract(model_config, '$._reset_from') IS NULL
      AND json_extract(model_config, '$._delegate_from') IS NULL
    ORDER BY CASE WHEN end_reason = 'compression' THEN 0 WHEN ended_at IS NULL THEN 1 ELSE 2 END,
      COALESCE(last_activity_at, ended_at, started_at) DESC, started_at DESC, id DESC
    LIMIT 1
  `);
  const lineage: HermesSessionRow[] = [];
  const seen = new Set<string>();
  let row = session.get(sessionId);
  while (row && !seen.has(row.id) && lineage.length < 1000) {
    lineage.push(row);
    seen.add(row.id);
    if (row.end_reason !== 'compression') return lineage;
    row = continuation.get(row.id);
  }
  // A missing, cyclic, or unexpectedly long chain cannot prove which turn is current.
  return [];
}

function sameWorkingDirectory(cwd: string, savedCwd: string): boolean {
  if (!path.isAbsolute(savedCwd)) return false;
  try {
    return path.relative(fs.realpathSync.native(cwd), fs.realpathSync.native(savedCwd)) === '';
  } catch {
    // report-ok: a worktree that cannot be resolved does not verify a resume.
    return false;
  }
}

export function readHermesResumeTarget(
  dbPath: string, sessionId: string, cwd: string, mode: PermissionMode,
): ResumeTargetConfirmation {
  return withHermesDatabase<ResumeTargetConfirmation>(dbPath, 'unreadable', (database) => {
    const tip = readHermesLineage(database, sessionId).at(-1);
    if (!tip?.cwd || !sameWorkingDirectory(cwd, tip.cwd)) return 'unverified';
    const owner = tip.chat_id || tip.id;
    // v0.23.6 keeps the launch policy under the logical ID and a later /yolo toggle on its route.
    const policy = database.prepare<[string, string, string, string], {
      launch: string | null; toggle: string | null; legacy: string | null;
    }>(`
      SELECT json_type(json_extract(receipt.value, '$.policy.request_json'), '$.yolo') AS launch,
        json_type(route.entry_json, '$.yolo_toggle') AS toggle,
        json_type(route.entry_json, '$.yolo') AS legacy
      FROM state_meta AS receipt
      JOIN gateway_routing AS route ON route.scope = '' AND route.session_key = json_extract(receipt.value, '$.route')
      WHERE receipt.key = ? AND json_extract(receipt.value, '$.session_id') = ?
        AND json_extract(receipt.value, '$.entry.session_id') = ?
        AND json_extract(route.entry_json, '$.session_id') = ?
        AND json_type(json_extract(receipt.value, '$.policy.request_json')) = 'object'
    `).get('gateway.local_policy.v1:' + owner, owner, tip.id, tip.id);
    if (!policy || ![null, 'true', 'false'].includes(policy.launch)
      || ![null, 'null', 'true', 'false'].includes(policy.toggle)
      || ![null, 'true', 'false'].includes(policy.legacy)) {
      reportAgentStateFailure('hermes', 'agent_state_layout');
      return 'unreadable';
    }
    const bypass = policy.toggle === 'true' || (policy.toggle !== 'false'
      && (policy.launch === 'true' || (policy.toggle === null && policy.legacy === 'true')));
    return bypass === (mode === 'bypassPermissions') ? 'confirmed' : 'permission-mismatch';
  }, { reportMissing: true });
}

export function readHermesCompletedTurn(dbPath: string, sessionId: string, turnStartedAt: number): TurnEndConfirmation {
  return withHermesDatabase<TurnEndConfirmation>(dbPath, 'unreadable', (database) => {
    const lineage = readHermesLineage(database, sessionId);
    const tip = lineage.at(-1);
    if (!tip) return 'unconfirmed';
    const ids = lineage.map((row) => row.id);
    const receipt = database.prepare<string[], { status: string; outcome: string }>(`
      SELECT status, outcome FROM session_admissions
      WHERE target_session_id IN (${ids.map(() => '?').join(',')}) AND intent = 'queue'
      ORDER BY seq DESC LIMIT 1
    `).get(...ids);
    if (receipt?.status !== 'terminal' || receipt.outcome !== 'completed') return 'unconfirmed';
    // A terminal event can lag the gateway. Never bless a previous turn's reply.
    const reply = database.prepare<[string], { timestamp: number; role: string; content: string | null }>(`
      SELECT timestamp, role, content FROM messages WHERE session_id = ? AND active = 1
      AND compacted = 0 AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 1
    `).get(tip.id);
    return reply?.role === 'assistant' && !!reply.content?.trim() && reply.timestamp * 1000 >= turnStartedAt
      ? 'confirmed' : 'unconfirmed';
  }, { reportMissing: true });
}
