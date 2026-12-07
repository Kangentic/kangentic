import fs from 'node:fs';
import path from 'node:path';
import { streamJsonlRecords } from '../../shared/history-scan';
import type { CliPlace } from '../../shared/cli-target';
import type { ParsedSubagentUsage, SubagentSpawnLink, SubagentTranscriptSignature, SubagentUsageTurn } from '../../agent-adapter';
import type { TranscriptTurnUsage } from '../../../../shared/types';
import { codexHomeDir } from './config-toml';
import { locateCodexTranscriptFile } from './transcript-parser';

/**
 * Codex's sub-agent rollouts, for the turn-usage ledger.
 *
 * Measured on codex-cli 0.174.0 (`tests/fixtures/codex-0.174.0-subagents/`, a
 * session whose model called `spawn_agent` and whose sub-agent called it
 * again). Codex keeps no folder per session. Each sub-agent is a thread with a
 * rollout of its own, written beside every other session's in the date folder
 * of the day it started:
 *
 *   <CODEX_HOME>/sessions/<YYYY>/<MM>/<DD>/rollout-<local time>-<thread id>.jsonl
 *
 * Its first line, `session_meta`, says whose it is: `session_id` is the root
 * session's id at any depth, `id` is the sub-agent's own thread id,
 * `parent_thread_id` is the thread that spawned it, and
 * `source.subagent.thread_spawn` carries `depth` (1 for one the session
 * spawned itself) and `agent_role`. Its `token_usage_record` lines are its own
 * model responses, the same record the main rollout holds
 * (`transcript-usage.ts`). The spawning thread's rollout holds the
 * `spawn_agent` call, and that call's output names the sub-agent:
 * `{"agent_id":"<thread id>","nickname":"..."}`.
 *
 * So a session's sub-agents are found by reading the first line of each
 * rollout that was started while the session's own rollout was being written.
 * A first line never changes, so each is read once per process.
 *
 * Only this computer's rollouts and a WSL distro's are read. Over SSH only the
 * session's own rollout is copied here, so its sub-agents are a coverage gap.
 */

/** The spawn tool's name in a rollout's `function_call` (its namespace, `multi_agent_v1`, is a separate field). */
export const CODEX_SUBAGENT_SPAWN_TOOL = 'spawn_agent';

/** `rollout-<local time>-<thread id>.jsonl`. A cold rollout Codex compressed (`.jsonl.zst`) does not match. */
const ROLLOUT_NAME = /^rollout-.+-[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}\.jsonl$/;

/** A `session_meta` line carries the model's whole base instructions, about 22 KB on 0.174.0. */
const HEAD_CHUNK_BYTES = 64 * 1024;
const HEAD_MAX_BYTES = 1024 * 1024;

/** A sub-agent can start a day after the session's last write by the folder's local date, never later. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** What a rollout's first line says about its thread. */
interface RolloutHead {
  threadId: string;
  /** The root session's id, or null on a Codex that wrote none. */
  sessionId: string | null;
  parentThreadId: string | null;
  /** True when `source` names a sub-agent of any kind. */
  isSubagent: boolean;
  agentType: string | null;
  depth: number | null;
}

/** One sub-agent's rollout. */
interface SubagentRollout {
  filePath: string;
  head: RolloutHead;
}

/** First lines by path. Null for a file with no readable `session_meta`. */
const headsByPath = new Map<string, RolloutHead | null>();
const HEADS_LIMIT = 4096;

/** Forget every first line read. For tests. */
export function resetCodexRolloutHeadsForTests(): void {
  headsByPath.clear();
}

/** The file's first line, or null when it has none within `HEAD_MAX_BYTES` or cannot be read. */
function readFirstLine(filePath: string): string | null {
  let descriptor: number;
  try {
    descriptor = fs.openSync(filePath, 'r');
  } catch {
    // report-ok: a rollout removed or held by Codex since the listing is not judged, and the next walk asks again.
    return null;
  }
  try {
    const parts: Buffer[] = [];
    let total = 0;
    while (total < HEAD_MAX_BYTES) {
      const chunk = Buffer.alloc(HEAD_CHUNK_BYTES);
      const bytesRead = fs.readSync(descriptor, chunk, 0, HEAD_CHUNK_BYTES, total);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (newline >= 0) {
        parts.push(chunk.subarray(0, newline));
        return Buffer.concat(parts).toString('utf8');
      }
      parts.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    // A line still being written, or one longer than the cap: not judged, and not remembered.
    return null;
  } catch {
    // report-ok: a read that failed leaves the rollout unjudged and unremembered, and the next walk reads it again.
    return null;
  } finally {
    fs.closeSync(descriptor);
  }
}

function headOf(line: string): RolloutHead | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    // report-ok: a first line that is not JSON is another program's file, which names no sub-agent.
    return null;
  }
  if (!isRecord(raw) || raw.type !== 'session_meta' || !isRecord(raw.payload)) return null;
  const payload = raw.payload;
  const threadId = nonEmptyString(payload.id);
  if (!threadId) return null;
  const subagent = isRecord(payload.source) ? payload.source.subagent : undefined;
  const threadSpawn = isRecord(subagent) && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : null;
  return {
    threadId,
    sessionId: nonEmptyString(payload.session_id),
    parentThreadId: nonEmptyString(payload.parent_thread_id) ?? (threadSpawn ? nonEmptyString(threadSpawn.parent_thread_id) : null),
    isSubagent: subagent !== undefined && subagent !== null,
    // A spawned thread's role when it has one. Codex's other sub-agent kinds name themselves with a bare string.
    agentType: threadSpawn ? nonEmptyString(threadSpawn.agent_role) : nonEmptyString(subagent),
    depth: threadSpawn && typeof threadSpawn.depth === 'number' && Number.isFinite(threadSpawn.depth) ? threadSpawn.depth : null,
  };
}

/** The rollout's first line, read once per process. A file whose first line is not whole yet is asked again. */
function rolloutHead(filePath: string): RolloutHead | null {
  if (headsByPath.has(filePath)) return headsByPath.get(filePath) ?? null;
  const line = readFirstLine(filePath);
  if (line === null) return null;
  const head = headOf(line);
  if (headsByPath.size >= HEADS_LIMIT) headsByPath.clear();
  headsByPath.set(filePath, head);
  return head;
}

function listNames(directory: string): string[] {
  try {
    return fs.readdirSync(directory).sort();
  } catch {
    // report-ok: a folder that is missing, or a file where a folder was expected, holds no rollouts.
    return [];
  }
}

/** `YYYY/MM/DD` for a local date, the way Codex names a rollout's folder. */
function dayKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

/**
 * The rollouts that may be the session's sub-agents, oldest first: every plain
 * rollout started after the session's own, in the date folders from the
 * session's first day through the day after its last write. A sub-agent is
 * spawned by a running turn, so it starts inside that span.
 */
function candidateRollouts(sessionsRoot: string, sessionRollout: string): string[] {
  const sessionName = path.basename(sessionRollout);
  const dayFolder = path.dirname(sessionRollout);
  const firstDay = path.relative(sessionsRoot, dayFolder).split(path.sep).join('/');
  let lastDay: string;
  try {
    lastDay = dayKey(new Date(fs.statSync(sessionRollout).mtimeMs + DAY_MS));
  } catch {
    // report-ok: the session's rollout went away after it was located, so it reads as one with no sub-agents here.
    return [];
  }
  const candidates: string[] = [];
  for (const year of listNames(sessionsRoot)) {
    for (const month of listNames(path.join(sessionsRoot, year))) {
      for (const day of listNames(path.join(sessionsRoot, year, month))) {
        const key = `${year}/${month}/${day}`;
        if (key < firstDay || key > lastDay) continue;
        for (const name of listNames(path.join(sessionsRoot, year, month, day))) {
          if (!ROLLOUT_NAME.test(name)) continue;
          // The name starts with the local start time, so in the session's own folder an earlier name started earlier.
          if (key === firstDay && name <= sessionName) continue;
          candidates.push(path.join(sessionsRoot, year, month, day, name));
        }
      }
    }
  }
  return candidates;
}

/**
 * The session's sub-agent rollouts at every depth, or null when the session's
 * own rollout is not on this computer. A rollout is one when its first line
 * names a sub-agent and either names this session, or names a parent already
 * found (a Codex that wrote no `session_id` there).
 */
function findSubagentRollouts(agentSessionId: string, place: CliPlace | null): { sessionsRoot: string; sessionRollout: string; rollouts: SubagentRollout[] } | null {
  if (place?.kind === 'ssh') return null;
  const sessionRollout = locateCodexTranscriptFile(agentSessionId, place);
  if (!sessionRollout) return null;
  const sessionsRoot = path.join(codexHomeDir(place), 'sessions');
  const family = new Set<string>([agentSessionId]);
  const rollouts: SubagentRollout[] = [];
  for (const filePath of candidateRollouts(sessionsRoot, sessionRollout)) {
    const head = rolloutHead(filePath);
    if (!head || !head.isSubagent || head.threadId === agentSessionId) continue;
    const named = head.sessionId === agentSessionId;
    const descends = head.parentThreadId !== null && family.has(head.parentThreadId);
    if (!named && !descends) continue;
    family.add(head.threadId);
    rollouts.push({ filePath, head });
  }
  return { sessionsRoot, sessionRollout, rollouts };
}

/**
 * Count, total size and newest write of the session's sub-agent rollouts,
 * without parsing them. Null when the session has none here.
 */
export function statCodexSubagentTranscripts(agentSessionId: string, place: CliPlace | null = null): SubagentTranscriptSignature | null {
  const found = findSubagentRollouts(agentSessionId, place);
  if (!found || found.rollouts.length === 0) return null;
  let fileCount = 0;
  let totalSize = 0;
  let maxMtimeMs = 0;
  for (const { filePath } of found.rollouts) {
    try {
      const stats = fs.statSync(filePath);
      fileCount += 1;
      totalSize += stats.size;
      if (stats.mtimeMs > maxMtimeMs) maxMtimeMs = stats.mtimeMs;
    } catch {
      // report-ok: removed between the listing and the stat, so it is left out of the signature.
    }
  }
  return fileCount > 0 ? { fileCount, totalSize, maxMtimeMs } : null;
}

/**
 * One response's usage as a ledger turn's. Codex's `input_tokens` holds the
 * cached input (`TokenUsage::non_cached_input` in its source subtracts it), so
 * fresh input is what is left. `cache_write_input_tokens` was 0 in every
 * capture: it is taken out of the fresh input too, so the three input counts
 * always sum to `input_tokens` whichever way Codex counts a write.
 */
function turnUsageOf(usage: unknown): TranscriptTurnUsage | null {
  if (!isRecord(usage)) return null;
  const input = count(usage.input_tokens);
  const cached = Math.min(count(usage.cached_input_tokens), input);
  const written = Math.min(count(usage.cache_write_input_tokens), input - cached);
  return {
    inputTokens: input - cached - written,
    outputTokens: count(usage.output_tokens),
    cacheCreationInputTokens: written,
    cacheReadInputTokens: cached,
  };
}

/** The sub-agent a `spawn_agent` call's output names, or null (a refused spawn's output is an error text). */
function spawnedThreadId(output: unknown): string | null {
  if (typeof output !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    // report-ok: a refused spawn answers with plain text, which names no sub-agent.
    return null;
  }
  return isRecord(parsed) ? nonEmptyString(parsed.agent_id) : null;
}

/** The spawn call a `response_item` line makes, or the sub-agent one's output names. */
function spawnStepOf(line: Record<string, unknown>, spawnCalls: Set<string>): { callId: string; spawned: string | null } | null {
  if (line.type !== 'response_item' || !isRecord(line.payload)) return null;
  const payload = line.payload;
  const callId = nonEmptyString(payload.call_id);
  if (!callId) return null;
  if (payload.type === 'function_call' && payload.name === CODEX_SUBAGENT_SPAWN_TOOL) {
    spawnCalls.add(callId);
    return { callId, spawned: null };
  }
  if (payload.type === 'function_call_output' && spawnCalls.has(callId)) {
    const spawned = spawnedThreadId(payload.output);
    return spawned ? { callId, spawned } : null;
  }
  return null;
}

/** What one sub-agent rollout yields. `ok` is false when it was not read to the end. */
interface ParsedRollout {
  ok: boolean;
  turns: Array<Omit<SubagentUsageTurn, 'parentToolUseId'>>;
  spawnLinks: SubagentSpawnLink[];
}

/**
 * One ledger turn per model response of the rollout's own thread, once per
 * `response_id`, and one spawn link per `spawn_agent` call. A response's items
 * are written before its usage record, so a call belongs to the next record.
 * The model is the `turn_context`'s, as in the main rollout's readers.
 */
async function parseSubagentRollout(rollout: SubagentRollout, spawnCallBySubagent: Map<string, string>): Promise<ParsedRollout> {
  const subagentId = rollout.head.threadId;
  const turns: ParsedRollout['turns'] = [];
  const spawnLinks: SubagentSpawnLink[] = [];
  const seenResponses = new Set<string>();
  const spawnCalls = new Set<string>();
  let callsAwaitingTurn: string[] = [];
  let model: string | null = null;
  const ok = await streamJsonlRecords(rollout.filePath, (line, lineIndex) => {
    const payload = line.payload;
    if (!isRecord(payload)) return;
    if (line.type === 'turn_context') {
      model = nonEmptyString(payload.model) ?? model;
      return;
    }
    const step = spawnStepOf(line, spawnCalls);
    if (step) {
      if (step.spawned) spawnCallBySubagent.set(step.spawned, step.callId);
      else callsAwaitingTurn.push(step.callId);
      return;
    }
    if (line.type !== 'token_usage_record') return;
    if (typeof payload.thread_id === 'string' && payload.thread_id !== subagentId) return;
    const responseId = nonEmptyString(payload.response_id) ?? `line-${lineIndex}`;
    if (seenResponses.has(responseId)) return;
    seenResponses.add(responseId);
    // Prefixed with the thread's id, so it never meets a main-thread uuid.
    const turnUuid = `${subagentId}:${responseId}`;
    // Links before the usage check: a lost link leaves the sub-agent it spawned unattributable.
    for (const callId of callsAwaitingTurn) spawnLinks.push({ toolUseId: callId, turnUuid });
    callsAwaitingTurn = [];
    const usage = turnUsageOf(payload.usage);
    if (!usage) return;
    if (usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens === 0) return;
    const timeMs = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : Number.NaN;
    turns.push({
      turnUuid,
      subagentId,
      agentType: rollout.head.agentType,
      spawnDepth: rollout.head.depth,
      ts: Number.isFinite(timeMs) ? timeMs : null,
      model,
      usage,
    });
  });
  // A call whose response wrote no usage record (the rollout ends there) still gets its link.
  for (const callId of callsAwaitingTurn) spawnLinks.push({ toolUseId: callId, turnUuid: `${subagentId}:call-${callId}` });
  return { ok, turns, spawnLinks };
}

/** The `spawn_agent` calls of the session's own rollout, by the sub-agent each one's output names. */
async function readSessionSpawnCalls(sessionRollout: string, spawnCallBySubagent: Map<string, string>): Promise<boolean> {
  const spawnCalls = new Set<string>();
  return streamJsonlRecords(sessionRollout, (line) => {
    const step = spawnStepOf(line, spawnCalls);
    if (step?.spawned) spawnCallBySubagent.set(step.spawned, step.callId);
  });
}

/**
 * Every sub-agent's tokens for one Codex session. `directoryPresent` is false
 * when the session's rollout is not here or it spawned nothing. `complete` is
 * false when any rollout could not be read to the end, so the caller retries
 * instead of marking a partial walk indexed. Never throws.
 */
export async function parseCodexSubagentUsage(agentSessionId: string, place: CliPlace | null = null): Promise<ParsedSubagentUsage> {
  const found = findSubagentRollouts(agentSessionId, place);
  const sourcePath = found?.sessionsRoot ?? path.join(codexHomeDir(place), 'sessions');
  if (!found || found.rollouts.length === 0) {
    return { directoryPresent: false, complete: true, sourcePath, turns: [], spawnLinks: [] };
  }

  const spawnCallBySubagent = new Map<string, string>();
  let complete = await readSessionSpawnCalls(found.sessionRollout, spawnCallBySubagent);
  const parsedRollouts: Array<{ rollout: SubagentRollout; parsed: ParsedRollout }> = [];
  for (const rollout of found.rollouts) {
    const parsed = await parseSubagentRollout(rollout, spawnCallBySubagent);
    if (!parsed.ok) complete = false;
    parsedRollouts.push({ rollout, parsed });
  }

  // After every rollout is read: a sub-agent's spawning call is in its parent's rollout, not its own.
  const turns: SubagentUsageTurn[] = [];
  const spawnLinks: SubagentSpawnLink[] = [];
  for (const { rollout, parsed } of parsedRollouts) {
    const parentToolUseId = spawnCallBySubagent.get(rollout.head.threadId) ?? null;
    for (const turn of parsed.turns) turns.push({ ...turn, parentToolUseId });
    spawnLinks.push(...parsed.spawnLinks);
  }
  return { directoryPresent: true, complete, sourcePath, turns, spawnLinks };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
