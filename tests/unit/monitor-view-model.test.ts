import { describe, it, expect } from 'vitest';
import {
  applyProjectScope,
  bucketOf,
  filterRows,
  groupRows,
  isLiveBucket,
  monitorActivityMark,
  monitorActivitySortValue,
  monitorLineInput,
  monitorSlotKind,
  sortRows,
  summarize,
  toRenderUnits,
  BUCKET_ORDER,
} from '../../src/renderer/components/monitor/monitor-view-model';
import { activityLine } from '../../src/renderer/components/board/activity-line';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { MonitorSessionRow, MonitorView } from '../../src/shared/types';
import { stripMarkdown } from '../../src/renderer/utils/strip-markdown';

/**
 * The monitor's whole decision surface (bucketing, filtering, sorting, grouping,
 * and the chunking that feeds one virtualizer) is pure, so it is pinned here
 * rather than through the DOM. The UI spec covers what the user can reach; these
 * cover the branches it cannot.
 */

function makeRow(overrides: Partial<MonitorSessionRow> = {}): MonitorSessionRow {
  return {
    sessionId: 'session-1',
    projectId: 'project-1',
    projectName: 'kangentic',
    taskId: 'task-1',
    taskTitle: 'Fix PTY capture race',
    outputPeek: ['npm run typecheck', 'no errors'],
    displayId: 142,
    columnName: 'Tests',
    commandTerminalBranch: null,
    labels: [],
    prUrl: null,
    prNumber: null,
    prState: null,
    agentName: 'claude',
    modelDisplayName: 'Opus 5',
    effort: 'xhigh',
    permissionMode: 'plan',
    startedAt: '2026-01-01T00:00:00.000Z',
    exitedAt: null,
    status: 'running',
    activity: 'thinking',
    activityReason: null,
    lastEvent: null,
    contextPercent: null,
    isolated: false,
    isCommandTerminal: false,
    ...overrides,
  };
}

const VIEW: MonitorView = DEFAULT_CONFIG.monitor;

describe('bucketOf', () => {
  it('buckets a running session by whether it needs the user', () => {
    expect(bucketOf(makeRow({ status: 'running', activity: 'thinking' }))).toBe('working');
    expect(bucketOf(makeRow({ status: 'running', activity: 'idle' }))).toBe('needs-you');
  });

  it('treats permission like idle, not like working', () => {
    // The exact bug the shared classifier exists to prevent: a permission-blocked
    // agent is waiting on the user, not working.
    expect(bucketOf(makeRow({ status: 'running', activity: 'permission' }))).toBe('needs-you');
  });

  it('buckets by status ahead of activity for non-running sessions', () => {
    // A suspended session can still carry a stale 'thinking' activity; status wins.
    expect(bucketOf(makeRow({ status: 'suspended', activity: 'thinking' }))).toBe('idle');
    expect(bucketOf(makeRow({ status: 'queued', activity: 'thinking' }))).toBe('idle');
    expect(bucketOf(makeRow({ status: 'exited', activity: 'thinking' }))).toBe('finished');
  });

  it('treats a running session with no reported activity as working', () => {
    expect(bucketOf(makeRow({ status: 'running', activity: null }))).toBe('working');
  });
});

// The Monitor draws the board card's own marks and names each wait (#452): a
// question, an approval and a finished turn are told apart on the cards and the
// list, while the summary tiles keep one count for all three.
describe('monitorActivityMark', () => {
  it('draws each wait\'s own mark for a task agent', () => {
    expect(monitorActivityMark(makeRow({ activity: 'idle', activityReason: { kind: 'idle', since: 1 } }), true)).toBe('agent-idle');
    expect(monitorActivityMark(makeRow({ activity: 'permission', activityReason: { kind: 'permission', since: 1, waitKind: 'question' } }), true)).toBe('agent-question');
    expect(monitorActivityMark(makeRow({ activity: 'permission', activityReason: { kind: 'permission', since: 1, waitKind: 'approval' } }), true)).toBe('agent-approval');
    expect(monitorActivityMark(makeRow({ activity: 'permission', activityReason: { kind: 'permission', since: 1 } }), true)).toBe('agent-question');
    expect(monitorActivityMark(makeRow({ activity: 'thinking' }), false)).toBe('agent-working');
  });

  it('keeps the terminal chip for a Command Terminal, which has no wait marks', () => {
    const terminalRow = makeRow({ isCommandTerminal: true, activity: 'permission', activityReason: { kind: 'permission', since: 1, waitKind: 'question' } });
    expect(monitorActivityMark(terminalRow, true)).toBe('terminal-idle');
  });

  it('never draws the working ring for a row the caller drew as waiting', () => {
    expect(monitorActivityMark(makeRow({ activity: null }), true)).toBe('agent-idle');
  });
});

// The bucket and the Activity column read an agent ending its own call the same
// way, so a row's section, its card glyph and its Activity cell never disagree.
describe('bucketOf agrees with the Activity column', () => {
  it('buckets an agent ending its own call as working, and a plain idle as waiting', () => {
    const since = Date.UTC(2026, 11, 9, 12, 0, 0);
    const ending = makeRow({ activity: 'idle', activityReason: { kind: 'idle', since, inOwnCall: true } });
    const waiting = makeRow({ activity: 'idle', activityReason: { kind: 'idle', since } });
    expect(bucketOf(ending)).toBe('working');
    expect(bucketOf(waiting)).toBe('needs-you');
    expect(activityLine(monitorLineInput(ending, null, false), since).state).toBe('working');
    expect(activityLine(monitorLineInput(waiting, null, false), since).state).toBe('needs-you');
  });
});

// The Activity column sorts by state, not by its words: waits first with the
// oldest on top, then working, paused, queued and finished.
describe('monitorActivitySortValue', () => {
  it('orders by state, and within the waits by how long each has waited', () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const oldWait = makeRow({ sessionId: 'old', activity: 'permission', activityReason: { kind: 'permission', since: now - 8 * 3_600_000 } });
    const newWait = makeRow({ sessionId: 'new', activity: 'idle', activityReason: { kind: 'idle', since: now - 60_000 } });
    const working = makeRow({ sessionId: 'working', activity: 'thinking' });
    const paused = makeRow({ sessionId: 'paused', status: 'suspended' });
    const queued = makeRow({ sessionId: 'queued', status: 'queued' });
    const finished = makeRow({ sessionId: 'finished', status: 'exited', exitedAt: '2026-12-09T11:00:00.000Z' });
    const ordered = [finished, working, queued, newWait, paused, oldWait]
      .sort((left, right) => monitorActivitySortValue(left) - monitorActivitySortValue(right))
      .map((row) => row.sessionId);
    expect(ordered).toEqual(['old', 'new', 'working', 'paused', 'queued', 'finished']);
  });
});

describe('isLiveBucket', () => {
  it('counts an agent waiting on the user as live, and nothing parked', () => {
    // The whole point: an agent that needs you is still ON the task. This is the
    // condition the activity mark renders for, so the slot and the glyph agree.
    expect(isLiveBucket('working')).toBe(true);
    expect(isLiveBucket('needs-you')).toBe(true);
    expect(isLiveBucket('idle')).toBe(false);
    expect(isLiveBucket('finished')).toBe(false);
  });

  it('agrees with the buckets that draw an ActivityMark', () => {
    // Pinned as a pair rather than by eye: `stateGlyphContent` draws a mark for
    // `working` and `needs-you` and a lucide glyph for the rest, and a card that
    // showed agent output under a paused glyph is the bug this prevents.
    for (const bucket of BUCKET_ORDER) {
      expect(isLiveBucket(bucket)).toBe(bucket === 'working' || bucket === 'needs-you');
    }
  });
});

describe('monitorSlotKind', () => {
  const running = { status: 'running', activity: 'thinking' } as const;
  const paused = { status: 'suspended', activity: null } as const;

  it('gives a live row its trail, and the terminal peek when it has not spoken', () => {
    expect(monitorSlotKind(makeRow(running), 'latest', true)).toBe('trail');
    expect(monitorSlotKind(makeRow(running), 'latest', false)).toBe('peek');
    // Both render in the same well, so a live card always has one.
    expect(monitorSlotKind(makeRow({ ...running, description: 'A task' }), 'latest', false)).toBe('peek');
  });

  it('sends a stopped row back to its description even when it still holds a trail', () => {
    // The case the live gate exists for. A trail outlives its session, so this
    // row genuinely has one; the card must still print what the TASK is.
    expect(monitorSlotKind(makeRow({ ...paused, description: 'A task' }), 'latest', true)).toBe('description');
    expect(monitorSlotKind(makeRow({ status: 'exited', description: 'A task' }), 'latest', true)).toBe('description');
  });

  it('falls to the peek when a stopped row has no description, as a Command Terminal has none', () => {
    expect(monitorSlotKind(makeRow({ ...paused, description: null }), 'latest', true)).toBe('peek');
  });

  it('treats a missing or empty description as no description', () => {
    // `makeRow` omits the field, which is `undefined` rather than `null`. A
    // `!== null` test let that through and rendered an empty description slot.
    expect(makeRow(paused).description).toBeUndefined();
    expect(monitorSlotKind(makeRow(paused), 'latest', false)).toBe('peek');
    expect(monitorSlotKind(makeRow({ ...paused, description: '' }), 'latest', false)).toBe('peek');
  });

  it('honours the description preview on every row, live or not', () => {
    // Card Preview `description` is an explicit request, so it outranks the
    // live/stopped split entirely.
    expect(monitorSlotKind(makeRow({ ...running, description: 'A task' }), null, true)).toBe('description');
    expect(monitorSlotKind(makeRow({ ...paused, description: 'A task' }), null, true)).toBe('description');
    expect(monitorSlotKind(makeRow({ ...running, description: null }), null, true)).toBe('peek');
  });

  it('counts a markdown-only description as a description, not a fall-through to the peek', () => {
    // hasDescription is tested against the RAW field, before stripMarkdown: a
    // description that is nothing but markdown syntax still counts as one, so
    // the card prints the (visually empty) stripped result instead of a
    // terminal peek the user did not ask for. Confirmed empirically against
    // remove-markdown that this literal strips to '' - a rewrite to
    // `stripMarkdown(row.description).length > 0` would still pass every other
    // case in this file but flip this one to 'peek'.
    const markdownOnly = '**  **';
    expect(stripMarkdown(markdownOnly)).toBe('');
    expect(monitorSlotKind(makeRow({ ...paused, description: markdownOnly }), null, false)).toBe('description');
  });

  it('never returns a trail for a row whose trail is empty', () => {
    expect(monitorSlotKind(makeRow(running), 'lines', false)).not.toBe('trail');
  });
});

describe('stripMarkdown', () => {
  it('keeps the address of an angle-bracket autolink', () => {
    // Board cards, backlog rows and Monitor cards show stripped descriptions.
    // remove-markdown before 0.8.3 dropped the whole <https://...> token, so a
    // description that linked its source lost the address on every card.
    expect(stripMarkdown('See <https://example.com/docs> for details')).toBe('See https://example.com/docs for details');
  });

  // Every excerpt here was recorded on remove-markdown 0.8.3, before 0.8.4
  // replaced its regex passes with scanners, so an upgrade that changes what a
  // card reads fails. Some are lossy on purpose: they pin what cards show today.
  it.each([
    ['a comparison', 'if a < b then c > d', 'if a < b then c > d'],
    ['a generic type', 'Use Array<string> here', 'Use Array here'],
    ['angle brackets that read as a tag', 'a <b and c> d', 'a  d'],
    ['a snake_case name', 'snake_case_name', 'snake_case_name'],
    ['a dunder name alone', '__init__', 'init'],
    ['a dunder name in a sentence', 'call __init__ now', 'call init now'],
    ['spaced asterisks', '2 * 3 * 4', '2 * 3 * 4'],
    ['tight asterisks', '2*3*4', '234'],
    ['nested emphasis', '**bold *and* more**', 'bold *and* more'],
    ['emphasis inside inline code', 'use `**x**` now', 'use x now'],
    ['a fenced block', '```js\nconst a = 1;\n```', 'const a = 1;'],
    ['a link with parentheses in its address', '[docs](https://x.com/a_(b)) end', 'docs) end'],
    ['an image', 'a ![logo](a.png) b', 'a  b'],
    ['a pipe table', '| a | b |\n| --- | --- |\n| 1 | 2 |', '| a | b |\n| --- | --- |\n| 1 | 2 |'],
    ['a task list', '- [ ] a\n- [x] b', '[ ] a\n[x] b'],
    ['headings', '# Title\n## Sub', 'Title\nSub'],
    ['an issue number', 'Fix #123 now', 'Fix #123 now'],
    ['a Windows path', 'C:\\Users\\dev\\my_file.ts', 'C:\\Users\\dev\\my_file.ts'],
    [
      'CRLF text, as an imported GitHub issue carries',
      '# Title\r\n\r\n- item with **bold** and __init__\r\n',
      'Title\r\n\r\nitem with bold and init\r\n',
    ],
  ])('strips %s', (_name, description, excerpt) => {
    expect(stripMarkdown(description)).toBe(excerpt);
  });

  // GHSA-7pq8-8jp8-79jm: an imported issue is text other people wrote, and every
  // card render strips it. On 0.8.3 each input held the thread for about 10 s.
  it.each([
    ['a heading marker before a long run of spaces', `#${' '.repeat(5_000)}x`],
    ['a long run of blank lines', `${'\n'.repeat(80_000)}x`],
  ])('strips %s in bounded time', (_name, description) => {
    const startedAt = performance.now();
    stripMarkdown(description);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });
});

describe('filterRows', () => {
  const rows = [
    makeRow({ sessionId: 'a', activity: 'idle' }),
    makeRow({ sessionId: 'b', activity: 'thinking' }),
    makeRow({ sessionId: 'c', status: 'suspended' }),
    makeRow({ sessionId: 'd', status: 'exited' }),
  ];

  it('liveOnly removes parked AND finished, never what needs you', () => {
    const kept = filterRows(rows, { ...VIEW, liveOnly: true }).map((row) => row.sessionId);
    expect(kept).toEqual(['a', 'b']);
  });

  it('filters by project', () => {
    const mixed = [makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b', projectId: 'project-2' })];
    const kept = filterRows(mixed, { ...VIEW, projectFilter: ['project-2'] });
    expect(kept.map((row) => row.sessionId)).toEqual(['b']);
  });

  it('keeps a chosen SUBSET of projects, not just one', () => {
    const mixed = [
      makeRow({ sessionId: 'a' }),
      makeRow({ sessionId: 'b', projectId: 'project-2' }),
      makeRow({ sessionId: 'c', projectId: 'project-3' }),
    ];
    const kept = filterRows(mixed, { ...VIEW, projectFilter: ['project-1', 'project-3'] });
    expect(kept.map((row) => row.sessionId)).toEqual(['a', 'c']);
  });

  it('an empty projectFilter means every project, not none', () => {
    expect(filterRows(rows, { ...VIEW, projectFilter: [] })).toHaveLength(4);
  });

  it('filters by state bucket', () => {
    const kept = filterRows(rows, { ...VIEW, stateFilter: ['needs-you'] });
    expect(kept.map((row) => row.sessionId)).toEqual(['a']);
  });

  it('text filter matches title, project, ticket number, and labels case-insensitively', () => {
    const searchable = [
      makeRow({ sessionId: 'a', taskTitle: 'Landing copy' }),
      makeRow({ sessionId: 'b', taskTitle: 'Noise handshake', labels: ['crypto'] }),
      makeRow({ sessionId: 'c', taskTitle: 'Other', displayId: 999 }),
    ];
    expect(filterRows(searchable, { ...VIEW, textFilter: 'LANDING' }).map((r) => r.sessionId)).toEqual(['a']);
    expect(filterRows(searchable, { ...VIEW, textFilter: 'crypto' }).map((r) => r.sessionId)).toEqual(['b']);
    expect(filterRows(searchable, { ...VIEW, textFilter: '#999' }).map((r) => r.sessionId)).toEqual(['c']);
  });
});

describe('applyProjectScope', () => {
  const rows = [
    makeRow({ sessionId: 'a' }),
    makeRow({ sessionId: 'b', projectId: 'project-2' }),
    makeRow({ sessionId: 'c', projectId: 'project-3' }),
  ];

  it('returns the SAME array reference for an empty filter', () => {
    // Load-bearing, not an optimisation nicety: MonitorSummaryCards is memoized
    // on the rows identity, so the common unscoped path must not allocate.
    expect(applyProjectScope(rows, [])).toBe(rows);
  });

  it('keeps only rows from the named project', () => {
    expect(applyProjectScope(rows, ['project-2']).map((row) => row.sessionId)).toEqual(['b']);
  });

  it('keeps rows from EACH project of a multi-project filter', () => {
    const scoped = applyProjectScope(rows, ['project-1', 'project-3']);
    expect(scoped.map((row) => row.sessionId)).toEqual(['a', 'c']);
  });
});

describe('sortRows', () => {
  // Attention is deliberately NOT one of the sort modes: rows are always grouped,
  // and `groupRows` emits the state sections in BUCKET_ORDER, so attention-first is
  // structural. What sortRows owns is the order WITHIN a section, and that is purely
  // by start time - see the groupRows suite for the attention-order guarantee.
  it('orders by start time regardless of what each row is doing', () => {
    const rows = [
      makeRow({ sessionId: 'newest-needs', activity: 'idle', startedAt: '2026-01-01T00:10:00.000Z' }),
      makeRow({ sessionId: 'oldest-working', activity: 'thinking', startedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(sortRows(rows, 'longest-running').map((row) => row.sessionId))
      .toEqual(['oldest-working', 'newest-needs']);
  });

  it('stays deterministic for a row with an unparseable start time', () => {
    // Flooring to 0 rather than letting NaN through keeps the comparator
    // transitive; a NaN comparator leaves the order up to the engine's sort.
    const rows = [
      makeRow({ sessionId: 'valid', startedAt: '2026-01-01T00:05:00.000Z' }),
      makeRow({ sessionId: 'broken', startedAt: 'not-a-date' }),
    ];
    expect(sortRows(rows, 'longest-running').map((row) => row.sessionId)).toEqual(['broken', 'valid']);
  });

  it('longest-running and recently-started are inverses', () => {
    const rows = [
      makeRow({ sessionId: 'new', startedAt: '2026-01-01T00:10:00.000Z' }),
      makeRow({ sessionId: 'old', startedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(sortRows(rows, 'longest-running').map((r) => r.sessionId)).toEqual(['old', 'new']);
    expect(sortRows(rows, 'recently-started').map((r) => r.sessionId)).toEqual(['new', 'old']);
  });

  it('does not mutate the input array', () => {
    const rows = [
      makeRow({ sessionId: 'b', startedAt: '2026-01-01T00:10:00.000Z' }),
      makeRow({ sessionId: 'a', startedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    sortRows(rows, 'longest-running');
    expect(rows.map((row) => row.sessionId)).toEqual(['b', 'a']);
  });
});

describe('groupRows', () => {
  it('groups by state in attention order', () => {
    // This is where attention-first lives now that it is not a sort mode: whatever
    // order the rows arrive in, the sections come out needs-you, working, idle,
    // finished.
    const rows = [
      makeRow({ sessionId: 'f', status: 'exited' }),
      makeRow({ sessionId: 'w', activity: 'thinking' }),
      makeRow({ sessionId: 'i', status: 'suspended' }),
      makeRow({ sessionId: 'n', activity: 'idle' }),
    ];
    const groups = groupRows(rows, 'state');
    expect(groups.map((group) => group.key)).toEqual(['needs-you', 'working', 'idle', 'finished']);
    expect(groups.map((group) => group.key)).toEqual([...BUCKET_ORDER]);
  });

  it('groups by project alphabetically', () => {
    const rows = [
      makeRow({ sessionId: 'a', projectId: 'p2', projectName: 'zebra' }),
      makeRow({ sessionId: 'b', projectId: 'p1', projectName: 'alpha' }),
    ];
    expect(groupRows(rows, 'project').map((group) => group.label)).toEqual(['alpha', 'zebra']);
  });

  it('flat returns one unlabelled group so callers have a single shape', () => {
    const groups = groupRows([makeRow()], 'flat');
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('');
  });

  it('returns no groups for no rows', () => {
    expect(groupRows([], 'flat')).toEqual([]);
    expect(groupRows([], 'state')).toEqual([]);
  });
});

describe('toRenderUnits', () => {
  it('emits a full-width header then chunks cards into rows of N', () => {
    const rows = [
      makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b' }), makeRow({ sessionId: 'c' }),
    ];
    const units = toRenderUnits(groupRows(rows, 'state'), 2);
    expect(units.map((unit) => unit.kind)).toEqual(['header', 'row', 'row']);
    expect(units[1].kind === 'row' && units[1].rows).toHaveLength(2);
    expect(units[2].kind === 'row' && units[2].rows).toHaveLength(1);
  });

  it('emits no header for the flat group', () => {
    const units = toRenderUnits(groupRows([makeRow()], 'flat'), 1);
    expect(units.map((unit) => unit.kind)).toEqual(['row']);
  });

  it('never chunks below one card per row, even for a nonsense column count', () => {
    // Guards the virtualizer against an infinite loop if a container measures 0.
    const units = toRenderUnits(groupRows([makeRow()], 'flat'), 0);
    expect(units).toHaveLength(1);
  });

  it('produces stable unique keys', () => {
    const rows = [makeRow({ sessionId: 'a' }), makeRow({ sessionId: 'b', activity: 'idle' })];
    const keys = toRenderUnits(groupRows(rows, 'state'), 1).map((unit) => unit.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('summarize', () => {
  it('counts every bucket and the projects with live work', () => {
    const rows = [
      makeRow({ sessionId: 'a', projectId: 'p1', activity: 'idle' }),
      makeRow({ sessionId: 'b', projectId: 'p1', activity: 'thinking' }),
      makeRow({ sessionId: 'c', projectId: 'p2', activity: 'thinking' }),
      makeRow({ sessionId: 'd', projectId: 'p3', status: 'exited' }),
    ];
    const { counts, projectCount } = summarize(rows);
    expect(counts['needs-you']).toBe(1);
    expect(counts.working).toBe(2);
    expect(counts.finished).toBe(1);
    // p3 only has a finished session, so it is not an ACTIVE project.
    expect(projectCount).toBe(2);
  });

  it('reports the longest wait and the most recent moment an agent stopped working', () => {
    const rows = [
      makeRow({
        sessionId: 'a',
        activity: 'idle',
        activityReason: { kind: 'idle', since: 1_000 },
      }),
      makeRow({
        sessionId: 'b',
        activity: 'idle',
        activityReason: { kind: 'idle', since: 5_000 },
      }),
      makeRow({ sessionId: 'c', status: 'exited', exitedAt: '1970-01-01T00:00:03.000Z' }),
    ];
    const { oldestNeedsYouSince, lastActiveAt } = summarize(rows);
    // Oldest looks backwards (who has waited longest); lastActive looks forwards
    // (when did anything last stop working), so they pick opposite ends.
    expect(oldestNeedsYouSince).toBe(1_000);
    expect(lastActiveAt).toBe(5_000);
  });

  it('takes lastActiveAt from an exit when that is the most recent thing that happened', () => {
    const rows = [
      makeRow({
        sessionId: 'a',
        activity: 'idle',
        activityReason: { kind: 'idle', since: 1_000 },
      }),
      makeRow({ sessionId: 'b', status: 'exited', exitedAt: '1970-01-01T00:00:09.000Z' }),
    ];
    expect(summarize(rows).lastActiveAt).toBe(9_000);
  });

  it('reports no lastActiveAt when nothing records when it stopped', () => {
    // A paused session carries no such timestamp, so the tile shows nothing rather
    // than inventing a time.
    expect(summarize([makeRow({ status: 'suspended' })]).lastActiveAt).toBeNull();
    expect(summarize([]).lastActiveAt).toBeNull();
  });
});
