/**
 * OpenCode 2's activity plugin (`plugin/kangentic-activity-v2.mjs`).
 *
 * OpenCode 2 does not run OpenCode 1 plugins, so without this one a V2 session's
 * activity came from PTY silence alone and its session id from a database poll.
 * The event shapes below are the ones OpenCode 2.2.5 handed a probe plugin
 * (`session.execution.*`, `permission.*`, every session event carrying
 * `data.sessionID`) and its tool hooks (`{ tool, sessionID, input, status }`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSION = 'ses_e600592c7ffeD6Gcp4un8RyjJ2';

interface PluginEventLine { type: string; hookContext?: string; detail?: string; waitKind?: string; tool?: string }
interface V2Plugin {
  id: string;
  setup(ctx: unknown): Promise<(() => void) | undefined>;
  helpers: {
    extractEvent(event: unknown, isNewSession: (sessionID: string) => boolean, now?: number, isQuestionForm?: (formId: string) => boolean): PluginEventLine[];
    extractToolStartEvent(hookEvent: unknown): PluginEventLine;
  };
}

let directory: string;
let eventsPath: string;

/** Import a fresh copy, since the plugin reads `KANGENTIC_EVENTS_PATH` once at module load. */
async function loadPlugin(): Promise<V2Plugin> {
  vi.resetModules();
  const module = await import('../../src/main/agent/adapters/opencode/plugin/kangentic-activity-v2.mjs');
  return module.default as V2Plugin;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-v2-plugin-'));
  eventsPath = path.join(directory, 'events.jsonl');
  vi.stubEnv('KANGENTIC_EVENTS_PATH', eventsPath);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('the OpenCode 2 activity plugin', () => {
  it('is the default export OpenCode 2 loads: an id and a setup function', async () => {
    const plugin = await loadPlugin();
    expect(plugin.id).toBe('kangentic.activity');
    expect(typeof plugin.setup).toBe('function');
  });

  it('maps a turn: session start with the id once, prompt, idle', async () => {
    const { helpers } = await loadPlugin();
    const seen = new Set<string>();
    const isNew = (sessionID: string) => (seen.has(sessionID) ? false : (seen.add(sessionID), true));
    const lines = [
      { type: 'session.inbox.enqueued', data: { sessionID: SESSION } },
      { type: 'session.execution.started', data: { sessionID: SESSION } },
      { type: 'session.step.started', data: { sessionID: SESSION } },
      { type: 'session.execution.succeeded', data: { sessionID: SESSION } },
      { type: 'provider.updated', data: {} },
    ].flatMap((event) => helpers.extractEvent(event, isNew));
    expect(lines.map((line) => line.type)).toEqual(['session_start', 'prompt', 'idle']);
    expect(JSON.parse(lines[0].hookContext ?? '{}')).toEqual({ sessionID: SESSION });
  });

  it('maps the waits on the user and their answers: a permission, and a question asked through a form', async () => {
    const { helpers } = await loadPlugin();
    const never = () => false;
    expect(helpers.extractEvent({ type: 'permission.asked', data: { sessionID: SESSION, action: 'read' } }, never))
      .toEqual([expect.objectContaining({ type: 'idle', detail: 'permission', waitKind: 'approval' })]);
    expect(helpers.extractEvent({ type: 'permission.replied', data: { sessionID: SESSION, reply: 'reject' } }, never))
      .toEqual([expect.objectContaining({ type: 'notification', detail: 'permission.replied' })]);
    const question = { id: 'frm_1', sessionID: SESSION, title: 'Questions', metadata: { kind: 'question' }, fields: [] };
    expect(helpers.extractEvent({ type: 'form.created', data: { form: question } }, never))
      .toEqual([expect.objectContaining({ type: 'idle', detail: 'permission', waitKind: 'question' })]);
    const isQuestionForm = (formId: string) => formId === 'frm_1';
    for (const answered of ['form.replied', 'form.cancelled']) {
      expect(helpers.extractEvent({ type: answered, data: { id: 'frm_1', sessionID: SESSION } }, never, 1, isQuestionForm))
        .toEqual([expect.objectContaining({ type: 'notification', detail: answered })]);
    }
  });

  it('opens no wait for a form that is not a question, or that belongs to no session (an MCP elicitation)', async () => {
    const { helpers } = await loadPlugin();
    const seen: string[] = [];
    const isNew = (sessionID: string) => (seen.push(sessionID), true);
    expect(helpers.extractEvent({ type: 'form.created', data: { form: { id: 'frm_g', sessionID: 'global', metadata: { kind: 'question' }, fields: [] } } }, isNew))
      .toEqual([]);
    expect(helpers.extractEvent({ type: 'form.replied', data: { id: 'frm_g', sessionID: 'global', answer: {} } }, isNew, 1, () => true))
      .toEqual([]);
    expect(seen).toEqual([]);
    expect(helpers.extractEvent({ type: 'form.created', data: { form: { id: 'frm_2', sessionID: SESSION, metadata: { kind: 'other' }, fields: [] } } }, () => false))
      .toEqual([]);
    expect(helpers.extractEvent({ type: 'form.replied', data: { id: 'frm_2', sessionID: SESSION, answer: {} } }, () => false, 1, () => false))
      .toEqual([]);
  });

  it('ends a turn that fails or is interrupted', async () => {
    const { helpers } = await loadPlugin();
    const never = () => false;
    expect(helpers.extractEvent({ type: 'session.execution.failed', data: { sessionID: SESSION } }, never))
      .toEqual([expect.objectContaining({ type: 'idle', detail: 'error' })]);
    expect(helpers.extractEvent({ type: 'session.execution.interrupted', data: { sessionID: SESSION } }, never))
      .toEqual([expect.objectContaining({ type: 'interrupted' })]);
  });

  it('reads a tool\'s detail from its input', async () => {
    const { helpers } = await loadPlugin();
    expect(helpers.extractToolStartEvent({ tool: 'shell', sessionID: SESSION, input: { command: 'npm test' } }))
      .toMatchObject({ type: 'tool_start', tool: 'shell', detail: 'npm test' });
    expect(helpers.extractToolStartEvent({ tool: 'read', sessionID: SESSION, input: { path: '.env' } }))
      .toMatchObject({ type: 'tool_start', tool: 'read', detail: '.env' });
  });

  it.each([
    ['session.idle', { type: 'idle' }],
    ['session.error', { type: 'idle', detail: 'error' }],
    ['session.execution.failed', { type: 'idle', detail: 'error' }],
    ['session.execution.errored', { type: 'idle', detail: 'error' }],
    ['session.execution.error', { type: 'idle', detail: 'error' }],
    ['session.execution.interrupted', { type: 'interrupted' }],
    ['session.execution.cancelled', { type: 'interrupted' }],
    ['session.execution.canceled', { type: 'interrupted' }],
    ['session.execution.aborted', { type: 'interrupted' }],
  ])('maps the turn-ending event name %s', async (eventType, expected) => {
    const { helpers } = await loadPlugin();
    const lines = helpers.extractEvent({ type: eventType, data: { sessionID: SESSION } }, () => false);
    expect(lines).toEqual([expect.objectContaining(expected)]);
  });

  it('maps an unrelated event name to nothing', async () => {
    const { helpers } = await loadPlugin();
    expect(helpers.extractEvent({ type: 'session.usage.updated', data: { sessionID: SESSION } }, () => false)).toEqual([]);
  });

  it('setup returns undefined and subscribes to nothing when KANGENTIC_EVENTS_PATH is unset', async () => {
    delete process.env.KANGENTIC_EVENTS_PATH;
    const plugin = await loadPlugin();
    const subscribe = vi.fn();
    const hook = vi.fn();
    const cleanup = await plugin.setup({ event: { subscribe }, tool: { hook } });
    expect(cleanup).toBeUndefined();
    expect(subscribe).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
    expect(fs.existsSync(eventsPath)).toBe(false);
  });

  it('replays a real OpenCode 2.2.5 capture (a rejected .env read) through setup into the expected lines', async () => {
    const fixturePath = path.resolve(__dirname, '../fixtures/opencode-v2-plugin-events.jsonl');
    const records = fs.readFileSync(fixturePath, 'utf-8').split('\n').filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { kind: 'event' | 'execute.before' | 'execute.after'; payload: unknown });
    expect(records.map((record) => record.kind)).toContain('execute.before');
    expect(records.map((record) => record.kind)).toContain('execute.after');

    const plugin = await loadPlugin();
    const hooks = new Map<string, (event: unknown) => void>();
    let release: () => void = () => undefined;
    const delivered = new Promise<void>((resolve) => { release = resolve; });
    const ctx = {
      event: {
        subscribe: () => (async function* () {
          // setup registers its tool hooks after it starts the subscription.
          while (hooks.size < 2) await new Promise((resolve) => setTimeout(resolve, 0));
          for (const record of records) {
            if (record.kind === 'event') yield record.payload;
            else hooks.get(record.kind)?.(record.payload);
          }
          release();
        })(),
      },
      tool: { hook: async (name: string, handler: (event: unknown) => void) => { hooks.set(name, handler); } },
    };
    const cleanup = await plugin.setup(ctx);
    await delivered;
    cleanup?.();

    const written = fs.readFileSync(eventsPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as PluginEventLine);
    expect(written.map((line) => line.type)).toEqual([
      'session_start', 'prompt', 'tool_start', 'idle', 'tool_end', 'notification', 'idle',
    ]);
    expect(JSON.parse(written[0].hookContext ?? '{}')).toEqual({ sessionID: 'ses_e60042ee8ffeAy5Cq2RJH2s4gd' });
    expect(written[2]).toMatchObject({ tool: 'read', detail: '.env' });
    expect(written[3]).toMatchObject({ detail: 'permission', waitKind: 'approval' });
    expect(written[4]).toMatchObject({ tool: 'read' });
    expect(written[5]).toMatchObject({ detail: 'permission.replied' });
  });

  it('writes the lines a turn with a tool produces, in order, through setup', async () => {
    const plugin = await loadPlugin();
    const hooks = new Map<string, (event: unknown) => void>();
    const events = [
      { type: 'session.execution.started', data: { sessionID: SESSION } },
      { type: 'session.execution.succeeded', data: { sessionID: SESSION } },
    ];
    let release: () => void = () => undefined;
    const delivered = new Promise<void>((resolve) => { release = resolve; });
    const ctx = {
      event: {
        subscribe: () => (async function* () {
          // setup registers its tool hooks after it starts the subscription.
          while (hooks.size < 2) await new Promise((resolve) => setTimeout(resolve, 0));
          yield events[0];
          hooks.get('execute.before')?.({ tool: 'shell', sessionID: SESSION, input: { command: 'ls' } });
          hooks.get('execute.after')?.({ tool: 'shell', sessionID: SESSION, status: 'completed' });
          yield events[1];
          release();
        })(),
      },
      tool: { hook: async (name: string, handler: (event: unknown) => void) => { hooks.set(name, handler); } },
    };
    const cleanup = await plugin.setup(ctx);
    await delivered;
    cleanup?.();
    const written = fs.readFileSync(eventsPath, 'utf-8').trim().split('\n').map((line) => (JSON.parse(line) as PluginEventLine).type);
    expect(written).toEqual(['session_start', 'prompt', 'tool_start', 'tool_end', 'idle']);
  });
});

/**
 * Sentry DESKTOP-3A came back from OpenCode 2.0.23 and 2.2.5 on macOS with no
 * plugin line at all. Real 2.0.23, 2.2.5 and 2.4.1 were then run from a project
 * root and a linked worktree, through the spawn's own `--standalone --prompt`
 * TUI: each loaded this plugin and wrote the whole turn. The fixtures are those
 * runs, scrubbed: every top-level `ctx` key, the members the plugin reads, and
 * each event and tool hook in the order the plugin got them.
 */
describe('the OpenCode 2 activity plugin on each recorded version', () => {
  interface RecordedContext {
    topLevelKeys: string[];
    app: Record<string, string>;
    event: Record<string, string>;
    tool: Record<string, string>;
    model?: Record<string, string>;
    subscribeReturns: { asyncIterable: boolean; thenable: boolean };
  }
  type Recorded = { kind: 'event' | 'execute.before' | 'execute.after'; payload: unknown };

  const contexts = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/opencode-v2-plugin-contexts.json'), 'utf-8')) as {
    versions: Record<string, RecordedContext>;
  }).versions;

  function recordsOf(version: string): Recorded[] {
    const file = version === '2.2.5' ? 'opencode-v2-plugin-events.jsonl' : `opencode-v2-plugin-events-${version}.jsonl`;
    return fs.readFileSync(path.resolve(__dirname, '../fixtures', file), 'utf-8').split('\n')
      .filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Recorded);
  }

  /** A ctx with the recorded shape, whose subscription replays the version's records. */
  function contextFor(version: string, records: Recorded[], onDone: () => void): Record<string, unknown> {
    const recorded = contexts[version];
    const hooks = new Map<string, (event: unknown) => void>();
    const ctx: Record<string, unknown> = {};
    for (const key of recorded.topLevelKeys) ctx[key] = {};
    ctx.app = { name: 'opencode', version, channel: 'latest' };
    ctx.event = {
      subscribe: () => (async function* () {
        while (hooks.size < 2) await new Promise((resolve) => setTimeout(resolve, 0));
        for (const record of records) {
          if (record.kind === 'event') yield record.payload;
          else hooks.get(record.kind)?.(record.payload);
        }
        onDone();
      })(),
    };
    ctx.tool = { hook: async (name: string, handler: (event: unknown) => void) => { hooks.set(name, handler); } };
    return ctx;
  }

  it('recorded the contract the plugin relies on, the same on every version', () => {
    expect(Object.keys(contexts).sort()).toEqual(['2.0.23', '2.2.5', '2.4.1', '2.4.5']);
    for (const recorded of Object.values(contexts)) {
      expect(recorded.event.subscribe).toBe('function(1)');
      expect(recorded.tool.hook).toBe('function(2)');
      expect(recorded.subscribeReturns).toEqual({ asyncIterable: true, thenable: false });
      expect(recorded.app.version).toBe('string');
      expect(recorded.topLevelKeys).toContain('model');
    }
    // The catalog lookup (a session's context size and name, and discovery's
    // variants) calls `ctx.model.list`; 2.4.5 is the version its members were recorded on.
    expect(contexts['2.4.5'].model?.list).toBe('function(2)');
  });

  it.each(['2.0.23', '2.4.1'])('writes the whole turn OpenCode %s handed it, from a linked worktree', async (version) => {
    const plugin = await loadPlugin();
    let release: () => void = () => undefined;
    const delivered = new Promise<void>((resolve) => { release = resolve; });
    const cleanup = await plugin.setup(contextFor(version, recordsOf(version), release));
    await delivered;
    cleanup?.();

    const written = fs.readFileSync(eventsPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as PluginEventLine);
    expect(written.map((line) => line.type)).toEqual(['session_start', 'prompt', 'tool_start', 'tool_end', 'idle']);
    expect(written[2]).toMatchObject({ tool: 'read', detail: 'README.md' });
    // The model the run's own step named (2.4.1 ran its turn on OpenCode's free model, not the probe's stub).
    const step = recordsOf(version).find((record) => (record.payload as { type?: string }).type === 'session.step.started');
    const model = (step?.payload as { data: { model: { id: string; providerID: string } } }).data.model;
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf-8')).model).toEqual({ id: `${model.providerID}/${model.id}` });
  });

  it.each(['2.0.23', '2.2.5', '2.4.1'])('leaves a load marker beside the events file on %s: set up, then its first event', async (version) => {
    const plugin = await loadPlugin();
    let release: () => void = () => undefined;
    const delivered = new Promise<void>((resolve) => { release = resolve; });
    const before = Date.now();
    const cleanup = await plugin.setup(contextFor(version, recordsOf(version), release));
    await delivered;
    cleanup?.();

    const marker = JSON.parse(fs.readFileSync(path.join(directory, 'opencode-plugin.json'), 'utf-8')) as Record<string, unknown>;
    expect(marker).toMatchObject({ kangenticOpenCodePlugin: 1, major: 2 });
    expect(marker.setupAt).toBeGreaterThanOrEqual(before);
    expect(marker.firstEventAt).toBeGreaterThanOrEqual(marker.setupAt as number);
  });

  it('marks a setup whose subscription never delivers, so a silent load reads apart from no load', async () => {
    const plugin = await loadPlugin();
    const cleanup = await plugin.setup({
      app: { version: '2.4.1' },
      event: { subscribe: () => (async function* () { await new Promise(() => undefined); })() },
      tool: { hook: async () => undefined },
    });
    const marker = JSON.parse(fs.readFileSync(path.join(directory, 'opencode-plugin.json'), 'utf-8')) as Record<string, unknown>;
    cleanup?.();
    expect(typeof marker.setupAt).toBe('number');
    expect(marker.firstEventAt).toBeNull();
  });

  it('writes no marker with no events path, as for an OpenCode started outside a Kangentic session', async () => {
    delete process.env.KANGENTIC_EVENTS_PATH;
    const plugin = await loadPlugin();
    await plugin.setup({ event: { subscribe: vi.fn() }, tool: { hook: vi.fn() } });
    expect(fs.existsSync(path.join(directory, 'opencode-plugin.json'))).toBe(false);
  });
});

/**
 * Subagents, compaction and telemetry, from the 2.2.5 event schema
 * (`packages/schema/src/session-event.ts`, `token-usage.ts`, `model.ts`): a
 * child session's `session.created` carries `parentID`; `session.step.started`
 * carries the `Model.Ref` and `session.step.ended` the step's `cost` and
 * `tokens`. Built from the schema, not from a captured run.
 */
describe('createV2SessionTracker', () => {
  const CHILD = 'ses_child0000000000000000000';
  interface Tracker {
    onEvent(event: unknown, now?: number): Array<Record<string, unknown>>;
    toolStart(hookEvent: unknown, now?: number): Record<string, unknown>;
    toolEnd(hookEvent: unknown, now?: number): Record<string, unknown>;
    takeStatusChange(): boolean;
    status(): Record<string, unknown> | null;
  }
  async function createTracker(): Promise<Tracker> {
    const plugin = await loadPlugin() as unknown as { helpers: { createV2SessionTracker(): Tracker } };
    return plugin.helpers.createV2SessionTracker();
  }
  const types = (lines: Array<Record<string, unknown>>) => lines.map(({ ts: _ts, hookContext: _hookContext, ...rest }) => rest);

  it('reads a child session as a subagent, never as the task\'s own start or idle', async () => {
    const tracker = await createTracker();
    const lines = [
      { type: 'session.execution.started', data: { sessionID: SESSION } },
      { type: 'session.created', data: { sessionID: CHILD, parentID: SESSION, projectID: 'prj', title: 'Explore' } },
      { type: 'session.execution.started', data: { sessionID: CHILD } },
      { type: 'session.execution.succeeded', data: { sessionID: CHILD } },
      { type: 'session.execution.succeeded', data: { sessionID: SESSION } },
    ].flatMap((event) => tracker.onEvent(event, 1));
    expect(types(lines)).toEqual([
      { type: 'session_start' },
      { type: 'prompt' },
      { type: 'subagent_start', subagentId: CHILD },
      { type: 'subagent_stop', subagentId: CHILD },
      { type: 'idle' },
    ]);
    expect(tracker.toolStart({ tool: 'grep', sessionID: CHILD, input: { pattern: 'x' } }, 1)).toMatchObject({ type: 'tool_start', subagentId: CHILD });
  });

  it('passes on a subagent\'s question, and its answer, as the task\'s wait', async () => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.created', data: { sessionID: CHILD, parentID: SESSION } }, 1);
    const form = { id: 'frm_child', sessionID: CHILD, title: 'Questions', metadata: { kind: 'question' }, fields: [] };
    expect(types(tracker.onEvent({ type: 'form.created', data: { form } }, 1)))
      .toEqual([{ type: 'idle', detail: 'permission', waitKind: 'question' }]);
    expect(types(tracker.onEvent({ type: 'form.cancelled', data: { id: 'frm_child', sessionID: CHILD } }, 1)))
      .toEqual([{ type: 'notification', detail: 'form.cancelled' }]);
  });

  it.each([
    ['permission.asked', { type: 'permission.asked', data: { sessionID: SESSION } }, 'approval'],
    ['question form', { type: 'form.created', data: { form: { id: 'frm_root', sessionID: SESSION, metadata: { kind: 'question' }, fields: [] } } }, 'question'],
  ])('keeps a subagent open through the root\'s %s wait and the root\'s idle, until the subagent ends', async (_name, asked, waitKind) => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.execution.started', data: { sessionID: SESSION } }, 1);
    expect(types(tracker.onEvent({ type: 'session.created', data: { sessionID: CHILD, parentID: SESSION } }, 1)))
      .toEqual([{ type: 'subagent_start', subagentId: CHILD }]);

    // The root waits on the user while its subagent still runs: the wait is not the turn's end.
    expect(types(tracker.onEvent(asked, 1))).toEqual([{ type: 'idle', detail: 'permission', waitKind }]);

    // OpenCode 2.4 runs a subagent in the background: the root's turn ends first, and the child goes on.
    expect(types(tracker.onEvent({ type: 'session.execution.succeeded', data: { sessionID: SESSION } }, 1))).toEqual([{ type: 'idle' }]);
    expect(types(tracker.onEvent({ type: 'session.execution.succeeded', data: { sessionID: CHILD } }, 1)))
      .toEqual([{ type: 'subagent_stop', subagentId: CHILD }]);
  });

  /** A captured 2.4.5 event stream (`{ kind: 'event', payload }` lines), as the plugin's subscription hands it. */
  function captured245(name: 'question' | 'subagent'): unknown[] {
    return fs.readFileSync(path.resolve(__dirname, '../fixtures', `opencode-v2-plugin-events-2.4.5-${name}.jsonl`), 'utf-8')
      .split('\n').filter((line) => line.trim().length > 0)
      .map((line) => (JSON.parse(line) as { payload: unknown }).payload);
  }

  it('replays a real 2.4.5 question: the form opens the wait and its answer ends it, before the turn ends', async () => {
    const tracker = await createTracker();
    const lines = types(captured245('question').flatMap((event) => tracker.onEvent(event, 1)));
    expect(lines).toEqual([
      { type: 'session_start' },
      { type: 'prompt' },
      { type: 'idle', detail: 'permission', waitKind: 'question' },
      { type: 'notification', detail: 'form.replied' },
      { type: 'idle' },
    ]);
  });

  it('replays a real 2.4.5 background subagent: the child stays open past the root\'s idle and stops at its own end', async () => {
    const tracker = await createTracker();
    const events = captured245('subagent');
    const child = (events.find((event) => (event as { type: string }).type === 'session.created') as { data: { sessionID: string } }).data.sessionID;
    const lines = types(events.flatMap((event) => tracker.onEvent(event, 1)));
    expect(lines).toEqual([
      { type: 'session_start' },
      { type: 'prompt' },
      { type: 'subagent_start', subagentId: child },
      // The root's first turn ends while the child still runs.
      { type: 'idle' },
      { type: 'subagent_stop', subagentId: child },
      // The child's result wakes the root for a second turn.
      { type: 'prompt' },
      { type: 'idle' },
    ]);
  });

  it('writes a compaction of the root', async () => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.execution.started', data: { sessionID: SESSION } }, 1);
    expect(types(tracker.onEvent({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'auto' } }, 1)))
      .toEqual([{ type: 'compact' }]);
  });

  it('keeps telemetry from the root\'s steps, and cost from every session', async () => {
    const tracker = await createTracker();
    expect(tracker.status()).toBeNull();
    const step = (sessionID: string, messageID: string, cost: number, input: number) => ({
      type: 'session.step.ended',
      data: { sessionID, assistantMessageID: messageID, finish: 'stop', cost, tokens: { input, output: 10, reasoning: 2, cache: { read: 100, write: 5 } } },
    });
    tracker.onEvent({ type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', agent: 'build', model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, started: 1 } }, 1);
    tracker.onEvent({ type: 'session.created', data: { sessionID: CHILD, parentID: SESSION } }, 1);
    tracker.onEvent(step(SESSION, 'msg_1', 0.01, 300), 1);
    tracker.onEvent(step(CHILD, 'msg_c1', 0.002, 9000), 1);
    tracker.onEvent(step(SESSION, 'msg_2', 0.02, 400), 1);
    expect(tracker.takeStatusChange()).toBe(true);
    expect(tracker.status()).toEqual({
      kangenticOpenCodeStatus: 1,
      model: { id: 'anthropic/claude-sonnet-4-5' },
      contextLimit: 0,
      context: { input: 400, output: 10, reasoning: 2, cacheRead: 100, cacheWrite: 5 },
      totals: { input: 700, output: 20, reasoning: 4, cacheRead: 200, cacheWrite: 10 },
      costUsd: expect.closeTo(0.032, 10),
    });
  });

  it('adds a compaction\'s cost whether it ended or failed, and counts a failed step like an ended one', async () => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', model: { id: 'm', providerID: 'p' } } }, 1);
    tracker.onEvent({ type: 'session.compaction.ended', data: { sessionID: SESSION, cost: 0.1 } }, 1);
    tracker.onEvent({ type: 'session.compaction.failed', data: { sessionID: SESSION, cost: 0.2 } }, 1);
    tracker.onEvent({
      type: 'session.step.failed',
      data: { sessionID: SESSION, assistantMessageID: 'msg_1', cost: 0.4, tokens: { input: 30, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } },
    }, 1);
    const status = tracker.status() as { costUsd: number; totals: { input: number }; context: { input: number } };
    expect(status.costUsd).toBeCloseTo(0.7, 10);
    expect(status.totals.input).toBe(30);
    expect(status.context.input).toBe(30);
  });

  it('keeps the root\'s shown model when a child\'s step starts, and carries the child id on its tool end', async () => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', model: { id: 'big', providerID: 'p' } } }, 1);
    tracker.onEvent({ type: 'session.created', data: { sessionID: CHILD, parentID: SESSION } }, 1);
    tracker.onEvent({ type: 'session.step.started', data: { sessionID: CHILD, assistantMessageID: 'msg_c', model: { id: 'small', providerID: 'p' } } }, 1);
    expect(tracker.status()).toMatchObject({ model: { id: 'p/big' } });
    expect(tracker.toolEnd({ tool: 'grep', sessionID: CHILD }, 1)).toMatchObject({ type: 'tool_end', subagentId: CHILD });
    expect(tracker.toolEnd({ tool: 'grep', sessionID: SESSION }, 1)).not.toHaveProperty('subagentId');
  });

  it('starts a continued child again after it stopped, and stops it on a failed or interrupted run', async () => {
    const tracker = await createTracker();
    tracker.onEvent({ type: 'session.created', data: { sessionID: CHILD, parentID: SESSION } }, 1);
    tracker.onEvent({ type: 'session.execution.succeeded', data: { sessionID: CHILD } }, 1);
    for (const endType of ['session.execution.failed', 'session.execution.interrupted']) {
      expect(types(tracker.onEvent({ type: 'session.execution.started', data: { sessionID: CHILD } }, 1)))
        .toEqual([{ type: 'subagent_start', subagentId: CHILD }]);
      expect(types(tracker.onEvent({ type: endType, data: { sessionID: CHILD } }, 1)))
        .toEqual([{ type: 'subagent_stop', subagentId: CHILD }]);
    }
  });

  it('opens a never-seen session with its start before the compaction', async () => {
    const tracker = await createTracker();
    const lines = tracker.onEvent({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'auto' } }, 1);
    expect(types(lines)).toEqual([{ type: 'session_start' }, { type: 'compact' }]);
    expect(JSON.parse(lines[0].hookContext as string)).toEqual({ sessionID: SESSION });
  });

  it('reports a status change for a new step model only, not for the same model again', async () => {
    const tracker = await createTracker();
    const started = (id: string) => ({ type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', model: { id, providerID: 'p' } } });
    tracker.onEvent(started('one'), 1);
    expect(tracker.takeStatusChange()).toBe(true);
    tracker.onEvent(started('one'), 1);
    expect(tracker.takeStatusChange()).toBe(false);
    tracker.onEvent(started('two'), 1);
    expect(tracker.takeStatusChange()).toBe(true);
  });

  it('writes status.json beside the events file from the subscription', async () => {
    const plugin = await loadPlugin();
    const events = [
      { type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', agent: 'build', model: { id: 'gpt-5', providerID: 'openai' }, started: 1 } },
      { type: 'session.step.ended', data: { sessionID: SESSION, assistantMessageID: 'msg_1', finish: 'stop', cost: 0.5, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } },
    ];
    let delivered: () => void = () => undefined;
    const done = new Promise<void>((resolve) => { delivered = resolve; });
    const ctx = {
      event: {
        subscribe: () => (async function* () {
          for (const event of events) yield event;
          delivered();
        })(),
      },
      tool: { hook: async () => undefined },
    };
    const cleanup = await plugin.setup(ctx);
    await done;
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, 'status.json'))).toBe(true));
    cleanup?.();
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf-8')).model).toEqual({ id: 'openai/gpt-5' });
  });
});

/**
 * OpenCode's own model catalog, which 2.4.5 hands a plugin as `ctx.model.list`
 * (`{ location, data: Model.Info[] }`, `packages/schema/src/model.ts`). It gives a
 * session its context size and model name, and discovery each model's variants.
 * The entry below has the fields that 2.4.5 listed for the rig's stub model,
 * and a `settings` field holding a credential, which must not be copied.
 */
describe('the OpenCode 2 model catalog', () => {
  const STUB_MODEL = {
    id: 'stub-model',
    modelID: 'stub-model',
    providerID: 'stub',
    name: 'stub-model',
    variants: [{ id: 'default', settings: {} }, { id: 'low', settings: { reasoningEffort: 'low' } }, { id: 'high', settings: { reasoningEffort: 'high' } }],
    limit: { context: 64000, input: 0, output: 8000 },
    settings: { apiKey: 'sk-not-copied' },
  };
  const FAST_MODEL = { ...STUB_MODEL, id: 'stub-model-fast', name: 'Stub Fast', variants: [], limit: { context: 32000 } };
  const listed = { location: { directory: '/work' }, data: [STUB_MODEL, FAST_MODEL] };

  interface CatalogHelpers {
    catalogEntries(listed: unknown): Array<Record<string, unknown>>;
    catalogEntryFor(entries: Array<Record<string, unknown>>, reference: { key: string }): Record<string, unknown> | null;
    createV2SessionTracker(): {
      onEvent(event: unknown, now?: number): unknown[];
      takeStatusChange(): boolean;
      status(): Record<string, unknown> | null;
      modelRef(): { key: string; providerID: string; id: string } | null;
      noteModelInfo(key: string, info: Record<string, unknown> | null): void;
    };
  }
  const helpersOf = async (): Promise<CatalogHelpers> => (await loadPlugin() as unknown as { helpers: CatalogHelpers }).helpers;
  const stepOn = (id: string) => ({ type: 'session.step.started', data: { sessionID: SESSION, assistantMessageID: 'msg_1', model: { id, providerID: 'stub' } } });

  it('copies each model\'s id, name, variant ids and context, and nothing of its settings', async () => {
    const { catalogEntries } = await helpersOf();
    const entries = catalogEntries(listed);
    expect(entries).toEqual([
      { id: 'stub/stub-model', name: 'stub-model', variants: ['low', 'high'], context: 64000 },
      { id: 'stub/stub-model-fast', modelId: 'stub/stub-model', name: 'Stub Fast', variants: [], context: 32000 },
    ]);
    expect(JSON.stringify(entries)).not.toContain('sk-not-copied');
    expect(catalogEntries([STUB_MODEL])).toHaveLength(1);
    expect(catalogEntries({ data: [{ id: 'no-provider' }] })).toEqual([]);
  });

  it('finds a step\'s model by its own id first, then by the base id a faster one shares', async () => {
    const { catalogEntries, catalogEntryFor } = await helpersOf();
    const entries = catalogEntries(listed);
    expect(catalogEntryFor(entries, { key: 'stub/stub-model' })?.name).toBe('stub-model');
    expect(catalogEntryFor(entries, { key: 'stub/stub-model-fast' })?.name).toBe('Stub Fast');
    expect(catalogEntryFor(entries.slice(1), { key: 'stub/stub-model' })?.name).toBe('Stub Fast');
    expect(catalogEntryFor(entries, { key: 'stub/other' })).toBeNull();
  });

  it('writes the size and name once the catalog answers for the model the root runs on', async () => {
    const { createV2SessionTracker } = await helpersOf();
    const tracker = createV2SessionTracker();
    tracker.onEvent(stepOn('stub-model'), 1);
    expect(tracker.modelRef()).toEqual({ key: 'stub/stub-model', providerID: 'stub', id: 'stub-model' });
    tracker.takeStatusChange();
    expect(tracker.status()).toMatchObject({ model: { id: 'stub/stub-model' }, contextLimit: 0 });

    // An answer for another model changes nothing written.
    tracker.noteModelInfo('stub/other', { name: 'Other', context: 1 });
    expect(tracker.takeStatusChange()).toBe(false);
    tracker.noteModelInfo('stub/stub-model', { name: 'stub-model', context: 64000 });
    expect(tracker.takeStatusChange()).toBe(true);
    expect(tracker.status()).toMatchObject({ model: { id: 'stub/stub-model', name: 'stub-model' }, contextLimit: 64000 });
    // An unknown answer keeps the size unknown.
    tracker.onEvent(stepOn('unlisted'), 1);
    tracker.noteModelInfo('stub/unlisted', null);
    expect(tracker.status()).toMatchObject({ model: { id: 'stub/unlisted' }, contextLimit: 0 });
  });

  it('asks the catalog once per model and writes the size into status.json', async () => {
    const plugin = await loadPlugin();
    const list = vi.fn(async () => listed);
    let delivered: () => void = () => undefined;
    const done = new Promise<void>((resolve) => { delivered = resolve; });
    const cleanup = await plugin.setup({
      location: { directory: '/work' },
      model: { list },
      event: {
        subscribe: () => (async function* () {
          yield stepOn('stub-model');
          yield stepOn('stub-model');
          delivered();
        })(),
      },
      tool: { hook: async () => undefined },
    });
    await done;
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf-8')).contextLimit).toBe(64000));
    cleanup?.();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ location: { directory: '/work' } });
  });

  it('in catalog mode writes the catalog, rewrites it when a provider arrives, and writes no session files', async () => {
    const catalogFile = path.join(directory, 'opencode-catalog.json');
    vi.stubEnv('KANGENTIC_OPENCODE_CATALOG_PATH', catalogFile);
    const plugin = await loadPlugin();
    let answer: unknown = { data: [FAST_MODEL] };
    let sendUpdate: () => void = () => undefined;
    const update = new Promise<void>((resolve) => { sendUpdate = resolve; });
    const hook = vi.fn();
    const cleanup = await plugin.setup({
      model: { list: async () => answer },
      event: {
        subscribe: () => (async function* () {
          await update;
          yield { type: 'provider.updated', data: {} };
        })(),
      },
      tool: { hook },
    });
    const ids = () => (JSON.parse(fs.readFileSync(catalogFile, 'utf-8')) as { models: Array<{ id: string }> }).models.map((entry) => entry.id);
    expect(ids()).toEqual(['stub/stub-model-fast']);

    answer = listed;
    sendUpdate();
    await vi.waitFor(() => expect(ids()).toEqual(['stub/stub-model', 'stub/stub-model-fast']));
    cleanup?.();
    expect(hook).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual(['opencode-catalog.json']);
  });

  it('writes the catalog of a real 2.4.5 `ctx.model.list` answer with its variants in order and no settings', async () => {
    const recorded = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/opencode-v2-model-list-2.4.5.json'), 'utf-8')) as { data: Array<Record<string, unknown>> };
    // The recorded answer lists no "default" variant, so one is added to a copy of a model to see it dropped.
    const withDefault = recorded.data.map((model) => (model.id === 'stub-model'
      ? { ...model, variants: [{ id: 'default', settings: {} }, ...(model.variants as unknown[])] }
      : model));
    const catalogFile = path.join(directory, 'opencode-catalog.json');
    vi.stubEnv('KANGENTIC_OPENCODE_CATALOG_PATH', catalogFile);
    const plugin = await loadPlugin();
    const cleanup = await plugin.setup({
      model: { list: async () => ({ ...recorded, data: withDefault }) },
      event: { subscribe: () => (async function* () { /* no events */ })() },
      tool: { hook: async () => undefined },
    });
    cleanup?.();

    const raw = fs.readFileSync(catalogFile, 'utf-8');
    const written = JSON.parse(raw) as { models: Array<{ id: string; variants: string[]; context: number; name?: string }> };
    const byId = (id: string) => written.models.find((entry) => entry.id === id);
    expect(written.models).toHaveLength(3);
    expect(byId('opencode/seaglass-alpha-free')?.variants).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(byId('opencode/seaglass-alpha-free')?.context).toBe(1048576);
    expect(byId('opencode/big-pickle')?.variants).toEqual([]);
    expect(byId('stub/stub-model')?.variants).toEqual(['low', 'high']);
    // Nothing of a model's settings, where a provider's key and address live.
    for (const forbidden of ['settings', 'apiKey', 'baseURL', 'reasoningEffort', '127.0.0.1:18471', 'opencode.ai/inference']) {
      expect(raw).not.toContain(forbidden);
    }
  });

  it('leaves no temporary file behind when the rename onto the catalog path fails', async () => {
    // A directory at the catalog path makes the rename throw.
    const catalogFile = path.join(directory, 'opencode-catalog.json');
    fs.mkdirSync(catalogFile);
    vi.stubEnv('KANGENTIC_OPENCODE_CATALOG_PATH', catalogFile);
    const plugin = await loadPlugin();
    const cleanup = await plugin.setup({
      model: { list: async () => listed },
      event: { subscribe: () => (async function* () { /* no events */ })() },
      tool: { hook: async () => undefined },
    });
    cleanup?.();
    expect(fs.readdirSync(directory)).toEqual(['opencode-catalog.json']);
    expect(fs.statSync(catalogFile).isDirectory()).toBe(true);
  });

  describe('a model the catalog has not listed yet', () => {
    interface EventFeed {
      subscribe: () => AsyncGenerator<unknown>;
      push(event: unknown): void;
      close(): void;
    }
    function eventFeed(): EventFeed {
      const queue: unknown[] = [];
      let wake: (() => void) | null = null;
      let closed = false;
      return {
        push(event) { queue.push(event); wake?.(); },
        close() { closed = true; wake?.(); },
        subscribe: () => (async function* () {
          while (!closed) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => { wake = resolve; });
              continue;
            }
            yield queue.shift();
          }
        })(),
      };
    }
    /** Lets the plugin's promise chains settle: the lookup's answer and the status write that follows it. */
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const statusContext = (): number => JSON.parse(fs.readFileSync(path.join(directory, 'status.json'), 'utf-8')).contextLimit as number;

    async function startPlugin(list: ReturnType<typeof vi.fn>): Promise<{ feed: EventFeed; stop: () => void }> {
      const plugin = await loadPlugin();
      const feed = eventFeed();
      const cleanup = await plugin.setup({ location: { directory: '/work' }, model: { list }, event: { subscribe: feed.subscribe }, tool: { hook: async () => undefined } });
      return { feed, stop: () => { feed.close(); cleanup?.(); } };
    }

    it('is asked about again after a provider update, and the size lands in status.json', async () => {
      const list = vi.fn()
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValue(listed);
      const { feed, stop } = await startPlugin(list);
      feed.push(stepOn('stub-model'));
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await settle();
      feed.push({ type: 'provider.updated', data: {} });
      feed.push(stepOn('stub-model'));
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(statusContext()).toBe(64000));
      stop();
    });

    it('is not asked about again by another step alone', async () => {
      const list = vi.fn().mockResolvedValue({ data: [] });
      const { feed, stop } = await startPlugin(list);
      feed.push(stepOn('stub-model'));
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await settle();
      feed.push(stepOn('stub-model'));
      feed.push(stepOn('stub-model'));
      // A call that must not happen cannot be polled for: give a latent ask a budget, then count.
      await settle();
      expect(list).toHaveBeenCalledTimes(1);
      stop();
    });

    it('is asked about again by the next step when the update arrived while the first ask was still pending', async () => {
      let answerFirst: (value: unknown) => void = () => undefined;
      const list = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }))
        .mockResolvedValue(listed);
      const { feed, stop } = await startPlugin(list);
      feed.push(stepOn('stub-model'));
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      feed.push({ type: 'model.updated', data: {} });
      await settle();
      answerFirst({ data: [] });
      await settle();
      expect(list).toHaveBeenCalledTimes(1);
      feed.push(stepOn('stub-model'));
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(statusContext()).toBe(64000));
      stop();
    });
  });
});
