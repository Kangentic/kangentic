/**
 * The low-memory census (Sentry DESKTOP-5C, 5D, 5E, 5F, 5P): one Windows
 * install ran out of commit for two days, and nothing said whether Kangentic's
 * leftovers or the user's own programs held it. The census sorts the commit
 * charge into groups as a spell starts. If the sorting drifts, the next event
 * names the wrong holder; if a pid, a name or a task id slips into what is
 * sent, it leaves the user's machine.
 */
import { describe, expect, it } from 'vitest';
import { CENSUS_DETAIL_LIMIT, censusDetailTargets, labelCensusDetail, labelIsAgent, sumCensus, type HostMemoryCensusResult } from '../../src/main/pty/process-tag/memory-census';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { censusHostMemory } from '../../src/main/pty/process-tag/tagged-reap';
import {
  CENSUS_GROUPS,
  bucketCensus,
  bucketCensusBytes,
  bucketCensusCount,
  censusDetailLines,
  censusLine,
} from '../../src/main/diagnostics/host-memory-census';
import type { ScannedProcess, TaggedProcessReader } from '../../src/main/pty/process-tag/process-scan';

const GB = 1024 ** 3;
const MID_BOARD_TASK = 'aaaaaaaa-1111-4111-8111-111111111111';
const LIVE_TASK = 'bbbbbbbb-2222-4222-8222-222222222222';
const DONE_TASK = 'cccccccc-3333-4333-8333-333333333333';
const UNKNOWN_TASK = 'dddddddd-4444-4444-8444-444444444444';
/** Claude Code's names: its native `claude.exe`, and its npm package under `node.exe`. */
const AGENT_NAMES = ['claude', '@anthropic-ai/claude-code'];

/** A Windows process row: a creation time orders parent and child. */
function row(pid: number, ppid: number, startedAtMs: number, extra: Partial<ScannedProcess> = {}): ScannedProcess {
  return { pid, ppid, startKey: `start-${pid}`, startedAtMs, tagValue: null, ...extra };
}

/**
 * Main (10) and its pty host (11), a live PTY root (100) with an agent and a
 * dev server under it, a headless CLI run the host started outside any PTY
 * (150, with a child), a server the live task's agent detached (300), a
 * leftover of a parked task from an earlier run (400, with a child), a Done
 * task's leftover (500), an id no project knows (600), the user's browser
 * (700), a process whose commit could not be read (800) and another user's
 * (900, never opened).
 */
function processTable(): ScannedProcess[] {
  return [
    row(10, 1, 1_000, { commitBytes: 0.5 * GB }),
    row(11, 10, 1_100, { commitBytes: 0.25 * GB }),
    row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
    row(101, 100, 2_100, { tagValue: LIVE_TASK, commitBytes: 1.2 * GB }),
    row(102, 101, 2_200, { tagValue: LIVE_TASK, commitBytes: 0.3 * GB }),
    row(150, 11, 2_250, { commitBytes: 0.6 * GB }),
    row(151, 150, 2_260, { commitBytes: 0.1 * GB }),
    row(300, 1, 2_300, { tagValue: LIVE_TASK, commitBytes: 0.4 * GB }),
    row(400, 4_242, 500, { tagValue: MID_BOARD_TASK, commitBytes: 1.1 * GB }),
    row(401, 400, 600, { tagValue: MID_BOARD_TASK, commitBytes: 2 * GB }),
    row(500, 1, 700, { tagValue: DONE_TASK, commitBytes: 0.2 * GB }),
    row(600, 1, 800, { tagValue: UNKNOWN_TASK, commitBytes: 0.1 * GB }),
    row(700, 1, 900, { commitBytes: 6 * GB }),
    row(800, 1, 950, { commitBytes: null }),
    row(900, 1, 960),
  ];
}

function standingOf(taskId: string): 'mid_board' | 'terminal' | 'unknown' {
  if (taskId === MID_BOARD_TASK || taskId === LIVE_TASK) return 'mid_board';
  if (taskId === DONE_TASK) return 'terminal';
  return 'unknown';
}

describe('sumCensus', () => {
  it('sorts each process into the first group it fits', () => {
    const result = sumCensus(processTable(), {
      electronPids: new Set([10, 11]),
      liveRoots: [{ pid: 100, taskId: LIVE_TASK }],
    });

    expect(result.kangentic).toEqual({ bytes: 0.75 * GB, count: 2 });
    expect(result.livePty.count).toBe(3);
    expect(result.livePty.bytes).toBeCloseTo(1.51 * GB);
    expect(result.kangenticChildren.count).toBe(2);
    expect(result.kangenticChildren.bytes).toBeCloseTo(0.7 * GB);
    expect(result.otherSameUser).toEqual({ bytes: 6 * GB, count: 1 });
    expect(result.unmeasuredCount).toBe(1);
    const byTask = Object.fromEntries(result.tagged.map((tagged) => [tagged.taskId, tagged]));
    expect(byTask[LIVE_TASK]).toMatchObject({ hasLiveSession: true, count: 1 });
    expect(byTask[MID_BOARD_TASK]).toMatchObject({ hasLiveSession: false, bytes: 3.1 * GB, count: 2 });
    expect(byTask[DONE_TASK]).toMatchObject({ hasLiveSession: false, count: 1 });
    expect(byTask[UNKNOWN_TASK]).toMatchObject({ count: 1 });
  });

  // Windows hands a dead parent's pid on: a process created before the pid's
  // current owner is no child of it, and must not be read as live.
  it('keeps a process out of a live tree when its parent pid was reused by the live root', () => {
    const result = sumCensus(
      [row(100, 11, 5_000, { tagValue: LIVE_TASK, commitBytes: GB }), row(150, 100, 1_000, { tagValue: MID_BOARD_TASK, commitBytes: 2 * GB })],
      { electronPids: new Set(), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] },
    );

    expect(result.livePty).toEqual({ bytes: GB, count: 1 });
    expect(result.tagged).toMatchObject([{ taskId: MID_BOARD_TASK, hasLiveSession: false, bytes: 2 * GB, count: 1 }]);
    // Its parent pid now names a younger process, so no walk can follow it up.
    expect(result.tagged[0].detail).toMatchObject([{ bytes: 2 * GB, linkBroken: true, predatesSession: null }]);
  });
});

// Sentry DESKTOP-62: 4-8 GB sat beside live sessions and the sums could not say
// what it was. The detail is what tells a dev server an earlier session left
// apart from live work whose launcher exited and from an earlier agent copy.
// If it sorts a process into the wrong group, or misreads which session
// started it, the measurement that decides whether to end those processes lies.
describe('sumCensus detail', () => {
  function census(processes: ScannedProcess[], liveRoots = [{ pid: 100, taskId: LIVE_TASK }]) {
    return sumCensus(processes, { electronPids: new Set([10, 11]), liveRoots });
  }
  const pidsOf = (rows: ReadonlyArray<{ process: ScannedProcess }> | undefined) => (rows ?? []).map((detailRow) => detailRow.process.pid);

  it('keeps each tag to its own processes, outside every live tree', () => {
    const result = census(processTable());
    const byTask = Object.fromEntries(result.tagged.map((tagged) => [tagged.taskId, tagged]));

    // Not the live PTY's 100 to 102: those are live_pty, not beside the session.
    expect(pidsOf(byTask[LIVE_TASK].detail)).toEqual([300]);
    expect(pidsOf(byTask[MID_BOARD_TASK].detail)).toEqual([401, 400]);
    expect(pidsOf(byTask[DONE_TASK].detail)).toEqual([500]);
  });

  it('keeps the five largest of a group, largest first', () => {
    const sizes = [0.1, 0.9, 0.3, 0.7, 0.2, 0.8, 0.5];
    const result = census([
      ...processTable().slice(0, 3),
      ...sizes.map((size, index) => row(1_000 + index, 1, 3_000, { tagValue: LIVE_TASK, commitBytes: size * GB })),
    ]);

    const detail = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK)?.detail;
    expect(detail?.map((detailRow) => detailRow.bytes / GB)).toEqual([0.9, 0.8, 0.7, 0.5, 0.3]);
    expect(result.tagged.find((tagged) => tagged.taskId === LIVE_TASK)?.count).toBe(7);
  });

  it('marks what an earlier session of a live task started, against its newest root', () => {
    const result = census(
      [
        row(10, 1, 1_000, { commitBytes: GB }),
        row(11, 10, 1_100, { commitBytes: GB }),
        // An earlier session's root, still held, and the current one.
        row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: GB }),
        row(110, 11, 5_000, { tagValue: LIVE_TASK, commitBytes: GB }),
        // Started between the two roots: the earlier session's.
        row(301, 1, 4_000, { tagValue: LIVE_TASK, commitBytes: 2 * GB }),
        // Started after the newest root: the current session's.
        row(302, 1, 6_000, { tagValue: LIVE_TASK, commitBytes: GB }),
        // A parked task has no root to compare with.
        row(400, 1, 3_000, { tagValue: MID_BOARD_TASK, commitBytes: GB }),
      ],
      [{ pid: 100, taskId: LIVE_TASK }, { pid: 110, taskId: LIVE_TASK }],
    );
    const byTask = Object.fromEntries(result.tagged.map((tagged) => [tagged.taskId, tagged]));

    expect(byTask[LIVE_TASK].detail?.map((detailRow) => [detailRow.process.pid, detailRow.predatesSession])).toEqual([[301, true], [302, false]]);
    expect(byTask[MID_BOARD_TASK].detail?.[0].predatesSession).toBeNull();
  });

  it('says when a parent link is broken: an unlisted parent, or a pid its younger owner took', () => {
    const result = census([
      row(10, 1, 1_000, { commitBytes: GB }),
      row(20, 1, 9_000, { commitBytes: GB }),
      // A launcher that exited.
      row(500, 4_242, 2_000, { tagValue: MID_BOARD_TASK, commitBytes: 3 * GB }),
      // Its parent pid now belongs to a process started after it.
      row(501, 20, 2_100, { tagValue: MID_BOARD_TASK, commitBytes: 2 * GB }),
      // A real child of the first.
      row(502, 500, 2_200, { tagValue: MID_BOARD_TASK, commitBytes: GB }),
    ], []);

    expect(result.tagged[0].detail?.map((detailRow) => [detailRow.process.pid, detailRow.linkBroken])).toEqual([[500, true], [501, true], [502, false]]);
  });

  // DESKTOP-62 installs report 20 to 99 processes beside a live session, so the
  // five-row detail cannot say which reading holds. The flag sums must cover
  // every process in the group, and stay disjoint, or a sweep reads an earlier
  // agent's orphans as a census miscount.
  it('sums every process by earlier session and parent gone, disjoint, not just the detail rows', () => {
    const result = census(
      [
        row(10, 1, 1_000, { commitBytes: GB }),
        row(11, 10, 1_100, { commitBytes: GB }),
        // An untagged parent that is still running, so a child of it links normally.
        row(50, 0, 100, { commitBytes: 0.01 * GB }),
        // An earlier session's root and the newest one.
        row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: GB }),
        row(110, 11, 5_000, { tagValue: LIVE_TASK, commitBytes: GB }),
        // The five largest: this session's, linked. They fill the detail.
        ...[1_001, 1_002, 1_003, 1_004, 1_005].map((pid) => row(pid, 50, 6_000, { tagValue: LIVE_TASK, commitBytes: GB })),
        // Earlier session, linked.
        row(2_001, 50, 3_000, { tagValue: LIVE_TASK, commitBytes: 0.1 * GB }),
        // Earlier session whose launcher exited: earlier only, never parent gone.
        row(2_002, 4_242, 3_500, { tagValue: LIVE_TASK, commitBytes: 0.2 * GB }),
        // This session, launcher exited.
        row(3_001, 4_242, 7_000, { tagValue: LIVE_TASK, commitBytes: 0.3 * GB }),
        // No creation time, launcher exited: never earlier, so parent gone.
        row(3_002, 4_242, 0, { tagValue: LIVE_TASK, commitBytes: 0.05 * GB, startedAtMs: null }),
        // This session, linked.
        row(4_001, 50, 6_500, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
      ],
      [{ pid: 100, taskId: LIVE_TASK }, { pid: 110, taskId: LIVE_TASK }],
    );
    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);

    expect(live?.count).toBe(10);
    expect(live?.detail).toHaveLength(CENSUS_DETAIL_LIMIT);
    expect(live?.earlierSession.count).toBe(2);
    expect(live?.earlierSession.bytes).toBeCloseTo(0.3 * GB);
    expect(live?.parentGone.count).toBe(2);
    expect(live?.parentGone.bytes).toBeCloseTo(0.35 * GB);
  });
});

describe('labelCensusDetail', () => {
  it('answers each detail row by its label and drops its pid and process', () => {
    const summed = sumCensus(processTable(), { electronPids: new Set([10, 11]), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] });
    const labels = new Map([[401, 'node vite']]);

    const answered = labelCensusDetail(summed, labels, 'process');

    const midBoard = answered.tagged.find((tagged) => tagged.taskId === MID_BOARD_TASK);
    expect(midBoard?.detail).toEqual([
      { label: 'node vite', bytes: 2 * GB, predatesSession: null, linkBroken: false },
      { label: 'process', bytes: 1.1 * GB, predatesSession: null, linkBroken: true },
    ]);
    expect(JSON.stringify(answered)).not.toMatch(/"(pid|ppid|startKey|process)":/);
    // Tagged rows only: the Windows reader names no untagged process (Kangentic's children, the browser).
    expect(censusDetailTargets(summed).map((target) => target.pid).sort((first, second) => first - second)).toEqual([300, 400, 401, 500, 600]);
  });
});

describe('censusDetailLines', () => {
  it('names each tag by its group and a short task id, in group order, never a pid or a full task id', () => {
    const summed = sumCensus(processTable(), { electronPids: new Set([10, 11]), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] });
    const answered = labelCensusDetail(summed, new Map([[300, 'node server.js'], [401, 'node vite']]), 'process');

    const lines = censusDetailLines(answered, standingOf);

    expect(lines).toEqual([
      `mid_board_beside_session task ${LIVE_TASK.slice(0, 8)} (410 MB in 1): node server.js (410 MB, this session, parent gone)`,
      `mid_board_no_session task ${MID_BOARD_TASK.slice(0, 8)} (3174 MB in 2): node vite (2048 MB), process (1126 MB, parent gone)`,
      `terminal_task task ${DONE_TASK.slice(0, 8)} (205 MB in 1): process (205 MB, parent gone)`,
      `unknown_tag task ${UNKNOWN_TASK.slice(0, 8)} (102 MB in 1): process (102 MB, parent gone)`,
    ]);
    const text = lines.join('\n');
    for (const forbidden of [MID_BOARD_TASK, LIVE_TASK, DONE_TASK, UNKNOWN_TASK, '401', '700']) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe('bucketCensus', () => {
  function census(): HostMemoryCensusResult {
    return sumCensus(processTable(), { electronPids: new Set([10, 11]), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] });
  }

  it('classifies each tag, sends buckets only, and carries no pid, name or task id', () => {
    const tags = bucketCensus(census(), standingOf);

    expect(tags).toMatchObject({
      census: 'ok',
      kangentic_gb: '0.5-1',
      kangentic_count: '1-4',
      live_pty_gb: '1-2',
      live_pty_count: '1-4',
      kangentic_children_gb: '0.5-1',
      kangentic_children_count: '1-4',
      mid_board_beside_session_gb: '<0.5',
      mid_board_no_session_gb: '2-4',
      mid_board_no_session_count: '1-4',
      terminal_task_gb: '<0.5',
      unknown_tag_gb: '<0.5',
      other_same_user_gb: '4-8',
      unmeasured_count: '1-4',
      // 300 is the live task's own server, started this session, its launcher gone.
      mid_board_beside_session_earlier_session_gb: '0',
      mid_board_beside_session_earlier_session_count: '0',
      mid_board_beside_session_earlier_agent_gb: '0',
      mid_board_beside_session_earlier_agent_count: '0',
      mid_board_beside_session_earlier_unlabeled_gb: '0',
      mid_board_beside_session_earlier_unlabeled_count: '0',
      mid_board_beside_session_parent_gone_gb: '<0.5',
      mid_board_beside_session_parent_gone_count: '1-4',
      // The pure sum labels nothing: the host fills these.
      mid_board_beside_session_parent_gone_repeated_gb: '0',
      mid_board_beside_session_parent_gone_repeated_count: '0',
      mid_board_beside_session_parent_gone_unlabeled_gb: '0',
      mid_board_beside_session_parent_gone_unlabeled_count: '0',
    });
    // The split is mid_board_beside_session's alone: no other group gains a key.
    expect(Object.keys(tags).sort()).toEqual([
      'census',
      ...CENSUS_GROUPS.flatMap((group) => [`${group}_gb`, `${group}_count`]),
      'mid_board_beside_session_earlier_session_gb',
      'mid_board_beside_session_earlier_session_count',
      'mid_board_beside_session_earlier_agent_gb',
      'mid_board_beside_session_earlier_agent_count',
      'mid_board_beside_session_earlier_unlabeled_gb',
      'mid_board_beside_session_earlier_unlabeled_count',
      'mid_board_beside_session_parent_gone_gb',
      'mid_board_beside_session_parent_gone_count',
      'mid_board_beside_session_parent_gone_repeated_gb',
      'mid_board_beside_session_parent_gone_repeated_count',
      'mid_board_beside_session_parent_gone_unlabeled_gb',
      'mid_board_beside_session_parent_gone_unlabeled_count',
      'unmeasured_count',
    ].sort());
    const sent = JSON.stringify(tags);
    for (const forbidden of [MID_BOARD_TASK, LIVE_TASK, DONE_TASK, UNKNOWN_TASK, '"401"', '"700"']) {
      expect(sent).not.toContain(forbidden);
    }
    expect(sent).not.toMatch(/\d{3,}/);
  });

  it('logs one line of the same buckets, which names every group and nothing more', () => {
    const line = censusLine(bucketCensus(census(), standingOf));

    expect(line).toMatch(/^ok, kangentic 0\.5-1 GB \(1-4\), live_pty 1-2 GB \(1-4\), kangentic_children 0\.5-1 GB \(1-4\), /);
    for (const group of CENSUS_GROUPS) expect(line).toContain(`${group} `);
    expect(line).toContain('mid_board_beside_session <0.5 GB (1-4), earlier_session 0 GB (0), earlier_agent 0 GB (0), earlier_unlabeled 0 GB (0), parent_gone <0.5 GB (1-4), parent_gone_repeated 0 GB (0), parent_gone_unlabeled 0 GB (0), mid_board_no_session ');
    expect(line).not.toContain(MID_BOARD_TASK);
  });

  it('leaves the split at zero when only a parked or a Done task holds flagged processes', () => {
    const withoutBesideSession = processTable().filter((processRow) => processRow.pid !== 300);
    const summed = sumCensus(withoutBesideSession, { electronPids: new Set([10, 11]), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] });
    // The parked task's 400 and the Done task's 500 have lost their parents.
    expect(summed.tagged.find((tagged) => tagged.taskId === MID_BOARD_TASK)?.parentGone.count).toBe(1);
    expect(summed.tagged.find((tagged) => tagged.taskId === DONE_TASK)?.parentGone.count).toBe(1);

    const tags = bucketCensus(summed, standingOf);

    expect(tags).toMatchObject({
      mid_board_beside_session_earlier_session_gb: '0',
      mid_board_beside_session_earlier_session_count: '0',
      mid_board_beside_session_earlier_agent_gb: '0',
      mid_board_beside_session_earlier_agent_count: '0',
      mid_board_beside_session_earlier_unlabeled_gb: '0',
      mid_board_beside_session_earlier_unlabeled_count: '0',
      mid_board_beside_session_parent_gone_gb: '0',
      mid_board_beside_session_parent_gone_count: '0',
      mid_board_beside_session_parent_gone_repeated_gb: '0',
      mid_board_beside_session_parent_gone_repeated_count: '0',
      mid_board_beside_session_parent_gone_unlabeled_gb: '0',
      mid_board_beside_session_parent_gone_unlabeled_count: '0',
    });
  });

  // A regression here loses the DESKTOP-62 reading: how much of the beside-session
  // memory is earlier agent copies versus this session's orphaned work. Each live
  // task's sums must add up, and no other group's sums may leak in.
  it('adds every live task\'s earlier and parent-gone sums into the split, and no other group\'s', () => {
    const none = { bytes: 0, count: 0 };
    const result: HostMemoryCensusResult = {
      supported: true,
      failed: false,
      kangentic: none,
      livePty: none,
      kangenticChildren: none,
      tagged: [
        // Each alone buckets lower than the pair: 1.5 GB is '1-2', 3 GB is '2-4'; 3 is '1-4', 6 is '5-19'.
        { taskId: LIVE_TASK, hasLiveSession: true, bytes: 3 * GB, count: 6, earlierSession: { bytes: 1.5 * GB, count: 3 }, parentGone: { bytes: 1.5 * GB, count: 3 }, earlierAgent: { bytes: 0.75 * GB, count: 3 }, earlierUnlabeled: { bytes: 0.3 * GB, count: 1 }, parentGoneRepeated: { bytes: 1.2 * GB, count: 2 }, parentGoneUnlabeled: { bytes: 0.1 * GB, count: 1 } },
        { taskId: MID_BOARD_TASK, hasLiveSession: true, bytes: 3 * GB, count: 6, earlierSession: { bytes: 1.5 * GB, count: 3 }, parentGone: { bytes: 1.5 * GB, count: 3 }, earlierAgent: { bytes: 0.75 * GB, count: 3 }, earlierUnlabeled: { bytes: 0.3 * GB, count: 1 }, parentGoneRepeated: { bytes: 1.2 * GB, count: 2 }, parentGoneUnlabeled: { bytes: 0.1 * GB, count: 1 } },
        // Another group's sums, large enough to change a bucket if they leaked in.
        { taskId: DONE_TASK, hasLiveSession: true, bytes: 40 * GB, count: 200, earlierSession: { bytes: 40 * GB, count: 200 }, parentGone: { bytes: 40 * GB, count: 200 }, earlierAgent: { bytes: 40 * GB, count: 200 }, earlierUnlabeled: { bytes: 40 * GB, count: 200 }, parentGoneRepeated: { bytes: 40 * GB, count: 200 }, parentGoneUnlabeled: { bytes: 40 * GB, count: 200 } },
        { taskId: UNKNOWN_TASK, hasLiveSession: false, bytes: 40 * GB, count: 200, earlierSession: { bytes: 40 * GB, count: 200 }, parentGone: { bytes: 40 * GB, count: 200 }, earlierAgent: { bytes: 40 * GB, count: 200 }, earlierUnlabeled: { bytes: 40 * GB, count: 200 }, parentGoneRepeated: { bytes: 40 * GB, count: 200 }, parentGoneUnlabeled: { bytes: 40 * GB, count: 200 } },
      ],
      otherSameUser: none,
      unmeasuredCount: 0,
    };

    expect(bucketCensus(result, standingOf)).toMatchObject({
      mid_board_beside_session_gb: '4-8',
      mid_board_beside_session_count: '5-19',
      mid_board_beside_session_earlier_session_gb: '2-4',
      mid_board_beside_session_earlier_session_count: '5-19',
      // 0.75 GB alone is '0.5-1'; the pair is '1-2'.
      mid_board_beside_session_earlier_agent_gb: '1-2',
      mid_board_beside_session_earlier_agent_count: '5-19',
      // Unlike the agent sums, so neither tag can stand in for the other. 0.3 GB alone is '<0.5'; the pair is '0.5-1'.
      mid_board_beside_session_earlier_unlabeled_gb: '0.5-1',
      mid_board_beside_session_earlier_unlabeled_count: '1-4',
      mid_board_beside_session_parent_gone_gb: '2-4',
      mid_board_beside_session_parent_gone_count: '5-19',
      // 1.2 GB alone is '1-2'; the pair is '2-4'.
      mid_board_beside_session_parent_gone_repeated_gb: '2-4',
      mid_board_beside_session_parent_gone_repeated_count: '1-4',
      // Unlike the repeat sums, so neither tag can stand in for the other.
      mid_board_beside_session_parent_gone_unlabeled_gb: '<0.5',
      mid_board_beside_session_parent_gone_unlabeled_count: '1-4',
    });
  });

  it('says a failed census failed, with every group empty', () => {
    const failed: HostMemoryCensusResult = {
      supported: true,
      failed: true,
      kangentic: { bytes: 0, count: 0 },
      livePty: { bytes: 0, count: 0 },
      kangenticChildren: { bytes: 0, count: 0 },
      tagged: [],
      otherSameUser: { bytes: 0, count: 0 },
      unmeasuredCount: 0,
    };
    const tags = bucketCensus(failed, standingOf);
    expect(tags.census).toBe('failed');
    expect(tags.other_same_user_gb).toBe('0');
  });

  it.each([
    [0, '0'], [0.49 * GB, '<0.5'], [0.5 * GB, '0.5-1'], [1.5 * GB, '1-2'], [3 * GB, '2-4'],
    [7.9 * GB, '4-8'], [8 * GB, '8-16'], [20 * GB, '16-32'], [32 * GB, '32+'],
  ] as const)('buckets %d bytes as %s', (bytes, bucket) => {
    expect(bucketCensusBytes(bytes)).toBe(bucket);
  });

  it.each([[0, '0'], [1, '1-4'], [5, '5-19'], [20, '20-99'], [100, '100+']] as const)('buckets a count of %d as %s', (count, bucket) => {
    expect(bucketCensusCount(count)).toBe(bucket);
  });
});

describe('censusHostMemory in the host', () => {
  // censusHostMemory adds this test worker's real pid to the Electron pids. The
  // fixture pids are shifted far above any real pid so a worker can never collide
  // with one and pull a fixture row into the kangentic group.
  const PID_SHIFT = 100_000_000;
  function shiftedTable(): ScannedProcess[] {
    return processTable().map((processRow) => ({ ...processRow, pid: processRow.pid + PID_SHIFT, ppid: processRow.ppid + PID_SHIFT }));
  }

  function readerOver(processes: ScannedProcess[], seen: Array<{ readCommit?: boolean } | undefined>): TaggedProcessReader {
    return {
      scan: async (options) => {
        seen.push(options);
        return { processes, unreadableCount: 0 };
      },
      kill: async () => false,
      describe: async () => new Map(),
    };
  }

  it('scans with readCommit on Windows and sums the table', async () => {
    const seen: Array<{ readCommit?: boolean } | undefined> = [];
    const result = await censusHostMemory({ electronPids: [10 + PID_SHIFT, 11 + PID_SHIFT], agentProcessNames: AGENT_NAMES }, {
      reader: readerOver(shiftedTable(), seen),
      liveRootPids: () => [100 + PID_SHIFT],
      liveRoots: () => [{ pid: 100 + PID_SHIFT, taskId: LIVE_TASK }],
      platform: 'win32',
    });

    expect(seen).toEqual([{ readCommit: true }]);
    expect(result.supported).toBe(true);
    expect(result.failed).toBe(false);
    expect(result.otherSameUser.bytes).toBe(6 * GB);
    expect(result.kangentic.count).toBe(2);
  });

  it('describes no untagged or live-tree process, and answers the detail labels with no pid', async () => {
    const described: number[] = [];
    const reader: TaggedProcessReader = {
      ...readerOver(shiftedTable(), []),
      describe: async (targets) => {
        described.push(...targets.map((target) => target.pid - PID_SHIFT));
        return new Map(targets.map((target) => [target.pid, `label-${target.pid - PID_SHIFT}`]));
      },
    };
    const result = await censusHostMemory({ electronPids: [10 + PID_SHIFT, 11 + PID_SHIFT], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [100 + PID_SHIFT],
      liveRoots: () => [{ pid: 100 + PID_SHIFT, taskId: LIVE_TASK }],
      platform: 'win32',
    });

    // Never Kangentic's own processes or what runs under a live PTY.
    expect(described.sort((first, second) => first - second)).toEqual([300, 400, 401, 500, 600]);
    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
    expect(live?.detail).toEqual([
      { label: 'label-300', bytes: 0.4 * GB, predatesSession: false, linkBroken: true },
    ]);
    // The flag sums ride the host's answer, not only the pure sum.
    expect(live?.parentGone).toEqual({ bytes: 0.4 * GB, count: 1 });
    expect(live?.earlierSession).toEqual({ bytes: 0, count: 0 });
    const answered = JSON.stringify(result);
    // Every shifted pid reads 1000000xx.
    expect(answered).not.toContain('1000000');
    expect(answered).not.toMatch(/"(pid|startKey|process)":/);
  });

  // Sentry DESKTOP-62: 20 to 99 processes an earlier session started sat beside
  // a live one. An earlier agent copy is a candidate to end; a dev server that
  // session started is kept by decision. If the two land in the same sum, the
  // decision to end processes rests on a count that cannot tell them apart. An
  // agent installed through npm is `node.exe` like the dev server, so only the
  // label tells them apart.
  it('counts an earlier session\'s agent apart from the dev server it started, by label', async () => {
    const shift = (pid: number) => pid + PID_SHIFT;
    const labelsByPid = new Map([
      [201, 'node (@anthropic-ai/claude-code)'],
      [202, 'claude'],
      [203, 'node (vite)'],
      [204, 'node (claude-helper)'],
      // 205 cannot be labeled: it counts as no agent.
      [301, 'node (@anthropic-ai/claude-code)'],
      [302, 'claude'],
    ].map(([pid, label]) => [shift(pid as number), label as string]));
    const table = [
      row(10, 1, 1_000, { commitBytes: GB }),
      row(11, 10, 1_100, { commitBytes: GB }),
      // An untagged parent still running, so a child of it links normally.
      row(50, 0, 100, { commitBytes: 0.01 * GB }),
      // The live session's root.
      row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
      // The earlier session: its npm-installed agent and a native one, both orphaned...
      row(201, 4_242, 1_500, { tagValue: LIVE_TASK, commitBytes: 0.6 * GB }),
      row(202, 4_242, 1_400, { tagValue: LIVE_TASK, commitBytes: 0.3 * GB }),
      // ...and what its agent started: a dev server, a look-alike name, an unreadable one.
      row(203, 201, 1_600, { tagValue: LIVE_TASK, commitBytes: 1.5 * GB }),
      row(204, 201, 1_700, { tagValue: LIVE_TASK, commitBytes: 0.2 * GB }),
      row(205, 201, 1_650, { tagValue: LIVE_TASK, commitBytes: 0.1 * GB }),
      // This session's work outside its tree: an agent whose launcher exited, and a linked one.
      row(301, 4_242, 2_500, { tagValue: LIVE_TASK, commitBytes: 0.4 * GB }),
      row(302, 50, 2_600, { tagValue: LIVE_TASK, commitBytes: 0.05 * GB }),
    ].map((processRow) => ({ ...processRow, pid: shift(processRow.pid), ppid: shift(processRow.ppid) }));
    const reader: TaggedProcessReader = {
      ...readerOver(table, []),
      describe: async (targets) => new Map(targets.flatMap((target) => {
        const label = labelsByPid.get(target.pid);
        return label === undefined ? [] : [[target.pid, label] as const];
      })),
    };

    const result = await censusHostMemory({ electronPids: [shift(10), shift(11)], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [shift(100)],
      liveRoots: () => [{ pid: shift(100), taskId: LIVE_TASK }],
      platform: 'win32',
    });

    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
    expect(live?.earlierSession.count).toBe(5);
    expect(live?.earlierSession.bytes).toBeCloseTo(2.7 * GB);
    // 201 and 202 only: never the dev server, the look-alike, the unlabeled one, or this session's agent.
    expect(live?.earlierAgent.count).toBe(2);
    expect(live?.earlierAgent.bytes).toBeCloseTo(0.9 * GB);
    expect(bucketCensus(result, standingOf)).toMatchObject({
      mid_board_beside_session_earlier_session_gb: '2-4',
      mid_board_beside_session_earlier_session_count: '5-19',
      mid_board_beside_session_earlier_agent_gb: '0.5-1',
      mid_board_beside_session_earlier_agent_count: '1-4',
    });
    // The processes labeled for the count stay in the host: no pid, no candidate list.
    const answered = JSON.stringify(result);
    expect(answered).not.toContain('earlierCandidates');
    expect(answered).not.toMatch(/"(pid|startKey|process)":/);
    // The other labels the count read stay in the host: only the five largest are answered.
    expect(live?.detail).toHaveLength(CENSUS_DETAIL_LIMIT);
  });

  // Sentry DESKTOP-62 on 0.69.0: 0.5-4 GB and up to 99 processes of a live
  // session's own work had lost their launcher, and nothing said whether that
  // was one stack or the same dev server started again and again. If a repeat
  // and a single process land in the same sum, a pile-up reads as ordinary work;
  // if an unlabeled process reads as unrepeated, an unknown reads as none.
  it('splits a live task\'s parent-gone processes into repeated labels, unrepeated ones and unlabeled ones', async () => {
    const shift = (pid: number) => pid + PID_SHIFT;
    const labelsByPid = new Map([
      [401, 'node (vite)'],
      // The same label in another case: Windows names ignore case.
      [402, 'NODE (Vite)'],
      [403, 'node (vite)'],
      [404, 'node (next)'],
      // 405 cannot be labeled.
    ].map(([pid, label]) => [shift(pid as number), label as string]));
    const described: number[] = [];
    const table = [
      row(10, 1, 1_000, { commitBytes: GB }),
      row(11, 10, 1_100, { commitBytes: GB }),
      // An untagged parent still running, so a child of it links normally.
      row(50, 0, 100, { commitBytes: 0.01 * GB }),
      row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
      // This session's work whose launcher exited.
      row(401, 4_242, 3_000, { tagValue: LIVE_TASK, commitBytes: 1.5 * GB }),
      row(402, 4_242, 3_100, { tagValue: LIVE_TASK, commitBytes: 0.75 * GB }),
      row(403, 4_242, 3_200, { tagValue: LIVE_TASK, commitBytes: 0.5 * GB }),
      row(404, 4_242, 3_300, { tagValue: LIVE_TASK, commitBytes: 0.3 * GB }),
      row(405, 4_242, 3_400, { tagValue: LIVE_TASK, commitBytes: 0.2 * GB }),
      // A parked task: five linked processes fill its detail, and its small
      // link-broken one is no detail row, so nothing reads its command line.
      ...[501, 502, 503, 504, 505].map((pid) => row(pid, 50, 1_500, { tagValue: MID_BOARD_TASK, commitBytes: GB })),
      row(506, 4_242, 1_600, { tagValue: MID_BOARD_TASK, commitBytes: 0.01 * GB }),
    ].map((processRow) => ({ ...processRow, pid: shift(processRow.pid), ppid: shift(processRow.ppid) }));
    const reader: TaggedProcessReader = {
      ...readerOver(table, []),
      describe: async (targets) => {
        described.push(...targets.map((target) => target.pid - PID_SHIFT));
        return new Map(targets.flatMap((target) => {
          const label = labelsByPid.get(target.pid);
          return label === undefined ? [] : [[target.pid, label] as const];
        }));
      },
    };

    const result = await censusHostMemory({ electronPids: [shift(10), shift(11)], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [shift(100)],
      liveRoots: () => [{ pid: shift(100), taskId: LIVE_TASK }],
      platform: 'win32',
    });

    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
    expect(live?.parentGone.count).toBe(5);
    // 402 and 403: every copy of a label beyond its largest (401). Never 404, which is alone, or 405.
    expect(live?.parentGoneRepeated).toEqual({ bytes: 1.25 * GB, count: 2 });
    expect(live?.parentGoneUnlabeled).toEqual({ bytes: 0.2 * GB, count: 1 });
    const parked = result.tagged.find((tagged) => tagged.taskId === MID_BOARD_TASK);
    expect(parked?.parentGone.count).toBe(1);
    expect(parked?.parentGoneRepeated).toEqual({ bytes: 0, count: 0 });
    expect(described).not.toContain(506);
    expect(bucketCensus(result, standingOf)).toMatchObject({
      mid_board_beside_session_parent_gone_gb: '2-4',
      mid_board_beside_session_parent_gone_count: '5-19',
      mid_board_beside_session_parent_gone_repeated_gb: '1-2',
      mid_board_beside_session_parent_gone_repeated_count: '1-4',
      mid_board_beside_session_parent_gone_unlabeled_gb: '<0.5',
      mid_board_beside_session_parent_gone_unlabeled_count: '1-4',
    });
    // The candidate list read for the count stays in the host.
    const answered = JSON.stringify(result);
    expect(answered).not.toContain('parentGoneCandidates');
    expect(answered).not.toMatch(/"(pid|startKey|process)":/);
  });

  // If this goes, a pile-up whose biggest copy started last is over-counted: the
  // largest copy is the one stack that belongs, so the user is told a normal
  // dev server is a leak, and the repeated figure stops meaning "extra copies".
  it('keeps the largest copy of a repeated label out of the repeated sum when it arrives after a smaller one', async () => {
    const shift = (pid: number) => pid + PID_SHIFT;
    const table = [
      row(10, 1, 1_000, { commitBytes: GB }),
      row(11, 10, 1_100, { commitBytes: GB }),
      row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
      // The same label three times, the largest in the middle of the table.
      row(601, 4_242, 3_000, { tagValue: LIVE_TASK, commitBytes: 0.5 * GB }),
      row(602, 4_242, 3_100, { tagValue: LIVE_TASK, commitBytes: 1.5 * GB }),
      row(603, 4_242, 3_200, { tagValue: LIVE_TASK, commitBytes: 0.25 * GB }),
    ].map((processRow) => ({ ...processRow, pid: shift(processRow.pid), ppid: shift(processRow.ppid) }));
    const reader: TaggedProcessReader = {
      ...readerOver(table, []),
      describe: async (targets) => new Map(targets.map((target) => [target.pid, 'node (vite)'] as const)),
    };

    const result = await censusHostMemory({ electronPids: [shift(10), shift(11)], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [shift(100)],
      liveRoots: () => [{ pid: shift(100), taskId: LIVE_TASK }],
      platform: 'win32',
    });

    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
    expect(live?.parentGone.count).toBe(3);
    // 601 and 603 only: 602 is the largest, whatever its place in the table.
    expect(live?.parentGoneRepeated.count).toBe(2);
    expect(live?.parentGoneRepeated.bytes).toBeCloseTo(0.75 * GB);
    expect(live?.parentGoneUnlabeled).toEqual({ bytes: 0, count: 0 });
  });

  // If this goes, a process whose label could not be read looks like no repeat at
  // all, or the whole census fails and the user loses every other figure with it.
  it('puts every parent-gone process in the unlabeled sum when describe throws, and the census still stands', async () => {
    const shift = (pid: number) => pid + PID_SHIFT;
    const table = [
      row(10, 1, 1_000, { commitBytes: GB }),
      row(11, 10, 1_100, { commitBytes: GB }),
      row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
      row(701, 4_242, 3_000, { tagValue: LIVE_TASK, commitBytes: 1.5 * GB }),
      row(702, 4_242, 3_100, { tagValue: LIVE_TASK, commitBytes: 0.5 * GB }),
      row(703, 4_242, 3_200, { tagValue: LIVE_TASK, commitBytes: 0.25 * GB }),
    ].map((processRow) => ({ ...processRow, pid: shift(processRow.pid), ppid: shift(processRow.ppid) }));
    const reader: TaggedProcessReader = {
      ...readerOver(table, []),
      describe: async () => {
        throw new Error('describe failed');
      },
    };

    const result = await censusHostMemory({ electronPids: [shift(10), shift(11)], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [shift(100)],
      liveRoots: () => [{ pid: shift(100), taskId: LIVE_TASK }],
      platform: 'win32',
    });

    expect(result.failed).toBe(false);
    const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
    expect(live?.parentGone.count).toBe(3);
    expect(live?.parentGoneRepeated).toEqual({ bytes: 0, count: 0 });
    expect(live?.parentGoneUnlabeled.count).toBe(3);
    expect(live?.parentGoneUnlabeled.bytes).toBeCloseTo(2.25 * GB);
  });

  it.each([
    ['claude', true],
    ['node (@anthropic-ai/claude-code)', true],
    ['@anthropic-ai/claude-code', true],
    ['node (claude-helper)', false],
    ['claude-helper', false],
    ['node', false],
    ['node (vite)', false],
  ] as const)('reads the label %s as an agent: %s', (label, isAgent) => {
    expect(labelIsAgent(label, AGENT_NAMES)).toBe(isAgent);
  });

  // Claude Code on Windows is what the DESKTOP-62 installs run. If its adapter
  // stopped declaring both forms, the count would read zero and back the wrong decision.
  it('takes Claude Code\'s native and npm names from the real adapter registry', () => {
    expect(agentRegistry.agentProcessNames()).toEqual(expect.arrayContaining(AGENT_NAMES));
  });

  it('answers unsupported off Windows without scanning', async () => {
    const seen: Array<{ readCommit?: boolean } | undefined> = [];
    const result = await censusHostMemory({ electronPids: [], agentProcessNames: AGENT_NAMES }, { reader: readerOver([], seen), liveRootPids: () => [], platform: 'linux' });

    expect(result.supported).toBe(false);
    expect(seen).toEqual([]);
  });

  it('answers failed, and relays a fixed code, when the scan throws', async () => {
    const relayed: string[] = [];
    const reader: TaggedProcessReader = { scan: async () => { throw new Error('snapshot failed'); }, kill: async () => false, describe: async () => new Map() };
    const result = await censusHostMemory({ electronPids: [], agentProcessNames: AGENT_NAMES }, {
      reader,
      liveRootPids: () => [],
      platform: 'win32',
      handledErrors: { report: (code) => { relayed.push(code); } },
    });

    expect(result.failed).toBe(true);
    expect(relayed).toEqual(['host_memory_census']);
  });
});
