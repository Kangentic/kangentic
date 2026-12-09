/**
 * Unit tests for the pop-out window engine's shared descriptor contract
 * (src/shared/pop-out/pop-out.ts): popOutInstanceKey and isPopOutKind. Both processes
 * (main's window registry and the renderer's pop-out store) rely on
 * popOutInstanceKey to agree on instance identity -- a drift here would let a
 * second task's pop-out collide with the first's, or a global surface fail to
 * collapse to a single key.
 */
import { describe, it, expect } from 'vitest';
import { commandTerminalBrowserOwner } from '../../src/shared/browser/browser-owner';
import { popOutInstanceKey,parsePopOutInstanceKey, parseProjectPopOutInstanceKey, shellPopOutParams, shellPaneOwnerFromPopOutParams, isPopOutKind, isProjectPopOutKind, resolveSurfaceTitle, formatTaskAnchor, POP_OUT_SURFACES, POPOUT_KINDS } from '../../src/shared/pop-out/pop-out';
import { englishText } from '../../src/shared/i18n/english';
import { IPC } from '../../src/shared/ipc-channels';

describe('POPOUT_KINDS / POP_OUT_SURFACES parity', () => {
  /**
   * POPOUT_KINDS is a plain array annotation, NOT exhaustiveness-checked by the
   * compiler: a kind added to the union and POP_OUT_SURFACES but forgotten here
   * compiles clean, isPopOutKind() then rejects it, and readPopOutDescriptor()
   * falls through - the pop-out window silently mounts the full <App/> instead
   * of its surface. This assertion is what makes the omission loud.
   */
  it('POPOUT_KINDS lists exactly the kinds POP_OUT_SURFACES declares', () => {
    expect([...POPOUT_KINDS].sort()).toEqual(Object.keys(POP_OUT_SURFACES).sort());
  });
});

describe('popOutInstanceKey', () => {
  it('collapses the global "stats" surface to its bare kind, ignoring any params', () => {
    expect(popOutInstanceKey('stats', {})).toBe('stats');
  });

  it('collapses the global "monitor" surface to its bare kind', () => {
    expect(popOutInstanceKey('monitor', {})).toBe('monitor');
  });

  /**
   * The specific regression this guards: the global branch used to be a hardcoded
   * `kind === 'stats'` check, so a SECOND global surface fell through to the
   * task-params branch and keyed as `monitor:undefined:undefined`. That key still
   * looks plausible and is stable, so the window would open and track - it would
   * simply never match the renderer's own lookup. Assert every declared global
   * surface collapses, rather than spot-checking the two that exist today.
   */
  it('keys the Workflows page as one global instance whatever workflow it shows', () => {
    expect(POP_OUT_SURFACES.workflows.scope).toBe('global');
    expect(popOutInstanceKey('workflows', {})).toBe('workflows');
    expect(popOutInstanceKey('workflows', { homeProjectId: 'p1', workflowId: 'w1' })).toBe(popOutInstanceKey('workflows', {}));
  });

  it('every global-scope surface collapses to its bare kind', () => {
    const globalKinds = POPOUT_KINDS.filter((kind) => POP_OUT_SURFACES[kind].scope === 'global');
    expect(globalKinds.length).toBeGreaterThan(1);
    for (const kind of globalKinds) {
      expect(popOutInstanceKey(kind, {} as never)).toBe(kind);
    }
  });
});

describe('POP_OUT_SURFACES fan-out declarations', () => {
  /**
   * A channel a surface subscribes to but does not declare here is dropped
   * SILENTLY for pop-out windows (windowsForChannel filters on this list), so the
   * detached surface just never updates. These pin the monitor's live
   * wires - MONITOR_PEEK included, even though (unlike the others) it is
   * subscribe-gated rather than an unconditional push: the detached window
   * subscribes on its own behalf, so main is already fanning to it by the time
   * rows exist, and dropping this line would silently freeze every card's
   * output peek in a detached monitor.
   */
  it('the monitor declares the channels its surface subscribes to', () => {
    const channels = POP_OUT_SURFACES.monitor.channels;
    expect(channels).toContain(IPC.MONITOR_CHANGED);
    expect(channels).toContain(IPC.SESSION_ACTIVITY);
    expect(channels).toContain(IPC.MONITOR_PEEK);
    expect(channels).toContain(IPC.CONFIG_CHANGED);
  });

  /**
   * The monitor is currently the ONLY pop-out surface that can host a task
   * detail (and therefore a live terminal) for a project the board is not on
   * (see the channels comment in src/shared/pop-out/pop-out.ts). Without this channel
   * declared, a PTY reshaped under that detached terminal would never receive
   * the width-drift self-heal's echo (windowsForChannel filters the broadcast
   * on this list) and the divergence would never recover in that window -
   * silently, since nothing else observes the drop. If a future surface also
   * hosts a terminal, extend this assertion to it too.
   */
  it('the monitor declares the PTY-dims echo so a hosted terminal can self-heal a width divergence', () => {
    const channels = POP_OUT_SURFACES.monitor.channels;
    expect(channels).toContain(IPC.SESSION_PTY_RESIZED);
  });

  /**
   * A first build runs for minutes, and a detached Knowledge Graph window shows
   * its building card from two pushes: the progress, which carries the figure,
   * and the change, which ends the card (a failed first build ends it the same
   * way). Main fans a push only to the windows whose surface declares the
   * channel, so dropping either line leaves the detached card on its first
   * figure, or on "building", with nothing else to notice.
   */
  it('the knowledge graph declares the pushes that drive its building card', () => {
    const channels = POP_OUT_SURFACES['knowledge-graph'].channels;
    expect(channels).toContain(IPC.KNOWLEDGE_GRAPH_BUILD_PROGRESS);
    expect(channels).toContain(IPC.KNOWLEDGE_GRAPH_CHANGED);
  });

  it('the monitor is a global surface with no task params', () => {
    expect(POP_OUT_SURFACES.monitor.scope).toBe('global');
    expect(POP_OUT_SURFACES.monitor.needsWebview).toBe(false);
  });

  it('keys a task-scoped "changes" surface by kind:projectId:taskId', () => {
    expect(popOutInstanceKey('changes', { taskId: 't1', projectId: 'p1' })).toBe('changes:p1:t1');
  });

  it('a different taskId yields a distinct "changes" key', () => {
    const first = popOutInstanceKey('changes', { taskId: 't1', projectId: 'p1' });
    const second = popOutInstanceKey('changes', { taskId: 't2', projectId: 'p1' });
    expect(first).not.toBe(second);
  });

  it('a different projectId yields a distinct "changes" key', () => {
    const first = popOutInstanceKey('changes', { taskId: 't1', projectId: 'p1' });
    const second = popOutInstanceKey('changes', { taskId: 't1', projectId: 'p2' });
    expect(first).not.toBe(second);
  });

  it('keys a task-scoped "browser" surface by kind:projectId:taskId', () => {
    expect(popOutInstanceKey('browser', { taskId: 't1', projectId: 'p1' })).toBe('browser:p1:t1');
  });

  it('a different taskId yields a distinct "browser" key', () => {
    const first = popOutInstanceKey('browser', { taskId: 't1', projectId: 'p1' });
    const second = popOutInstanceKey('browser', { taskId: 't2', projectId: 'p1' });
    expect(first).not.toBe(second);
  });

  it('"changes" and "browser" keys never collide for the same task/project', () => {
    const changesKey = popOutInstanceKey('changes', { taskId: 't1', projectId: 'p1' });
    const browserKey = popOutInstanceKey('browser', { taskId: 't1', projectId: 'p1' });
    expect(changesKey).not.toBe(browserKey);
  });
});

/**
 * parsePopOutInstanceKey is the inverse used by the `popOut:changed` consumer:
 * the push carries the whole open-key set with no per-key close event, so a key
 * that vanished has to be read back to learn which task's panel to close. It
 * must therefore agree with the builder for every task-scoped kind.
 */
describe('parsePopOutInstanceKey', () => {
  const taskScopedKinds = POPOUT_KINDS.filter((kind) => POP_OUT_SURFACES[kind].scope === 'task');

  it('covers every task-scoped kind (guards against a new kind slipping past the round-trip)', () => {
    expect(taskScopedKinds).toEqual(expect.arrayContaining(['changes', 'browser', 'changes-file']));
  });

  it.each(taskScopedKinds)('round-trips a "%s" key back to its kind, project, and task', (kind) => {
    // changes-file needs a filePath; the extra param is ignored by the other kinds.
    const key = popOutInstanceKey(kind, { taskId: 't1', projectId: 'p1', filePath: 'src/a/b.ts' });

    expect(parsePopOutInstanceKey(key)).toEqual({ kind, projectId: 'p1', taskId: 't1' });
  });

  it('reads the task off a "changes-file" key whose path carries slashes and a space', () => {
    const key = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'src/a b/c.ts' });

    expect(parsePopOutInstanceKey(key)).toEqual({ kind: 'changes-file', projectId: 'p1', taskId: 't1' });
  });

  it('round-trips a "browser" key whose task is a Command Terminal owner key full of colons', () => {
    const ownerKey = commandTerminalBrowserOwner('p1', 'slot-2');
    const key = popOutInstanceKey('browser', { taskId: ownerKey, projectId: 'p1' });

    expect(parsePopOutInstanceKey(key)).toEqual({ kind: 'browser', projectId: 'p1', taskId: ownerKey });
  });

  it('still reads segment 2 alone for a non-browser task-scoped kind', () => {
    expect(parsePopOutInstanceKey('changes:p1:t1:extra')).toEqual({ kind: 'changes', projectId: 'p1', taskId: 't1' });
  });

  it('returns null for a global surface, which carries no task', () => {
    expect(parsePopOutInstanceKey(popOutInstanceKey('stats', {}))).toBeNull();
    expect(parsePopOutInstanceKey(popOutInstanceKey('monitor', {}))).toBeNull();
  });

  it('returns null for an unknown kind or a malformed key', () => {
    expect(parsePopOutInstanceKey('bogus:p1:t1')).toBeNull();
    expect(parsePopOutInstanceKey('changes:p1')).toBeNull();
    expect(parsePopOutInstanceKey('changes::t1')).toBeNull();
    expect(parsePopOutInstanceKey('changes:p1:')).toBeNull();
    expect(parsePopOutInstanceKey('')).toBeNull();
  });
});

/**
 * A project-scoped surface (the detached Command Terminal) is one window per
 * PROJECT: its key carries the project id and nothing else, and the closing
 * consumer reads it back with its own parser, so the task kinds' parse result
 * keeps the task id its callers rely on.
 */
describe('project-scoped surfaces', () => {
  const projectScopedKinds = POPOUT_KINDS.filter((kind) => POP_OUT_SURFACES[kind].scope === 'project');

  it('covers the detached Command Terminal', () => {
    expect(projectScopedKinds).toEqual(['command-terminal']);
    expect(projectScopedKinds.every(isProjectPopOutKind)).toBe(true);
  });

  it.each(projectScopedKinds)('keys a "%s" window by its project id alone, so a rename finds the same window', (kind) => {
    const key = popOutInstanceKey(kind, { projectId: 'p1', projectName: 'Board' });
    expect(key).toBe(`${kind}:p1`);
    expect(popOutInstanceKey(kind, { projectId: 'p1', projectName: 'Renamed' })).toBe(key);
    expect(parseProjectPopOutInstanceKey(key)).toEqual({ kind, projectId: 'p1' });
  });

  it('keeps the two parsers apart: neither reads the other\'s keys', () => {
    expect(parsePopOutInstanceKey('command-terminal:p1')).toBeNull();
    expect(parsePopOutInstanceKey('command-terminal:p1:t1')).toBeNull();
    expect(parseProjectPopOutInstanceKey('changes:p1:t1')).toBeNull();
    expect(parseProjectPopOutInstanceKey('stats')).toBeNull();
    expect(parseProjectPopOutInstanceKey('command-terminal:')).toBeNull();
    expect(parseProjectPopOutInstanceKey('bogus:p1')).toBeNull();
  });

  it('mounts a webview and declares the Browser pane pushes its terminals read', () => {
    const meta = POP_OUT_SURFACES['command-terminal'];
    expect(meta.needsWebview).toBe(true);
    for (const channel of [IPC.BROWSER_PANE_OPEN_REQUEST, IPC.BROWSER_PANE_CLOSE_REQUEST, IPC.BROWSER_OFFSCREEN_SURFACES]) {
      expect(meta.channels).toContain(channel);
    }
  });

  it('titles the window by the project name its params carry', () => {
    expect(englishText(resolveSurfaceTitle(POP_OUT_SURFACES['command-terminal'], { projectId: 'p1', projectName: 'Kangentic' })))
      .toBe('Command Terminal - Kangentic');
  });

  /**
   * The window hosts live terminals and runs no App.tsx, so every push its
   * terminals read must be declared, or main never fans it to this window.
   */
  it('declares the session pushes its terminals read, and the PTY-dims echo', () => {
    const channels = POP_OUT_SURFACES['command-terminal'].channels;
    for (const channel of [
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      IPC.SESSION_USAGE,
      IPC.SESSION_ACTIVITY,
      IPC.SESSION_FIRST_OUTPUT,
      IPC.SESSION_PTY_RESIZED,
      IPC.GIT_DIFF_CHANGED,
      IPC.COMMAND_TERMINAL_HISTORY_CHANGED,
      IPC.POPOUT_COMMAND_TERMINAL_REVEAL,
      IPC.CONFIG_CHANGED,
    ]) {
      expect(channels).toContain(channel);
    }
  });
});

describe('the per-file "changes-file" surface', () => {
  it('keys by kind:projectId:taskId:filePath, with the slash-bearing path as the LAST segment', () => {
    expect(popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'src/a/b.ts' }))
      .toBe('changes-file:p1:t1:src/a/b.ts');
  });

  it('a different filePath yields a distinct key (one window per file)', () => {
    const first = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'a.ts' });
    const second = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'b.ts' });
    expect(first).not.toBe(second);
  });

  /**
   * scope/commitOid are deliberately NOT in the key: re-opening the same file
   * from another scope (or a commit's file list) must FOCUS the existing window
   * rather than spawn a sibling - "one window per file".
   */
  it('the same file keyed from different scope/commit selections yields the SAME key', () => {
    const working = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'a.ts', scope: 'working' });
    const staged = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'a.ts', scope: 'staged' });
    const commit = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'a.ts', commitOid: 'abc123' });
    expect(staged).toBe(working);
    expect(commit).toBe(working);
  });

  it('never collides with the whole-surface "changes" key for the same task/project', () => {
    const changesKey = popOutInstanceKey('changes', { taskId: 't1', projectId: 'p1' });
    const fileKey = popOutInstanceKey('changes-file', { taskId: 't1', projectId: 'p1', filePath: 'a.ts' });
    expect(fileKey).not.toBe(changesKey);
  });

  it('declares a task scope, the diff/config fan-out channels, and no webview', () => {
    const meta = POP_OUT_SURFACES['changes-file'];
    expect(meta.scope).toBe('task');
    expect(meta.needsWebview).toBe(false);
    expect(meta.channels).toContain(IPC.GIT_DIFF_CHANGED);
    expect(meta.channels).toContain(IPC.CONFIG_CHANGED);
  });

  it('declares a window cap (the only multi-window-per-task kind)', () => {
    expect(POP_OUT_SURFACES['changes-file'].maxInstances).toBe(8);
  });

  it('opens maximized out of the box (a diff reads best with the whole screen)', () => {
    expect(POP_OUT_SURFACES['changes-file'].openMaximized).toBe(true);
  });

  it('titles its window "basename - #N task title" via resolveSurfaceTitle', () => {
    const meta = POP_OUT_SURFACES['changes-file'];
    const params = {
      taskId: 't1',
      projectId: 'p1',
      filePath: 'src/a/b.ts',
      projectPath: '/mock/project',
      baseBranch: 'main',
      status: 'M' as const,
      binary: false,
      taskDisplayId: 12,
      taskTitle: 'Fix the parser',
    };
    expect(resolveSurfaceTitle(meta, params)).toBe('b.ts - #12 Fix the parser');
  });

  it('resolveSurfaceTitle falls back to the static title for kinds without a resolver', () => {
    expect(englishText(resolveSurfaceTitle(POP_OUT_SURFACES.changes, { taskId: 't1', projectId: 'p1' }))).toBe('Changes');
  });
});

describe('formatTaskAnchor', () => {
  /**
   * formatTaskAnchor is the single builder for the "#N task title" anchor
   * shared by resolveTitle's taskbar form (basename prefix, asserted above via
   * resolveSurfaceTitle) and PopOutSurfaceRoot's frame-header form (full-path
   * prefix, src/renderer/pop-out/PopOutSurfaceRoot.tsx) - the whole point of
   * extracting it is that both call sites can never drift apart. Pin its exact
   * output directly so a format change here (a colon, different spacing, a
   * dash) is caught even if a caller's own test happens not to be touched.
   */
  it('formats "#<displayId> <title>" with a single space, no separator punctuation', () => {
    expect(formatTaskAnchor(42, 'Fix the thing')).toBe('#42 Fix the thing');
  });

  it('does not alter or trim the title text', () => {
    expect(formatTaskAnchor(7, '  spaced title  ')).toBe('#7   spaced title  ');
  });
});

// #1302: a shell pane's window is keyed by its owner through the task-params shape,
// so the owner a close reads back out of the key must be the owner the open put in.
describe('the "shell" surface owner round trip', () => {
  const owners = [
    { label: 'a task', owner: { kind: 'task', taskId: 'task-1' } as const },
    { label: 'a Command Terminal slot', owner: { kind: 'command-terminal', slot: 'slot-1' } as const },
    { label: 'a Command Terminal slot with a dot', owner: { kind: 'command-terminal', slot: 'slot.2' } as const },
    { label: 'a Command Terminal slot with a colon', owner: { kind: 'command-terminal', slot: 'slot:3' } as const },
  ];

  it.each(owners)('shellPaneOwnerFromPopOutParams inverts shellPopOutParams for $label', ({ owner }) => {
    expect(shellPaneOwnerFromPopOutParams(shellPopOutParams('p1', owner))).toEqual(owner);
  });

  it('keys a task owner on the task id and a Command Terminal owner behind a prefix a task id cannot carry', () => {
    expect(shellPopOutParams('p1', { kind: 'task', taskId: 'task-1' })).toEqual({ projectId: 'p1', taskId: 'task-1' });
    expect(shellPopOutParams('p1', { kind: 'command-terminal', slot: 'slot-1' })).toEqual({ projectId: 'p1', taskId: 'command-terminal.slot-1' });
  });

  // A colon in a slot would split the instance key, which is why real slot ids
  // (`slot-N`) carry none; the params round trip above is the only one it needs.
  it.each(owners.slice(0, 3))(
    'survives the window instance key a close reads back, for $label',
    ({ owner }) => {
      const params = shellPopOutParams('p1', owner);
      const parsed = parsePopOutInstanceKey(popOutInstanceKey('shell', params));
      expect(parsed).not.toBeNull();
      expect(parsed?.kind).toBe('shell');
      expect(shellPaneOwnerFromPopOutParams({ projectId: parsed!.projectId, taskId: parsed!.taskId })).toEqual(owner);
    },
  );
});

describe('isPopOutKind', () => {
  it.each(['stats', 'changes', 'browser', 'changes-file'])('accepts "%s" as a valid PopOutKind', (kind) => {
    expect(isPopOutKind(kind)).toBe(true);
  });

  it.each(['', 'unknown', 'Stats', 'task', 'browser2', 'changesfile'])('rejects "%s" as not a valid PopOutKind', (value) => {
    expect(isPopOutKind(value)).toBe(false);
  });
});
