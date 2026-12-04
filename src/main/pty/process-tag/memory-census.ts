/**
 * What holds the Windows commit charge when memory reads low (Sentry
 * DESKTOP-5C, 5D, 5E, 5F, 5P). One install ran out of commit for two days,
 * across relaunches, with Kangentic's own live load explaining at most about
 * 10 GB of a 38 GB limit. A quit reaps nothing by design, so what a parked
 * task's agent started survives every relaunch, and a resumed agent may start
 * a second copy beside it (`task-process-tag.md`). Nothing measured that.
 *
 * At the start of each low-memory spell main asks the pty host for one census
 * (`censusHostMemory`). The host scans with `readCommit` (the reader reads
 * each same-user process's `PrivateUsage` on the handle its environment read
 * already opens) and sums the table here. It returns sums and counts, plus
 * one sum per task tag it saw. A tag value is a task id and stays on this
 * computer: main classifies it against the open projects and sends only
 * buckets (`src/main/diagnostics/host-memory-census.ts`).
 *
 * Every process falls into the first group it fits:
 *   1. Kangentic's own Electron processes (main sends their pids).
 *   2. Under a live PTY: a PTY root the host holds and its real descendants,
 *      by parent link and creation time, so a reused pid joins no tree.
 *   3. Kangentic's other children: below one of its Electron processes but
 *      under no live PTY (a headless agent CLI run, git, a probe).
 *   4. Tagged with a task id, per tag, outside every live tree.
 *   5. Every other process of the caller's user in the caller's session.
 * A process whose commit could not be read is counted as unmeasured only.
 *
 * The sums say how much, not what (Sentry DESKTOP-62: 4-8 GB beside live
 * sessions, and nothing to say whether it was dev servers, live work whose
 * parent link broke, or an earlier agent copy). So the census also keeps the
 * largest few processes of each task tag. The host labels them through the
 * reader's `describe` (`labelProcess`, as a reap's `[TASK-REAP] kept` line
 * does) and answers the labels without pids. Main writes them to the local log
 * only; no detail reaches Sentry. Only tagged groups carry detail: the Windows
 * reader reads a command line only for a tagged process, the one its scan
 * cleared for `PROCESS_VM_READ`, so an untagged row would come back unnamed.
 *
 * The same two flags each row carries are also summed over every process of
 * each tag, since a group of 20 to 99 processes cannot be read from five rows.
 * Those sizes and counts are what main sends.
 *
 * An earlier session's processes can be an earlier agent copy or a dev server
 * it started, and only the first is a candidate to end. So the host also labels
 * every earlier-session process and counts those whose label is an agent CLI's
 * own (`countLabeledParts`), against the names main sends. The label, not the
 * image, decides: an agent installed through npm runs as `node.exe`. What it
 * could not label is counted apart, so a failed label never reads as no
 * agent. Only the counts leave the host.
 *
 * A live task's processes whose launcher exited (`parentGone`) are the larger
 * unexplained part on 0.69.0 (Sentry DESKTOP-62), and a dev server started
 * again and again would land there. So the host labels those too and counts
 * the copies of a label beyond its largest (`countLabeledParts`). Only the
 * counts leave the host here as well.
 */

import { subtreeOf } from './reap-plan';
import type { ScannedProcess } from './process-scan';

export interface HostMemoryCensusRequest {
  /** Kangentic's own Electron processes, from `app.getAppMetrics()`. */
  electronPids: number[];
  /**
   * The labels an agent CLI's own process reads as, from each adapter's
   * `processNames` (`agentRegistry.agentProcessNames()`). Main sends them,
   * since the host imports no adapter.
   */
  agentProcessNames: string[];
}

/** A sum of commit charge over some processes. */
export interface CensusSum {
  bytes: number;
  count: number;
}

/** The most processes a group's detail keeps, largest commit first. */
export const CENSUS_DETAIL_LIMIT = 5;

/** One of a group's largest processes, as the host answers it: a label, never a pid. */
export interface CensusDetail {
  /** `labelProcess`'s name for it. */
  label: string;
  bytes: number;
  /**
   * For a tagged process of a task with a live session: it was created before
   * that task's newest live PTY root, so an earlier session started it. Null
   * where there is no live root to compare with, or no creation time.
   */
  predatesSession: boolean | null;
  /**
   * Its parent pid names no listed process, or one created after it (a reused
   * pid), so no walk could follow it to whatever started it: a launcher that
   * exited (`start`, a Git Bash stub, `nohup`).
   */
  linkBroken: boolean;
}

/** A detail row inside the host, before it is labeled. Never sent. */
export interface CensusDetailCandidate extends Omit<CensusDetail, 'label'> {
  process: ScannedProcess;
}

/** The processes carrying one task tag that are under no live PTY. */
export interface CensusTaggedSum<Row = CensusDetail> extends CensusSum {
  taskId: string;
  /** A PTY this host holds belongs to the task: the processes are beside its live session, not under it. */
  hasLiveSession: boolean;
  /**
   * Every process here whose `predatesSession` is true: an earlier session of
   * the live task started it, whatever its parent link. Never a process with no
   * creation time, and never one of a task with no live root.
   */
  earlierSession: CensusSum;
  /**
   * Every process here whose `linkBroken` is true and that is not in
   * `earlierSession`: this session's work, or a process with no creation time,
   * whose launcher exited. Disjoint from `earlierSession` on purpose, since an
   * earlier agent that exited leaves every process it started link-broken too.
   */
  parentGone: CensusSum;
  /**
   * The part of `earlierSession` whose label is an agent CLI's own process
   * (`labelIsAgent`): an earlier agent copy, as against a dev server or a
   * watcher that earlier session started (Sentry DESKTOP-62). A subset of
   * `earlierSession`, not a third disjoint part. It counts processes, not
   * copies: an npm shim and the native binary it starts both match. An agent
   * CLI's own background session started before the newest root counts here
   * too, though it is live work, not a leftover copy.
   */
  earlierAgent: CensusSum;
  /**
   * The part of `earlierSession` the host could not label: `describe` threw,
   * or skipped the process (it exited mid-read, or its creation time no longer
   * matched). Disjoint from `earlierAgent`, so a zero agent count beside a
   * nonzero one here means unknown, not none.
   */
  earlierUnlabeled: CensusSum;
  /**
   * The part of `parentGone` that repeats a label another of this tag's
   * `parentGone` processes has: every copy of a label beyond its largest, so
   * three `node (vite)` count two. Live tasks only. It compares within
   * `parentGone` alone, so a pile-up whose first copy is still linked, or under
   * the live PTY, is undercounted by one. A plain label (`cmd`, `node`) can
   * repeat inside one launch chain; its bytes tell that apart from a pile-up.
   */
  parentGoneRepeated: CensusSum;
  /**
   * The part of `parentGone` the host could not label. Disjoint from
   * `parentGoneRepeated`, so a zero repeat count beside a nonzero one here
   * means unknown, not none. Live tasks only.
   */
  parentGoneUnlabeled: CensusSum;
  /** Its largest processes, at most `CENSUS_DETAIL_LIMIT`. Absent from a host that predates the detail. */
  detail?: Row[];
  /**
   * Host only: every process in `earlierSession`, for `countLabeledParts` to
   * label. `labelCensusDetail` drops it, so it never leaves the host.
   */
  earlierCandidates?: CensusDetailCandidate[];
  /**
   * Host only: every process in `parentGone` of a tag with a PTY this host
   * holds (a Command Terminal's or a workflow agent's own id included), for
   * `countLabeledParts` to label. Never a tag with no live PTY, whose sums no
   * split reads. `labelCensusDetail` drops it.
   */
  parentGoneCandidates?: CensusDetailCandidate[];
}

export interface HostMemoryCensusResult<Row = CensusDetail> {
  /** False off Windows, where no reader reads commit. */
  supported: boolean;
  /** The scan failed, so the sums say nothing. */
  failed: boolean;
  kangentic: CensusSum;
  livePty: CensusSum;
  /** Below Kangentic's Electron processes, under no live PTY. */
  kangenticChildren: CensusSum;
  tagged: CensusTaggedSum<Row>[];
  otherSameUser: CensusSum;
  /** Same-user processes whose commit could not be read. */
  unmeasuredCount: number;
}

/** A PTY root the host holds, and the task it belongs to (null for a raw probe PTY). */
export interface CensusLiveRoot {
  pid: number;
  taskId: string | null;
}

function emptySum(): CensusSum {
  return { bytes: 0, count: 0 };
}

export function emptyCensus(supported: boolean, failed: boolean): HostMemoryCensusResult {
  return { supported, failed, kangentic: emptySum(), livePty: emptySum(), kangenticChildren: emptySum(), tagged: [], otherSameUser: emptySum(), unmeasuredCount: 0 };
}

function add(sum: CensusSum, bytes: number): void {
  sum.bytes += bytes;
  sum.count += 1;
}

/** Keeps `candidate` among the `CENSUS_DETAIL_LIMIT` largest of `rows`, largest first. */
function keepLargest(rows: CensusDetailCandidate[], candidate: CensusDetailCandidate): void {
  if (rows.length >= CENSUS_DETAIL_LIMIT && candidate.bytes <= rows[rows.length - 1].bytes) return;
  const at = rows.findIndex((row) => candidate.bytes > row.bytes);
  rows.splice(at === -1 ? rows.length : at, 0, candidate);
  if (rows.length > CENSUS_DETAIL_LIMIT) rows.pop();
}

/** No walk can follow `scanned` to its parent: the pid is not listed, or its owner is younger. */
function parentLinkBroken(scanned: ScannedProcess, byPid: ReadonlyMap<number, ScannedProcess>): boolean {
  const parent = byPid.get(scanned.ppid);
  if (!parent || parent.pid === scanned.pid) return true;
  if (parent.startedAtMs === null || scanned.startedAtMs === null) return false;
  return scanned.startedAtMs < parent.startedAtMs;
}

/** Sums a scan taken with `readCommit` into the census groups, with each task tag's largest processes. Pure. */
export function sumCensus(
  processes: readonly ScannedProcess[],
  input: { electronPids: ReadonlySet<number>; liveRoots: readonly CensusLiveRoot[] },
): HostMemoryCensusResult<CensusDetailCandidate> {
  const result: HostMemoryCensusResult<CensusDetailCandidate> = { ...emptyCensus(true, false), tagged: [] };
  const byPid = new Map(processes.map((scanned) => [scanned.pid, scanned]));
  const underLivePty = new Set<number>();
  const liveTaskIds = new Set<string>();
  // The newest live root per task: a process older than it was started by an earlier session.
  const newestRootStartByTask = new Map<string, number>();
  for (const root of input.liveRoots) {
    if (root.taskId) liveTaskIds.add(root.taskId);
    const rootProcess = byPid.get(root.pid);
    if (!rootProcess) continue;
    if (root.taskId && rootProcess.startedAtMs !== null) {
      newestRootStartByTask.set(root.taskId, Math.max(newestRootStartByTask.get(root.taskId) ?? rootProcess.startedAtMs, rootProcess.startedAtMs));
    }
    for (const scanned of subtreeOf(rootProcess, processes, input.electronPids)) underLivePty.add(scanned.pid);
  }
  const candidateOf = (scanned: ScannedProcess, bytes: number, taskId: string): CensusDetailCandidate => {
    const rootStart = newestRootStartByTask.get(taskId);
    return {
      process: scanned,
      bytes,
      predatesSession: rootStart === undefined || scanned.startedAtMs === null ? null : scanned.startedAtMs < rootStart,
      linkBroken: parentLinkBroken(scanned, byPid),
    };
  };
  // What Kangentic's own processes started outside any live PTY. The walk
  // never enters a live root, so a PTY's tree stays its own group.
  const liveRootPids = new Set(input.liveRoots.map((root) => root.pid));
  const belowKangentic = new Set<number>();
  for (const electronPid of input.electronPids) {
    const electronProcess = byPid.get(electronPid);
    if (!electronProcess) continue;
    for (const scanned of subtreeOf(electronProcess, processes, liveRootPids)) belowKangentic.add(scanned.pid);
  }
  const taggedSums = new Map<string, CensusTaggedSum<CensusDetailCandidate>>();
  for (const scanned of processes) {
    // Never opened for its environment: another user's, another session's, or a system process.
    if (scanned.commitBytes === undefined) continue;
    if (scanned.commitBytes === null) {
      result.unmeasuredCount += 1;
      continue;
    }
    const bytes = scanned.commitBytes;
    if (input.electronPids.has(scanned.pid)) {
      add(result.kangentic, bytes);
    } else if (underLivePty.has(scanned.pid)) {
      add(result.livePty, bytes);
    } else if (belowKangentic.has(scanned.pid)) {
      add(result.kangenticChildren, bytes);
    } else if (scanned.tagValue) {
      let sum = taggedSums.get(scanned.tagValue);
      if (!sum) {
        sum = {
          taskId: scanned.tagValue,
          hasLiveSession: liveTaskIds.has(scanned.tagValue),
          bytes: 0,
          count: 0,
          earlierSession: emptySum(),
          parentGone: emptySum(),
          earlierAgent: emptySum(),
          earlierUnlabeled: emptySum(),
          parentGoneRepeated: emptySum(),
          parentGoneUnlabeled: emptySum(),
          detail: [],
          earlierCandidates: [],
          parentGoneCandidates: [],
        };
        taggedSums.set(scanned.tagValue, sum);
      }
      add(sum, bytes);
      const candidate = candidateOf(scanned, bytes, scanned.tagValue);
      if (candidate.predatesSession === true) {
        add(sum.earlierSession, bytes);
        sum.earlierCandidates?.push(candidate);
      } else if (candidate.linkBroken) {
        add(sum.parentGone, bytes);
        if (sum.hasLiveSession) sum.parentGoneCandidates?.push(candidate);
      }
      if (sum.detail) keepLargest(sum.detail, candidate);
    } else {
      add(result.otherSameUser, bytes);
    }
  }
  result.tagged = [...taggedSums.values()];
  return result;
}

/** Every detail row of a summed census, for one `describe` call. */
export function censusDetailTargets(summed: HostMemoryCensusResult<CensusDetailCandidate>): ScannedProcess[] {
  return summed.tagged.flatMap((tagged) => tagged.detail ?? []).map((row) => row.process);
}

/**
 * Every process a census labels, each once: the detail rows, and every
 * earlier-session and parent-gone process of a live task, which
 * `countLabeledParts` reads by label.
 */
export function censusLabelTargets(summed: HostMemoryCensusResult<CensusDetailCandidate>): ScannedProcess[] {
  const byPid = new Map<number, ScannedProcess>();
  for (const target of censusDetailTargets(summed)) byPid.set(target.pid, target);
  for (const tagged of summed.tagged) {
    for (const candidate of [...(tagged.earlierCandidates ?? []), ...(tagged.parentGoneCandidates ?? [])]) {
      byPid.set(candidate.process.pid, candidate.process);
    }
  }
  return [...byPid.values()];
}

/**
 * Whether a `labelProcess` label names an agent CLI's own process: the label
 * is one of the names (a native install's executable), or an interpreter
 * running one (`node (<npm package>)`, an npm shim's script; `python
 * (<name>.exe)`, a pip console launcher's script). Windows names ignore case,
 * so the match does too, and a script's `.exe` is dropped. Pure.
 */
export function labelIsAgent(label: string, agentProcessNames: readonly string[]): boolean {
  const lowered = label.toLowerCase();
  const names = [lowered];
  const scriptStart = lowered.lastIndexOf(' (');
  if (scriptStart > 0 && lowered.endsWith(')')) names.push(lowered.slice(scriptStart + 2, -1).replace(/\.exe$/, ''));
  return agentProcessNames.some((agentName) => names.includes(agentName.toLowerCase()));
}

/**
 * The parent-gone processes that repeat a label: for each label held by more
 * than one, every copy beyond the largest. Labels compare without case, as
 * Windows names do. Pure.
 */
function repeatedLabelSums(
  candidates: readonly CensusDetailCandidate[],
  labels: ReadonlyMap<number, string>,
): { repeated: CensusSum; unlabeled: CensusSum } {
  const repeated = emptySum();
  const unlabeled = emptySum();
  const bytesByLabel = new Map<string, number[]>();
  for (const candidate of candidates) {
    const label = labels.get(candidate.process.pid);
    if (label === undefined) {
      add(unlabeled, candidate.bytes);
      continue;
    }
    const key = label.toLowerCase();
    const sizes = bytesByLabel.get(key);
    if (sizes) sizes.push(candidate.bytes);
    else bytesByLabel.set(key, [candidate.bytes]);
  }
  for (const sizes of bytesByLabel.values()) {
    const [, ...beyondLargest] = sizes.sort((first, second) => second - first);
    for (const bytes of beyondLargest) add(repeated, bytes);
  }
  return { repeated, unlabeled };
}

/**
 * The earlier-session processes whose label is an agent CLI's own, and those
 * with no label. Pure.
 */
function agentLabelSums(
  candidates: readonly CensusDetailCandidate[],
  labels: ReadonlyMap<number, string>,
  agentProcessNames: readonly string[],
): { agent: CensusSum; unlabeled: CensusSum } {
  const agent = emptySum();
  const unlabeled = emptySum();
  for (const candidate of candidates) {
    const label = labels.get(candidate.process.pid);
    if (label === undefined) add(unlabeled, candidate.bytes);
    else if (labelIsAgent(label, agentProcessNames)) add(agent, candidate.bytes);
  }
  return { agent, unlabeled };
}

/**
 * Each tag's labeled parts: `earlierAgent` and `earlierUnlabeled` over its
 * earlier-session processes, and `parentGoneRepeated` and
 * `parentGoneUnlabeled` over its parent-gone ones. Pure.
 */
export function countLabeledParts(
  summed: HostMemoryCensusResult<CensusDetailCandidate>,
  labels: ReadonlyMap<number, string>,
  agentProcessNames: readonly string[],
): HostMemoryCensusResult<CensusDetailCandidate> {
  return {
    ...summed,
    tagged: summed.tagged.map((sum) => {
      const { agent: earlierAgent, unlabeled: earlierUnlabeled } = agentLabelSums(sum.earlierCandidates ?? [], labels, agentProcessNames);
      const { repeated: parentGoneRepeated, unlabeled: parentGoneUnlabeled } = repeatedLabelSums(sum.parentGoneCandidates ?? [], labels);
      return { ...sum, earlierAgent, earlierUnlabeled, parentGoneRepeated, parentGoneUnlabeled };
    }),
  };
}

/**
 * The census as the host answers it: each detail row labeled, its pid and
 * process dropped, and the earlier-session and parent-gone candidates left
 * behind. Pure.
 */
export function labelCensusDetail(
  summed: HostMemoryCensusResult<CensusDetailCandidate>,
  labels: ReadonlyMap<number, string>,
  unnamedLabel: string,
): HostMemoryCensusResult {
  const labeled = (rows: readonly CensusDetailCandidate[]): CensusDetail[] => rows.map((row) => ({
    label: labels.get(row.process.pid) ?? unnamedLabel,
    bytes: row.bytes,
    predatesSession: row.predatesSession,
    linkBroken: row.linkBroken,
  }));
  return {
    ...summed,
    tagged: summed.tagged.map(({
      earlierCandidates: _earlierHostOnly,
      parentGoneCandidates: _parentGoneHostOnly,
      ...sum
    }) => ({ ...sum, detail: labeled(sum.detail ?? []) })),
  };
}
