/**
 * Main's half of the low-memory census (Sentry DESKTOP-5C, 5D, 5E, 5F, 5P).
 *
 * At the start of each low-memory spell on Windows (`onSpellStart` in
 * `host-memory.ts`), main asks the pty host for one read-only census of who
 * holds the commit charge (`process-tag/memory-census.ts`). The host answers
 * sums per group and one sum per task tag. Main classifies each tag against
 * the open projects, the way the startup sweep does (`runTerminalTaskSweep`):
 * an archived task, or one in a To Do or Done column, is terminal; any other
 * column is mid-board; a tag no open project knows is unknown (a Command
 * Terminal's and a workflow agent's own ids land there too). Beside a live
 * session, the group is also split by whether an earlier session started a
 * process or its launcher exited (`BESIDE_SESSION_SPLIT`). The tags are
 * then dropped, and only buckets leave. Every spell's buckets go on the scope
 * as the `host_memory_census` context, so the next crash carries them. The
 * event (`reportHostMemoryCensus`) goes at most once per 7 days per install
 * (`HOST_MEMORY_CENSUS_SEND_INTERVAL_MS`, Sentry DESKTOP-62). Never a pid, a
 * name or a task id.
 *
 * The host also answers each task tag's largest processes by label. Those go to
 * this computer's log alone, as `[host-memory] census detail` lines
 * (`censusDetailLines`), so a dogfood machine can say what a group holds. A
 * dev build can take a census on demand (`measure`), reported nowhere.
 *
 * Reached through a requester `register-all.ts` sets over the pty host
 * transport (`requestHostMemoryCensus`), not through the session manager.
 */

import fs from 'node:fs';
import type { CensusDetail, CensusSum, CensusTaggedSum, HostMemoryCensusRequest, HostMemoryCensusResult } from '../pty/process-tag/memory-census';
import { getOpenProjectDb, openProjectDbIds } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { createChokepointReporter } from '../analytics/handled-report';
import { atomicWriteJson } from '../config/board-config/atomic-write';

export type HostMemoryCensusRequester = (request: HostMemoryCensusRequest, timeoutMs: number) => Promise<HostMemoryCensusResult>;

let requester: HostMemoryCensusRequester | null = null;

/** Set once the pty host transport exists; null puts it back. */
export function setHostMemoryCensusRequester(next: HostMemoryCensusRequester | null): void {
  requester = next;
}

/** A census scans every same-user process, about 30 ms for 460 of them; this bounds a host that is held. */
export const HOST_MEMORY_CENSUS_TIMEOUT_MS = 20_000;

export type CensusTaskStanding = 'mid_board' | 'terminal' | 'unknown';

/** Where a tagged task stands across the open projects. */
export function classifyTaskAcrossOpenProjects(taskId: string): CensusTaskStanding {
  for (const projectId of openProjectDbIds()) {
    const database = getOpenProjectDb(projectId);
    if (!database) continue;
    const task = new TaskRepository(database).getById(taskId);
    if (!task) continue;
    if (task.archived_at) return 'terminal';
    const role = new SwimlaneRepository(database).getById(task.swimlane_id)?.role ?? null;
    return role === 'todo' || role === 'done' ? 'terminal' : 'mid_board';
  }
  return 'unknown';
}

export const CENSUS_GB_BUCKETS = ['0', '<0.5', '0.5-1', '1-2', '2-4', '4-8', '8-16', '16-32', '32+'] as const;
export const CENSUS_COUNT_BUCKETS = ['0', '1-4', '5-19', '20-99', '100+'] as const;

const BYTES_PER_GB = 1024 * 1024 * 1024;

export function bucketCensusBytes(bytes: number): (typeof CENSUS_GB_BUCKETS)[number] {
  if (bytes <= 0) return '0';
  const gigabytes = bytes / BYTES_PER_GB;
  if (gigabytes < 0.5) return '<0.5';
  if (gigabytes < 1) return '0.5-1';
  if (gigabytes < 2) return '1-2';
  if (gigabytes < 4) return '2-4';
  if (gigabytes < 8) return '4-8';
  if (gigabytes < 16) return '8-16';
  if (gigabytes < 32) return '16-32';
  return '32+';
}

export function bucketCensusCount(count: number): (typeof CENSUS_COUNT_BUCKETS)[number] {
  if (count <= 0) return '0';
  if (count < 5) return '1-4';
  if (count < 20) return '5-19';
  if (count < 100) return '20-99';
  return '100+';
}

/**
 * The census groups, in the order a report lists them. `mid_board_beside_session`
 * is a tagged process of a task whose session is live but which runs outside
 * that session's PTY tree: a second copy a resumed agent started beside the
 * first, or something the agent detached.
 */
export const CENSUS_GROUPS = [
  'kangentic',
  'live_pty',
  'kangentic_children',
  'mid_board_beside_session',
  'mid_board_no_session',
  'terminal_task',
  'unknown_tag',
  'other_same_user',
] as const;

export type CensusGroup = (typeof CENSUS_GROUPS)[number];

/** What a census event carries: buckets only. A type alias, so it fits a `Record<string, string>`. */
export type HostMemoryCensusTags = Record<string, string>;

/**
 * `mid_board_beside_session` split by who started each process (Sentry
 * DESKTOP-62): an earlier session of the live task (reading 1), or this
 * session's work whose launcher exited (reading 2, a census miscount). Those
 * two are disjoint, and the rest of the group is this session's linked work.
 * `earlier_agent` is the part of `earlier_session` whose label is an agent
 * CLI's own process, so an earlier agent copy reads apart from a dev server
 * that session started, and `earlier_unlabeled` the part the host could not
 * label, so a failed label reads as unknown, not as no agent.
 * `parent_gone_repeated` is the part of `parent_gone` that repeats a label
 * within `parent_gone` (every copy beyond the largest), and
 * `parent_gone_unlabeled` the part the host could not label. A repeat count
 * near `parent_gone` means a pile-up of the same program; zero with nothing
 * unlabeled means none among the orphans, though a pile-up whose first copy is
 * still linked is undercounted by one. Only this group is split.
 */
const BESIDE_SESSION_SPLIT = [
  { part: 'earlier_session', sumOf: (tagged: CensusTaggedSum) => tagged.earlierSession },
  { part: 'earlier_agent', sumOf: (tagged: CensusTaggedSum) => tagged.earlierAgent },
  { part: 'earlier_unlabeled', sumOf: (tagged: CensusTaggedSum) => tagged.earlierUnlabeled },
  { part: 'parent_gone', sumOf: (tagged: CensusTaggedSum) => tagged.parentGone },
  { part: 'parent_gone_repeated', sumOf: (tagged: CensusTaggedSum) => tagged.parentGoneRepeated },
  { part: 'parent_gone_unlabeled', sumOf: (tagged: CensusTaggedSum) => tagged.parentGoneUnlabeled },
] as const;

/** The one group `BESIDE_SESSION_SPLIT` splits. */
const SPLIT_GROUP = 'mid_board_beside_session' satisfies CensusGroup;

/** The tag key of one part of the split, for `bucketCensus` and `censusLine` alike. */
function splitTagKey(part: (typeof BESIDE_SESSION_SPLIT)[number]['part'], unit: 'gb' | 'count'): string {
  return `${SPLIT_GROUP}_${part}_${unit}`;
}

/** The group a tagged sum falls in, by its task's standing. */
function taggedGroupOf(standing: CensusTaskStanding, hasLiveSession: boolean): CensusGroup {
  if (standing === 'terminal') return 'terminal_task';
  if (standing === 'unknown') return 'unknown_tag';
  return hasLiveSession ? 'mid_board_beside_session' : 'mid_board_no_session';
}

/** Pure: the host's sums, the tags classified and dropped, as buckets. */
export function bucketCensus(result: HostMemoryCensusResult, classify: (taskId: string) => CensusTaskStanding): HostMemoryCensusTags {
  const sums: Record<CensusGroup, CensusSum> = {
    kangentic: result.kangentic,
    live_pty: result.livePty,
    kangentic_children: result.kangenticChildren,
    mid_board_beside_session: { bytes: 0, count: 0 },
    mid_board_no_session: { bytes: 0, count: 0 },
    terminal_task: { bytes: 0, count: 0 },
    unknown_tag: { bytes: 0, count: 0 },
    other_same_user: result.otherSameUser,
  };
  const splitSums = BESIDE_SESSION_SPLIT.map(() => ({ bytes: 0, count: 0 }));
  for (const tagged of result.tagged) {
    const group = taggedGroupOf(classify(tagged.taskId), tagged.hasLiveSession);
    sums[group].bytes += tagged.bytes;
    sums[group].count += tagged.count;
    if (group !== SPLIT_GROUP) continue;
    BESIDE_SESSION_SPLIT.forEach(({ sumOf }, index) => {
      const partSum = sumOf(tagged);
      splitSums[index].bytes += partSum.bytes;
      splitSums[index].count += partSum.count;
    });
  }
  const tags: HostMemoryCensusTags = { census: result.failed ? 'failed' : 'ok' };
  for (const group of CENSUS_GROUPS) {
    tags[`${group}_gb`] = bucketCensusBytes(sums[group].bytes);
    tags[`${group}_count`] = bucketCensusCount(sums[group].count);
  }
  BESIDE_SESSION_SPLIT.forEach(({ part }, index) => {
    tags[splitTagKey(part, 'gb')] = bucketCensusBytes(splitSums[index].bytes);
    tags[splitTagKey(part, 'count')] = bucketCensusCount(splitSums[index].count);
  });
  tags.unmeasured_count = bucketCensusCount(result.unmeasuredCount);
  return tags;
}

/**
 * The census as one log line: `ok, kangentic 1-2 GB (1-4), live_pty ...`, with
 * `mid_board_beside_session`'s split right after it. Buckets only.
 */
export function censusLine(tags: HostMemoryCensusTags): string {
  const groups = CENSUS_GROUPS.flatMap((group) => {
    const entry = `${group} ${tags[`${group}_gb`]} GB (${tags[`${group}_count`]})`;
    if (group !== SPLIT_GROUP) return [entry];
    const split = BESIDE_SESSION_SPLIT.map(({ part }) => `${part} ${tags[splitTagKey(part, 'gb')]} GB (${tags[splitTagKey(part, 'count')]})`);
    return [entry, ...split];
  });
  return [tags.census, ...groups, `unmeasured ${tags.unmeasured_count}`].join(', ');
}

const BYTES_PER_MB = 1024 * 1024;

function detailRowText(row: CensusDetail): string {
  const notes = [`${Math.round(row.bytes / BYTES_PER_MB)} MB`];
  if (row.predatesSession === true) notes.push('earlier session');
  if (row.predatesSession === false) notes.push('this session');
  if (row.linkBroken) notes.push('parent gone');
  return `${row.label} (${notes.join(', ')})`;
}

/**
 * Each task tag's largest processes, as local log lines, one per tag: its
 * group, its task by an 8-character prefix (as a reap's `[TASK-REAP] kept`
 * line names it), and per process a label, a size, whether an earlier session
 * of a live task started it, and whether its parent is gone. Never a pid,
 * never sent: these lines exist so a dogfood machine can say what a tagged
 * group holds (Sentry DESKTOP-62).
 */
export function censusDetailLines(result: HostMemoryCensusResult, classify: (taskId: string) => CensusTaskStanding): string[] {
  return result.tagged
    .filter((sum) => (sum.detail?.length ?? 0) > 0)
    .map((sum) => ({ sum, group: taggedGroupOf(classify(sum.taskId), sum.hasLiveSession) }))
    .sort((first, second) => CENSUS_GROUPS.indexOf(first.group) - CENSUS_GROUPS.indexOf(second.group) || second.sum.bytes - first.sum.bytes)
    .map(({ sum, group }) => {
      const heading = `${group} task ${sum.taskId.slice(0, 8)} (${Math.round(sum.bytes / BYTES_PER_MB)} MB in ${sum.count})`;
      return `${heading}: ${(sum.detail ?? []).map(detailRowText).join(', ')}`;
    });
}

/** One census as read on this computer: the buckets an event carries, and the local detail lines. */
export interface HostMemoryCensusReading {
  tags: HostMemoryCensusTags;
  detailLines: string[];
}

export interface HostMemoryCensusDeps {
  platform: NodeJS.Platform;
  /** The registered requester, read at the spell's start. Null before the host exists. */
  requester: () => HostMemoryCensusRequester | null;
  /** Kangentic's own Electron processes (`app.getAppMetrics()`). */
  electronPids: () => number[];
  /** The labels an agent CLI's own process reads as (`agentRegistry.agentProcessNames()`). */
  agentProcessNames: () => string[];
  classify: (taskId: string) => CensusTaskStanding;
  /** Sends the census event. True when it was handed to Sentry. */
  report: (tags: HostMemoryCensusTags) => boolean;
  /** Keeps the buckets on the ambient scope for the next event. Every spell, sent or not. */
  keepOnScope: (tags: HostMemoryCensusTags) => void;
  now: () => number;
  /** When the event last went, across runs (`createHostMemoryCensusSendRecord`). */
  sendRecord: HostMemoryCensusSendRecord;
  /** Where a census that could not be sent or answered is reported. */
  failureReporter: { report(error: unknown): void };
}

/**
 * The census event goes at most once per this long per install (Sentry
 * DESKTOP-62). One event per spell sent about 100 a month from about two dozen
 * installs, most of them bursts of 4 to 17 from one install inside a few days.
 */
export const HOST_MEMORY_CENSUS_SEND_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export interface HostMemoryCensusSendRecord {
  isDue(nowMs: number): boolean;
  markSent(nowMs: number): void;
}

/** The record's file: `{ "lastSentAt": "<ISO UTC>" }`. */
function readLastSentMs(filePath: string): number | null {
  let contents: string;
  try {
    contents = fs.readFileSync(filePath, 'utf-8');
  } catch {
    // report-ok: ENOENT until this install's first census event; a file that cannot be read costs one early event.
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    // report-ok: a file cut short or edited on disk; reading it as never sent costs one early event.
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const lastSentAt = (parsed as { lastSentAt?: unknown }).lastSentAt;
  if (typeof lastSentAt !== 'string') return null;
  const lastSentMs = Date.parse(lastSentAt);
  return Number.isNaN(lastSentMs) ? null : lastSentMs;
}

/**
 * When the census event last went, kept on disk because a low spell can
 * outlast a run (Sentry DESKTOP-5P: two days out of commit across
 * relaunches). The file is read once per run, at the first spell. A send in
 * the future (a clock set back) reads as due, so it cannot hold the event for
 * as long as the clock moved.
 */
export function createHostMemoryCensusSendRecord(filePath: string): HostMemoryCensusSendRecord {
  let loaded = false;
  let lastSentMs: number | null = null;
  return {
    isDue(nowMs) {
      if (!loaded) {
        lastSentMs = readLastSentMs(filePath);
        loaded = true;
      }
      if (lastSentMs === null || lastSentMs > nowMs) return true;
      return nowMs - lastSentMs >= HOST_MEMORY_CENSUS_SEND_INTERVAL_MS;
    },
    markSent(nowMs) {
      loaded = true;
      lastSentMs = nowMs;
      // Not safeWriteJson: its failure raises a "Change not saved to disk" toast,
      // and the user changed nothing. gpu-health.ts writes its record the same way.
      try {
        atomicWriteJson(filePath, { lastSentAt: new Date(nowMs).toISOString() });
      } catch {
        // report-ok: this run still holds the send in memory; a lost file costs one early event after a relaunch.
      }
    },
  };
}

export interface HostMemoryCensus {
  /** Starts one census, unless one is already running. Resolves when it has reported. */
  onSpellStart(): Promise<void>;
  /**
   * Dev only (`kangentic_devtools_memory_census`): one census now, logged as a
   * spell's is, and reported nowhere. Null off Windows, before the host
   * exists, or while another census runs. Rejects when the host does not answer.
   */
  measure(): Promise<HostMemoryCensusReading | null>;
}

/**
 * One census per low-memory spell, Windows only, at most one at a time. Every
 * census logs and goes on the scope; its event goes only when the send record
 * says one is due. A failed scan sends its `census: failed` event once per run
 * and leaves the record alone, so it never uses up the week a good reading
 * needs. Once per run, not never: a host with no process reader answers
 * `failed` and reports nothing itself (`censusHostMemory` in `pty-host-core.ts`).
 */
export function createHostMemoryCensus(deps: HostMemoryCensusDeps): HostMemoryCensus {
  let running = false;
  let failedSentThisRun = false;
  /** Null when no census could start. Rejects when the host did not answer. */
  async function take(): Promise<HostMemoryCensusReading | null> {
    if (deps.platform !== 'win32' || running) return null;
    const send = deps.requester();
    if (!send) return null;
    running = true;
    try {
      const result = await send({ electronPids: deps.electronPids(), agentProcessNames: deps.agentProcessNames() }, HOST_MEMORY_CENSUS_TIMEOUT_MS);
      if (!result.supported) return null;
      // A failed scan still logs and rides the scope, as `census: failed`.
      const tags = bucketCensus(result, deps.classify);
      // Buckets only, the same values the event carries, so a spell reads back from the log.
      console.warn(`[host-memory] census ${censusLine(tags)}`);
      // Labels, for this computer's log alone (`[host-memory]` is no breadcrumb tag).
      const detailLines = censusDetailLines(result, deps.classify);
      for (const line of detailLines) console.warn(`[host-memory] census detail ${line}`);
      return { tags, detailLines };
    } finally {
      running = false;
    }
  }
  return {
    async onSpellStart() {
      try {
        const reading = await take();
        if (!reading) return;
        deps.keepOnScope(reading.tags);
        if (reading.tags.census !== 'ok') {
          if (!failedSentThisRun) failedSentThisRun = deps.report(reading.tags);
          return;
        }
        const nowMs = deps.now();
        if (!deps.sendRecord.isDue(nowMs)) return;
        if (deps.report(reading.tags)) deps.sendRecord.markSent(nowMs);
      } catch (error) {
        deps.failureReporter.report(error);
      }
    },
    measure: take,
  };
}

let onDemandCensus: HostMemoryCensus | null = null;

/** Dev only: the census `measure` reads. `index.ts` sets it under `__KANGENTIC_DEV__`. */
export function setOnDemandHostMemoryCensus(census: HostMemoryCensus | null): void {
  onDemandCensus = census;
}

/** Dev only: one census now, reported nowhere. Null when none could start. */
export function measureHostMemoryCensus(): Promise<HostMemoryCensusReading | null> {
  return onDemandCensus ? onDemandCensus.measure() : Promise.resolve(null);
}

const hostMemoryCensusReporter = createChokepointReporter('host_memory_census');

/**
 * A census that could not be sent or answered: a host that timed out or
 * exited, or a defect here. The host's own scan failure arrives separately, as
 * its `host_memory_census` code.
 */
export function reportHostMemoryCensusFailure(error: unknown): void {
  hostMemoryCensusReporter.report(error, {
    tags: { stage: 'census_request' },
    // report-warning: a background diagnostic whose only output is a log line.
    level: 'warning',
  });
}

/** The live requester, for `createHostMemoryCensus`. */
export function registeredHostMemoryCensusRequester(): HostMemoryCensusRequester | null {
  return requester;
}
