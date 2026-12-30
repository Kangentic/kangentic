import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_SCOPED_MUTATION_CHANNELS } from './helpers/project-scoped-mutation-channels';

// Enforces .claude/rules/project-scoped-ipc.md. Renderer-driven task-scoped and session
// MUTATION IPC must forward an explicit projectId (captured at interaction time) so a mutation
// always targets the project it was issued for, even across a mid-flight project switch. The
// main handler prefers it over the ambient context.currentProjectId.
//
// This test parses preload.ts and (1) asserts every mutation-set channel forwards a `projectId`
// argument to ipcRenderer.invoke, and (2) asserts every task/session invoke channel is
// classified as either a mutation or an explicit allowlist entry, so a NEW channel cannot ship
// unclassified. That forces a deliberate decision (stamp it, or justify the allowlist) the first
// time CI runs, covering the rule's read-trigger gap.

const REPO_ROOT = path.resolve(__dirname, '../..');
const PRELOAD_PATH = path.join(REPO_ROOT, 'src/preload/preload.ts');

// Mutation channels: must forward an explicit projectId. Shared with
// task-write-announce.test.ts; keep in sync with the prose list in
// .claude/rules/project-scoped-ipc.md when the mutation set grows.
const MUTATION_CHANNELS = PROJECT_SCOPED_MUTATION_CHANNELS;

// Allowlisted channels: reads, by-session-id operations, or project-agnostic actions that do not
// route a project-scoped DB mutation. They are exempt from the projectId requirement on purpose.
const ALLOWLIST_CHANNELS = new Set([
  // Task reads / project-agnostic
  'TASK_LIST',
  'TASK_LIST_ARCHIVED',
  'TASK_LIST_ARCHIVED_PREVIEW',
  'TASK_GET_SPAWN_PROGRESS',
  // Drains main's in-memory expired-conversation notice queue for the project it
  // names. It already takes the project explicitly and changes no task or DB row.
  'TASK_TAKE_CONVERSATION_EXPIRED',
  // The Changes panel's check list: a read of the PR's host, and it already
  // takes the project explicitly.
  'TASK_PR_CHECKS',
  // The Issues field's lookup: parses pasted text and asks the tracker for its
  // title. Writes nothing (Save goes through TASK_UPDATE), and it already takes
  // the project explicitly for the remote `#n` resolves against.
  'TASK_RESOLVE_ISSUE_LINK',
  // Session reads
  'SESSION_LIST',
  // By session id: a stat, and a reveal that writes nothing.
  'SESSION_RESOLVE_LINK_PATHS',
  'SESSION_REVEAL_LINK_PATH',
  'SESSION_COPY_FILE_TO_HOST',
  'SESSION_GET_SCROLLBACK',
  'SESSION_GET_FIRST_OUTPUT',
  'SESSION_QUEUE_SNAPSHOT',
  'SESSION_GET_USAGE',
  'SESSION_GET_ACTIVITY',
  'SESSION_GET_ACTIVITY_REASON',
  'SESSION_GET_ACTIVITY_REASONS',
  'SESSION_GET_ACTIVITY_STATS',
  'SESSION_GET_EVENTS',
  'SESSION_GET_EVENTS_CACHE',
  // Whole-map read of the board cards' agent message trails (unscoped, like
  // the activity cache), for mount and HMR re-sync.
  'SESSION_GET_MESSAGE_TRAILS',
  'SESSION_GET_SUMMARY',
  'SESSION_LIST_SUMMARIES',
  // Reads, and they already take the project explicitly.
  'SESSION_GET_TASK_REPORT',
  'SESSION_GET_TASK_ROUTE',
  'SESSION_GET_TASK_LAST_MESSAGE',
  'SESSION_GET_TOOL_BREAKDOWN',
  'SESSION_GET_TOOL_RESULT_TOKENS',
  // Session by-session-id / global / transient (separate ephemeral lifecycle)
  'SESSION_KILL',
  'SESSION_RESIZE',
  'SESSION_RESET_TERMINAL',
  // The find bar's history view types into the session it names, and changes no task row.
  'SESSION_OPEN_HISTORY_VIEW',
  'SESSION_CLOSE_HISTORY_VIEW',
  'SESSION_SET_FOCUSED',
  // By-session-id, per-renderer, no project semantics: the whole-set replace
  // of "which sessions have an xterm mounted" that the resting park's held
  // check reads (terminal-mount-registry.ts).
  'SESSION_SET_MOUNTED',
  'SESSION_NOTIFY_USER_INTERRUPT',
  'SESSION_INJECT_SETTINGS',
  'SESSION_SPAWN_TRANSIENT',
  'SESSION_KILL_TRANSIENT',
  // By-session-id, and it touches no DB at all: the live checkout's branch,
  // re-derived by the renderer and mirrored onto the in-memory registry row.
  // A Command Terminal has no task and no project-scoped record.
  'SESSION_SET_TRANSIENT_BRANCH',
  // By-session-id: the user's rename lands on the live registry row, and the
  // history row it updates is found through the session's OWN projectId, never
  // the ambient current project.
  'SESSION_RENAME_TRANSIENT',
  // By-session-id: pastes a saved prompt into a running Command Terminal, read from
  // the session's OWN project, never the ambient one. It holds nothing and writes no row.
  'SESSION_SEND_BOARD_PROMPT',
  // Starts a shell pane beside a task or a Command Terminal (#1302). It writes no task row and
  // no DB record, and it already routes by the projectId it is given, never the ambient one.
  'SESSION_SHELL_START',
]);

interface InvokeCall {
  channel: string;
  /** The argument list passed to ipcRenderer.invoke after the channel constant. */
  args: string;
  line: number;
}

function extractTaskSessionInvokes(source: string): InvokeCall[] {
  const calls: InvokeCall[] = [];
  // Match ipcRenderer.invoke(IPC.TASK_* | IPC.SESSION_*, <args up to the closing paren>).
  // These invoke calls have no nested parens in their argument lists, so [^)]* is safe.
  //
  // The MONITOR_* and DETAIL_* channels are deliberately OUT OF SCOPE, not merely
  // unmatched by accident. They are machine-global: the Agent Monitor spans every
  // registered project, and task-detail ownership arbitrates WHICH RENDERER hosts a
  // detail rather than mutating any task. Some of them do carry a projectId in the
  // payload, but as an identifier of the row being read, not as the routing stamp
  // this rule is about. If a future DETAIL_*/MONITOR_* channel does mutate
  // task-scoped state, rename it into the TASK_/SESSION_ prefix so this scan claims
  // it, or add it here with a reason.
  //
  // BACKLOG_DEMOTE is claimed by name rather than by prefix: it deletes a board task, so it is
  // a task mutation, but the rest of the BACKLOG_* channels act on backlog items and are not.
  // The three GIT_* actions are too: they write a task's row, where the other GIT_* channels read.
  // Stage and discard write the checkout of the project they name, so they are claimed as well.
  const pattern = /ipcRenderer\.invoke\(\s*(IPC\.(?:(?:TASK|SESSION)_[A-Z0-9_]+|BACKLOG_DEMOTE|GIT_COMMIT\b|GIT_PUSH\b|GIT_PULL_PULL_REQUEST\b|GIT_CREATE_PULL_REQUEST\b|GIT_STAGE_FILES\b|GIT_DISCARD_FILE\b))((?:,\s*[^)]*)?)\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const channel = match[1].replace('IPC.', '');
    const args = match[2] ?? '';
    const line = source.slice(0, match.index).split('\n').length;
    calls.push({ channel, args, line });
  }
  return calls;
}

describe('project-scoped IPC parity', () => {
  const source = fs.readFileSync(PRELOAD_PATH, 'utf-8');
  const invokes = extractTaskSessionInvokes(source);

  it('finds task/session invoke calls in preload (sanity check the parser)', () => {
    // Guards against the regex silently matching nothing (e.g. after a preload refactor),
    // which would make the assertions below vacuously pass.
    expect(invokes.length).toBeGreaterThan(10);
  });

  it('every task/session mutation channel forwards an explicit projectId', () => {
    const offenders: string[] = [];
    for (const call of invokes) {
      if (!MUTATION_CHANNELS.has(call.channel)) continue;
      if (!/\bprojectId\b/.test(call.args)) {
        offenders.push(`${call.channel} (preload.ts:${call.line})`);
      }
    }
    expect(
      offenders,
      'These task/session mutation channels must forward an explicit projectId as the trailing '
        + 'ipcRenderer.invoke argument (see .claude/rules/project-scoped-ipc.md):\n'
        + offenders.join('\n'),
    ).toEqual([]);
  });

  it('every mutation channel is actually present in preload (catches a rename/removal)', () => {
    const present = new Set(invokes.map((call) => call.channel));
    const missing = [...MUTATION_CHANNELS].filter((channel) => !present.has(channel));
    expect(
      missing,
      'These channels are listed as mutations but no longer appear in preload. Update '
        + 'MUTATION_CHANNELS and the rule if they were renamed or removed:\n'
        + missing.join('\n'),
    ).toEqual([]);
  });

  it('every task/session invoke channel is classified as mutation or allowlist', () => {
    const unclassified: string[] = [];
    for (const call of invokes) {
      if (MUTATION_CHANNELS.has(call.channel) || ALLOWLIST_CHANNELS.has(call.channel)) continue;
      unclassified.push(`${call.channel} (preload.ts:${call.line})`);
    }
    expect(
      unclassified,
      'New task/session IPC channel(s) found in preload that are neither a stamped mutation nor '
        + 'allowlisted. Classify each: add to MUTATION_CHANNELS and forward projectId if it '
        + 'mutates project-scoped state, otherwise add to ALLOWLIST_CHANNELS (reads / by-id / '
        + 'project-agnostic). See .claude/rules/project-scoped-ipc.md:\n'
        + unclassified.join('\n'),
    ).toEqual([]);
  });

  // Not in the shared mutation set, which the preload scan fills only from task, session,
  // backlog demote and git channels. The profiles write replaces a board's whole list, and a
  // column write that lands after a project switch edits another board.
  it.each([
    'BOARD_CONFIG_SET_BOARD_PROFILES',
    'SWIMLANE_CREATE',
    'SWIMLANE_UPDATE',
    'SWIMLANE_DELETE',
    'SWIMLANE_REORDER',
    'AUTOMATION_REPLACE_FOR_COLUMN',
    'PROJECT_BOARDS_CREATE',
    'PROJECT_BOARDS_RENAME',
    'PROJECT_BOARDS_REORDER',
    'PROJECT_BOARDS_DELETE',
  ])('the board write %s forwards an explicit projectId', (channel) => {
    const call = new RegExp(`ipcRenderer\\.invoke\\(\\s*IPC\\.${channel}\\b([^)]*)\\)`).exec(source);
    expect(call?.[1]).toMatch(/\bprojectId\b/);
  });

  // A task's artifacts live in its project's folder, and a send or a warm-up starts that task's
  // Design agent, so each ARTIFACTS_* call routes by the project the view showed when it was
  // made. These act on a window, a guest page or a global setting instead, and name no task.
  const ARTIFACTS_WINDOW_CHANNELS = new Set([
    'ARTIFACTS_SHOW_PUBLISH_BUTTONS',
    'ARTIFACTS_LIVE_LINK_GUEST',
    'ARTIFACTS_PICK_ELEMENT',
    'ARTIFACTS_OPEN_SETTINGS',
    // The design guide is a global setting, so it names no task and no project.
    'ARTIFACTS_SAVE_DESIGN_GUIDE',
  ]);

  it('every artifacts invoke forwards an explicit projectId, unless it acts on a window', () => {
    const artifactCalls = [...source.matchAll(/ipcRenderer\.invoke\(\s*IPC\.(ARTIFACTS_[A-Z0-9_]+)((?:,\s*[^)]*)?)\)/g)];
    expect(artifactCalls.length).toBeGreaterThan(10);
    const offenders = artifactCalls
      .filter((match) => !ARTIFACTS_WINDOW_CHANNELS.has(match[1]) && !/\bprojectId\b/.test(match[2] ?? ''))
      .map((match) => match[1]);
    expect(offenders, `These artifacts channels name a task but route by the ambient project:\n${offenders.join('\n')}`).toEqual([]);
    const present = new Set(artifactCalls.map((match) => match[1]));
    expect([...ARTIFACTS_WINDOW_CHANNELS].filter((channel) => !present.has(channel))).toEqual([]);
  });
});
