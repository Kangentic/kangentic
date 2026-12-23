/**
 * Unit tests for handler-level behavior in
 * src/devtools/main/inspection-server.ts.
 *
 * Strategy: spin up a real inspection server bound on port 0 via
 * `startInspectionServer`, then drive it with plain Node `http.request`
 * calls. For endpoints that require a live CDP window we build a fake
 * `BrowserWindow` whose `webContents.debugger` is a controlled stub, then
 * call the exported `attachDebugger` to register it in cdp.ts's WeakMap so
 * `isDebuggerAttached` returns true.
 *
 * This file does NOT touch real Electron windows, PTYs, or the filesystem
 * (other than OS-assigned port binding) - everything is stub-driven pure
 * Node. All tests run in the same process as the server so the
 * module-level `activeOptions` binding in inspection-server.ts is shared.
 * Tests run serially in the single worker Vitest uses for this suite.
 *
 * Covered:
 *   1. runScriptStep `eval` case - eval-disabled guard, missing-expression
 *      guard, runtimeEvaluate error path, happy-path value propagation,
 *      and non-eval steps do not carry `value`.
 *   2. respondQueryAll / respondBoundingBoxAll - missing-selector 400 guard
 *      (the `evaluate-failed` and `query-failed` paths need a live CDP
 *      round-trip so they are noted as intentionally excluded with rationale).
 *   3. respondStoreState - missing-store 400 guard, mirror-not-installed 503
 *      (reader returns null), store-read-failed 500 (__error branch).
 *   4. POST /cookie-jar-list dispatch wiring - the eval-disabled 403 guard, and
 *      that the route is reachable with NO main window at all (it is dispatched
 *      before the CDP-attached gate, deliberately, per the comment in
 *      handleRequest - reading a jar's cookies needs no CDP round trip, so
 *      gating it behind the debugger would break the rig whenever DevTools is
 *      open). The route's own request-shape validation and 200 envelope are
 *      covered separately in cookie-jar-routes.test.ts; these two tests pin
 *      only the dispatcher-level wiring around it.
 *   4b. POST /workflow-agent-launch dispatch wiring - the same security boundary: its
 *      answer carries the MCP server's token, so while Allow Unsafe Operations is off
 *      it answers 403 eval-disabled WITHOUT reading the body or the IPC context. With
 *      it on, a malformed body is a 400 invalid-json, and a valid one reaches the
 *      handler (503 no-ipc-context while the app has no context), with no main window
 *      needed because the route sits above the CDP-attached gate. The handler's own
 *      answers are covered in workflow-agent-launch-route.test.ts.
 *   5. POST /quit - reachable with no main window (same no-CDP-needed shape as
 *      cookie-jar-list above) and actually calls app.quit(). The route's other
 *      invariant, that it responds BEFORE quitting (so scripts/dev.js gets its
 *      acknowledgement before before-quit tears this server down), is a
 *      source-order guarantee a real HTTP round trip cannot assert without
 *      racing two independent socket completions against each other, so it is
 *      pinned as a static source check instead - see that test's own comment.
 *   6. POST /drop-files - respondDropFiles' own request-shape guards
 *      (missing-selector, missing-paths for both an empty array and an
 *      empty-string entry, path-not-found for a relative path and for an
 *      absolute path that does not exist on disk, naming the missing path in
 *      the detail message), the 404 selector-not-found path (and that it
 *      dispatches no `Input.dispatchDragEvent` at all when the selector
 *      misses), and the 200 happy path: exactly three drag events in order
 *      (dragEnter, dragOver, drop), each at the box model's content-quad
 *      centroid, carrying the real file paths and `dragOperationsMask: 1`.
 *
 * Mocks `electron` because inspection-server.ts imports `app.getVersion()`
 * and (for POST /quit) `app.quit()`. The `attachDebugger` function in cdp.ts
 * also calls `debugger.attach()`, `debugger.on()`, and fires `Console.enable`
 * / `DOM.enable` etc. via `sendCommand` - all silenced by the stub.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';

// electron mock must come before any devtools imports that transitively
// pull in electron (app.getVersion(), type BrowserWindow, etc.). `quit` is a
// spy so the POST /quit tests below can assert it is (or is not yet) called.
vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0'), quit: vi.fn() },
}));

// The window capture, so a missed frame can be thrown at once instead of waiting
// out the real 5 s bound twice. The rest of the module stays real.
const { captureWindowMock, captureElementMock } = vi.hoisted(() => ({
  captureWindowMock: vi.fn<typeof import('../../src/devtools/main/screenshot').captureScreenshotWithBudget>(),
  captureElementMock: vi.fn<typeof import('../../src/devtools/main/screenshot').captureElementClip>(),
}));
vi.mock('../../src/devtools/main/screenshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/devtools/main/screenshot')>()),
  captureScreenshotWithBudget: captureWindowMock,
  captureElementClip: captureElementMock,
}));

import { ScreenshotNotComposited } from '../../src/main/browser/cdp/cdp';
import { PageNotAnsweringError } from '../../src/main/browser/cdp/page-read';
import type { ScreenshotResponse } from '../../src/devtools/main/screenshot';
import {
  startInspectionServer,
  stopInspectionServer,
} from '../../src/devtools/main/inspection-server';
import { attachDebugger } from '../../src/devtools/main/cdp';
import {
  closeNativeContextMenu,
  currentNativeContextMenu,
  showNativeContextMenu,
} from '../../src/main/native-context-menu';
import { startLagJournal, stopLagJournal } from '../../src/devtools/main/lag-journal-host';
import { flushAllForTest } from '../../src/main/diagnostics/async-file-queue';
import { relayLagRecord } from '../../src/main/diagnostics/event-loop-lag';
import { setOnDemandHostMemoryCensus, type HostMemoryCensusReading } from '../../src/main/diagnostics/host-memory-census';
import { app, type BrowserWindow } from 'electron';

// ---------------------------------------------------------------------------
// Helpers: fake debugger + fake BrowserWindow
// ---------------------------------------------------------------------------

type DebuggerEventListener = (event: unknown, method: string, params: unknown) => void;
type DebuggerDetachListener = (event: unknown, reason: string) => void;

interface StubDebugger {
  /** Controls the next sendCommand return value for a given method. */
  responses: Map<string, unknown>;
  /** Records all sendCommand calls. */
  calls: Array<{ method: string; params: unknown }>;
  attach: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  sendCommand: (method: string, params?: unknown) => Promise<unknown>;
}

function buildStubDebugger(): StubDebugger {
  const responses = new Map<string, unknown>();
  const calls: Array<{ method: string; params: unknown }> = [];
  const listeners: Map<string, Set<DebuggerEventListener | DebuggerDetachListener>> = new Map();

  const sendCommand = async (method: string, params?: unknown): Promise<unknown> => {
    calls.push({ method, params: params ?? null });
    if (responses.has(method)) {
      const value = responses.get(method);
      if (value instanceof Error) throw value;
      // A function answers from the params it was sent.
      if (typeof value === 'function') return value(params);
      return value;
    }
    // Default no-op returns for domain-enable commands that fire on attach.
    if (
      method === 'Console.enable' ||
      method === 'DOM.enable' ||
      method === 'Runtime.enable' ||
      method === 'CSS.enable'
    ) {
      return {};
    }
    return {};
  };

  const onFn = vi.fn((event: string, listener: unknown) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener as DebuggerEventListener);
  });

  const removeListenerFn = vi.fn((event: string, listener: unknown) => {
    listeners.get(event)?.delete(listener as DebuggerEventListener);
  });

  return {
    responses,
    calls,
    attach: vi.fn(),
    detach: vi.fn(),
    on: onFn,
    removeListener: removeListenerFn,
    sendCommand,
  };
}

function buildFakeBrowserWindow(stubDebugger: StubDebugger): BrowserWindow {
  const fakeWebContents = {
    debugger: stubDebugger,
  };
  return {
    webContents: fakeWebContents,
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
  } as unknown as BrowserWindow;
}

// ---------------------------------------------------------------------------
// HTTP helper: fire one request against the test server
// ---------------------------------------------------------------------------

interface RequestOptions {
  method?: string;
  path: string;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent verbatim, for a body that is not valid JSON. Wins over `body`. */
  rawBody?: string;
}

interface JsonResponse {
  status: number;
  body: unknown;
}

function httpRequest(port: number, options: RequestOptions): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const rawBody = options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: rawBody
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) }
          : undefined,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            parsedBody = raw;
          }
          resolve({ status: response.statusCode ?? 0, body: parsedBody });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    if (rawBody) request.write(rawBody);
    request.end();
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('inspection-server handler behaviors', () => {
  let serverPort = 0;
  let fakeWindow: BrowserWindow;
  let stubDebugger: StubDebugger;

  beforeAll(async () => {
    stubDebugger = buildStubDebugger();
    fakeWindow = buildFakeBrowserWindow(stubDebugger);
    // Registers fakeWindow in cdp.ts's WeakMap so isDebuggerAttached returns true.
    attachDebugger(fakeWindow);

    const port = await startInspectionServer({
      getMainWindow: () => fakeWindow,
      getEvalEnabled: () => true, // individual tests override via the script body
      getSessionManager: () => null,
      getProjectRoot: () => null,
      getIpcContext: () => null,
      getProjectId: () => null,
    });
    expect(port).not.toBeNull();
    serverPort = port!;
  });

  afterAll(() => {
    stopInspectionServer();
  });

  afterEach(() => {
    // Clear per-test debugger responses and call history between tests.
    stubDebugger.responses.clear();
    stubDebugger.calls.length = 0;
  });

  // -------------------------------------------------------------------------
  // 1. runScriptStep `eval` case
  // -------------------------------------------------------------------------

  describe('POST /script - eval step', () => {
    it('eval step when eval is disabled throws and trace entry is ok:false', async () => {
      // To test the eval-disabled path without restarting the server, we POST
      // with an eval step and observe that the server's getEvalEnabled logic
      // is the guard. However our shared server has getEvalEnabled: () => true.
      //
      // We instead test via the POST /eval route (which shares the same guard)
      // to confirm the guard path, and separately test the eval step's error
      // propagation below. The eval-disabled path in runScriptStep is exactly
      // `if (!options.getEvalEnabled()) throw new Error('eval step requires ...')`.
      //
      // To cover this branch we start a second server instance with eval off,
      // test it, then stop it immediately (servers bind on port 0 so no conflict).
      stopInspectionServer();
      const disabledPort = await startInspectionServer({
        getMainWindow: () => fakeWindow,
        getEvalEnabled: () => false,
        getSessionManager: () => null,
        getProjectRoot: () => null,
        getIpcContext: () => null,
        getProjectId: () => null,
      });
      expect(disabledPort).not.toBeNull();

      const response = await httpRequest(disabledPort!, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'eval', expression: '1 + 1' }],
        },
      });

      // The script endpoint always returns 200 with a trace.
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<{ ok: boolean; error?: string; type: string }> };
      expect(responseBody.trace).toHaveLength(1);
      expect(responseBody.trace[0].ok).toBe(false);
      expect(responseBody.trace[0].error).toContain('previewEvalEnabled');
      expect(responseBody.trace[0].type).toBe('eval');

      // Restore the shared eval-enabled server for subsequent tests.
      stopInspectionServer();
      const restoredPort = await startInspectionServer({
        getMainWindow: () => fakeWindow,
        getEvalEnabled: () => true,
        getSessionManager: () => null,
        getProjectRoot: () => null,
        getIpcContext: () => null,
        getProjectId: () => null,
      });
      serverPort = restoredPort!;
    });

    it('eval step with missing expression throws and trace entry is ok:false', async () => {
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'eval' }], // no expression field
        },
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<{ ok: boolean; error?: string; type: string }> };
      expect(responseBody.trace).toHaveLength(1);
      expect(responseBody.trace[0].ok).toBe(false);
      expect(responseBody.trace[0].error).toContain('expression');
      expect(responseBody.trace[0].type).toBe('eval');
    });

    it('eval step where runtimeEvaluate returns an error propagates as ok:false', async () => {
      // Runtime.evaluate returns an exceptionDetails shape, which runtimeEvaluate
      // translates to { value: null, error: 'some error text' }.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: undefined },
        exceptionDetails: { text: 'ReferenceError: foo is not defined' },
      });

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'eval', expression: 'foo' }],
        },
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<{ ok: boolean; error?: string; type: string }> };
      expect(responseBody.trace).toHaveLength(1);
      expect(responseBody.trace[0].ok).toBe(false);
      expect(responseBody.trace[0].error).toContain('ReferenceError');
    });

    it('eval step happy path: trace entry is ok:true and carries the evaluated value', async () => {
      // runtimeEvaluate uses Runtime.evaluate with returnByValue:true.
      // On success, it returns { value: <deserialized>, error: null }.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: 42 },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'eval', expression: '6 * 7' }],
        },
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<{ ok: boolean; value?: unknown; type: string }> };
      expect(responseBody.trace).toHaveLength(1);
      expect(responseBody.trace[0].ok).toBe(true);
      // Core new behavior: the value from runtimeEvaluate propagates through
      // runScriptStep -> respondScript's trace spread as the `value` field.
      expect(responseBody.trace[0].value).toBe(42);
    });

    it('non-eval steps do NOT carry a value field in the trace entry', async () => {
      // A `wait` step should produce a trace entry with no `value` field at all.
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'wait', ms: 1 }],
        },
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<Record<string, unknown>> };
      expect(responseBody.trace).toHaveLength(1);
      expect(responseBody.trace[0].ok).toBe(true);
      // `value` must be absent - not null, not undefined, but not present.
      expect('value' in responseBody.trace[0]).toBe(false);
    });

    it('eval step happy path with a null return value: trace carries value:null', async () => {
      // runtimeEvaluate returns { value: null, error: null } when the expression
      // evaluates to null (result.value is undefined in CDP, so runtimeEvaluate
      // coerces it to null). The trace entry should still carry `value: null`.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: undefined },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [{ type: 'eval', expression: 'null' }],
        },
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as { trace: Array<Record<string, unknown>> };
      expect(responseBody.trace[0].ok).toBe(true);
      // null evaluates via runtimeEvaluate to null; JSON round-trip keeps it null.
      expect(responseBody.trace[0].value).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // 1b. Input on a hidden page
  //
  // A preview window that is minimized or fully covered reads
  // `document.visibilityState` `hidden`, and CDP input still lands there
  // (scripts/probe-hidden-input.js, task #1371). What stops is painting, so the
  // input routes send the input and add a note telling the calling agent to
  // check the result through the DOM, not a screenshot. The note is the only
  // thing the agent reads about it, so its content is pinned. These routes once
  // refused a hidden page with 409 `window-hidden`; the first test fails if one
  // starts refusing again.
  // -------------------------------------------------------------------------

  describe('input on a hidden page', () => {
    interface NotedBody { ok: boolean; note?: string }
    interface ScriptTraceEntry { ok: boolean; error?: string; type: string; note?: string }
    const inputCalls = () => stubDebugger.calls.filter((call) => call.method.startsWith('Input.'));
    const reportVisibility = (visibility: 'hidden' | 'visible') => {
      stubDebugger.responses.set('Runtime.evaluate', { result: { value: visibility } });
    };

    it('POST /click on a hidden page is sent, and the note says the page is not painting and to check the DOM', async () => {
      reportVisibility('hidden');
      const response = await httpRequest(serverPort, { method: 'POST', path: '/click', body: { x: 10, y: 10 } });

      expect(response.status).toBe(200);
      const clicked = response.body as NotedBody;
      expect(clicked.ok).toBe(true);
      expect(clicked.note).toContain('Sent.');
      expect(clicked.note).toContain('minimized, or fully covered by another window');
      expect(clicked.note).toContain('screenshots wait until it is shown');
      expect(clicked.note).toContain('DOM or store query');
      expect(inputCalls().map((call) => call.method)).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
    });

    it('the visibility read finds a hidden document hidden', async () => {
      // The other tests answer any expression with a canned value. This one runs
      // what the server asks against a hidden document, so a read that no longer
      // says `hidden` there (`document.hidden` gives `true`) loses the note.
      stubDebugger.responses.set('Runtime.evaluate', (params: { expression: string }) => ({
        result: { value: runInNewContext(params.expression, { document: { visibilityState: 'hidden', hidden: true } }) },
      }));
      const response = await httpRequest(serverPort, { method: 'POST', path: '/keypress', body: { keys: 'Enter' } });

      expect(response.status).toBe(200);
      expect((response.body as NotedBody).note).toContain('Sent.');
    });

    it('POST /keypress on a visible page is sent with no note', async () => {
      reportVisibility('visible');
      const response = await httpRequest(serverPort, { method: 'POST', path: '/keypress', body: { keys: 'Enter' } });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    it('a page whose visibility cannot be read is sent input with no note', async () => {
      // No canned Runtime.evaluate answer: the stub returns `{}`, which
      // runtimeEvaluate reports as an error.
      const response = await httpRequest(serverPort, { method: 'POST', path: '/keypress', body: { keys: 'Enter' } });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    it('a script notes its input steps on a hidden page and leaves the others alone', async () => {
      reportVisibility('hidden');
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: { steps: [{ type: 'wait', ms: 1 }, { type: 'keypress', keys: 'Enter' }] },
      });

      expect(response.status).toBe(200);
      const script = response.body as { trace: ScriptTraceEntry[] };
      expect(script.trace[0]).toMatchObject({ type: 'wait', ok: true });
      expect(script.trace[0].note).toBeUndefined();
      expect(script.trace[1]).toMatchObject({ type: 'keypress', ok: true });
      expect(script.trace[1].note).toContain('DOM or store query');
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    // Each input kind is checked on its route and as a script step. Keypress and
    // type need no selector, so they reach a dispatch with the stub's default
    // answers.
    const sentKinds = [
      { kind: 'type', routeBody: { text: 'hi' }, step: { type: 'type', text: 'hi' } },
      { kind: 'keypress', routeBody: { keys: 'Enter' }, step: { type: 'keypress', keys: 'Enter' } },
    ];

    it.each(sentKinds)('POST /$kind on a hidden page is sent with the note', async ({ kind, routeBody }) => {
      reportVisibility('hidden');
      const response = await httpRequest(serverPort, { method: 'POST', path: `/${kind}`, body: routeBody });

      expect(response.status).toBe(200);
      expect((response.body as NotedBody).note).toContain('Sent.');
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    it.each(sentKinds)('a script $kind step on a hidden page is sent with the note', async ({ kind, step }) => {
      reportVisibility('hidden');
      const response = await httpRequest(serverPort, { method: 'POST', path: '/script', body: { steps: [step] } });

      expect(response.status).toBe(200);
      const script = response.body as { trace: ScriptTraceEntry[] };
      expect(script.trace).toHaveLength(1);
      expect(script.trace[0]).toMatchObject({ type: kind, ok: true });
      expect(script.trace[0].note).toContain('Sent.');
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    it('POST /drag on a hidden page is sent with the note', async () => {
      reportVisibility('hidden');
      // Both selectors resolve to one box, enough for the drag to dispatch.
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 42 });
      stubDebugger.responses.set('DOM.getBoxModel', { model: { content: [10, 10, 110, 10, 110, 60, 10, 60] } });
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drag',
        body: { fromSelector: '#from', toSelector: '#to', steps: 2 },
      });

      expect(response.status).toBe(200);
      expect((response.body as NotedBody).note).toContain('Sent.');
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    const stubResolvingSelector = () => {
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 42 });
      stubDebugger.responses.set('DOM.getBoxModel', { model: { content: [10, 10, 110, 10, 110, 60, 10, 60] } });
    };
    const stubMissingSelector = () => {
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 0 });
    };
    const evaluateCalls = () => stubDebugger.calls.filter((call) => call.method === 'Runtime.evaluate');

    it('POST /click by selector on a hidden page is sent with the note', async () => {
      reportVisibility('hidden');
      stubResolvingSelector();
      const response = await httpRequest(serverPort, { method: 'POST', path: '/click', body: { selector: '#target' } });

      expect(response.status).toBe(200);
      expect((response.body as NotedBody).note).toContain('Sent.');
      expect(inputCalls().length).toBeGreaterThan(0);
    });

    it('POST /click by coordinates on a hidden page keeps its dispatch fields beside the note', async () => {
      reportVisibility('hidden');
      const response = await httpRequest(serverPort, { method: 'POST', path: '/click', body: { x: 10, y: 10 } });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ ok: true, coordSpace: 'viewport', dispatched: { x: 10, y: 10 } });
      expect((response.body as NotedBody).note).toContain('Sent.');
    });

    it('a click whose selector matches nothing answers 404 with no note and never reads visibility', async () => {
      reportVisibility('hidden');
      stubMissingSelector();
      const response = await httpRequest(serverPort, { method: 'POST', path: '/click', body: { selector: '#missing' } });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ ok: false, error: { kind: 'selector-not-found' } });
      expect((response.body as NotedBody).note).toBeUndefined();
      expect(evaluateCalls()).toHaveLength(0);
      expect(inputCalls()).toHaveLength(0);
    });

    it('a script click step whose selector matches nothing fails with an error and no note', async () => {
      reportVisibility('hidden');
      stubMissingSelector();
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: { steps: [{ type: 'click', selector: '#missing' }] },
      });

      const script = response.body as { trace: ScriptTraceEntry[] };
      expect(script.trace).toHaveLength(1);
      expect(script.trace[0].ok).toBe(false);
      expect(script.trace[0].error).toBeTruthy();
      expect(script.trace[0].note).toBeUndefined();
      expect(evaluateCalls()).toHaveLength(0);
    });

    it('a script click and drag step on a hidden page are each sent with the note', async () => {
      reportVisibility('hidden');
      stubResolvingSelector();
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: {
          steps: [
            { type: 'click', selector: '#target' },
            { type: 'drag', fromSelector: '#from', toSelector: '#to', steps: 2 },
          ],
        },
      });

      expect(response.status).toBe(200);
      const script = response.body as { trace: ScriptTraceEntry[] };
      expect(script.trace).toHaveLength(2);
      expect(script.trace[0]).toMatchObject({ type: 'click', ok: true });
      expect(script.trace[0].note).toContain('Sent.');
      expect(script.trace[1]).toMatchObject({ type: 'drag', ok: true });
      expect(script.trace[1].note).toContain('Sent.');
    });

    it('a script keypress step on a visible page is ok with no note', async () => {
      reportVisibility('visible');
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: { steps: [{ type: 'keypress', keys: 'Enter' }] },
      });

      const script = response.body as { trace: ScriptTraceEntry[] };
      expect(script.trace[0]).toMatchObject({ type: 'keypress', ok: true });
      expect(script.trace[0].note).toBeUndefined();
    });

    // A right-click is how a component's own context menu is checked against
    // main's native one: the call must say which opened, and must close a native
    // one, which would otherwise sit on screen and take the next click.
    describe('right-click and the native context menu', () => {
      const fakeImageMenu = () => ({
        items: [
          { type: 'normal', label: 'Copy Image' },
          { type: 'normal', label: 'Copy' },
          { type: 'separator', label: '' },
          { type: 'normal', label: 'Select All' },
        ],
        popup: vi.fn(),
        closePopup: vi.fn(),
      });
      /** Main shows its image menu when the right release lands, as Electron's context-menu event does. */
      const openNativeMenuOnRightRelease = (menu: ReturnType<typeof fakeImageMenu>) => {
        stubDebugger.responses.set('Input.dispatchMouseEvent', (params: { type: string; button?: string }) => {
          if (params.type === 'mouseReleased' && params.button === 'right') {
            showNativeContextMenu(menu as unknown as Electron.Menu, 'image');
          }
          return {};
        });
      };

      afterEach(() => {
        closeNativeContextMenu();
      });

      it('reports the native image menu a right-click opened, and closes it', async () => {
        reportVisibility('visible');
        const menu = fakeImageMenu();
        openNativeMenuOnRightRelease(menu);
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { x: 10, y: 10, button: 'right' },
        });

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          ok: true,
          button: 'right',
          nativeMenu: { opened: true, kind: 'image', items: ['Copy Image', 'Copy', 'Select All'], closed: true },
        });
        expect(menu.closePopup).toHaveBeenCalledOnce();
        expect(currentNativeContextMenu()).toBeNull();
        const pressed = inputCalls().map((call) => call.params as { type: string; button: string });
        expect(pressed.map((params) => [params.type, params.button])).toEqual([
          ['mousePressed', 'right'],
          ['mouseReleased', 'right'],
        ]);
      });

      it('says no native menu opened when the page handled the right-click itself', async () => {
        reportVisibility('visible');
        stubResolvingSelector();
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { selector: '#card', button: 'right' },
        });

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ ok: true, button: 'right', nativeMenu: { opened: false } });
        // The selector path hovers first with a mouseMoved, which carries no button.
        const buttons = inputCalls()
          .map((call) => call.params as { type: string; button: string })
          .filter((params) => params.type !== 'mouseMoved')
          .map((params) => [params.type, params.button]);
        expect(buttons).toEqual([
          ['mousePressed', 'right'],
          ['mouseReleased', 'right'],
        ]);
      });

      it('does not report or close a native menu that was already open before the press', async () => {
        reportVisibility('visible');
        const earlierMenu = fakeImageMenu();
        showNativeContextMenu(earlierMenu as unknown as Electron.Menu, 'image');
        // Intentional fixed wait: openedAt and pressedAt are Date.now() values, so the
        // press must land in a later millisecond than the earlier menu for the
        // ordering to be observable.
        await new Promise((resolve) => setTimeout(resolve, 15));
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { x: 10, y: 10, button: 'right' },
        });

        expect(response.body).toMatchObject({ ok: true, button: 'right', nativeMenu: { opened: false } });
        expect(earlierMenu.closePopup).not.toHaveBeenCalled();
        expect(currentNativeContextMenu()).not.toBeNull();
      });

      it('still catches a menu that opens after the release, when the selector resolve was slow', async () => {
        reportVisibility('visible');
        stubResolvingSelector();
        // The selector path takes longer than the settle window; the window must
        // start once the release is acknowledged, not at the start of the call.
        stubDebugger.responses.set('DOM.getBoxModel', async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { model: { content: [10, 10, 110, 10, 110, 60, 10, 60] } };
        });
        const menu = fakeImageMenu();
        stubDebugger.responses.set('Input.dispatchMouseEvent', (params: { type: string; button?: string }) => {
          if (params.type === 'mouseReleased' && params.button === 'right') {
            // Main hears of the page's decision a little after the release is acknowledged.
            setTimeout(() => showNativeContextMenu(menu as unknown as Electron.Menu, 'image'), 100);
          }
          return {};
        });
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { selector: '#img', button: 'right' },
        });

        expect(response.body).toMatchObject({ ok: true, nativeMenu: { opened: true, kind: 'image', closed: true } });
        expect(menu.closePopup).toHaveBeenCalledOnce();
      });

      it('reports a menu that opens on the press itself', async () => {
        reportVisibility('visible');
        const menu = fakeImageMenu();
        stubDebugger.responses.set('Input.dispatchMouseEvent', (params: { type: string; button?: string }) => {
          if (params.type === 'mousePressed' && params.button === 'right') {
            showNativeContextMenu(menu as unknown as Electron.Menu, 'image');
          }
          return {};
        });
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { x: 10, y: 10, button: 'right' },
        });

        expect(response.body).toMatchObject({ ok: true, nativeMenu: { opened: true, kind: 'image', closed: true } });
        expect(menu.closePopup).toHaveBeenCalledOnce();
      });

      it('a middle click answers its button with no nativeMenu and sends middle input', async () => {
        reportVisibility('visible');
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { x: 10, y: 10, button: 'middle' },
        });

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ ok: true, button: 'middle' });
        expect(response.body).not.toHaveProperty('nativeMenu');
        const buttons = inputCalls().map((call) => {
          const params = call.params as { type: string; button: string };
          return [params.type, params.button];
        });
        expect(buttons).toEqual([
          ['mousePressed', 'middle'],
          ['mouseReleased', 'middle'],
        ]);
      });

      it('a script click step with an unknown button fails its trace entry and sends no input', async () => {
        reportVisibility('visible');
        stubResolvingSelector();
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/script',
          body: { steps: [{ type: 'click', selector: '#img', button: 'back' }] },
        });

        const script = response.body as { trace: ScriptTraceEntry[] };
        expect(script.trace[0]).toMatchObject({ type: 'click', ok: false });
        expect(script.trace[0].error).toBeTruthy();
        expect(inputCalls()).toHaveLength(0);
      });

      it('a left click carries no button or nativeMenu field', async () => {
        reportVisibility('visible');
        const response = await httpRequest(serverPort, { method: 'POST', path: '/click', body: { x: 10, y: 10 } });

        expect(response.status).toBe(200);
        expect(response.body).not.toHaveProperty('nativeMenu');
        expect(response.body).not.toHaveProperty('button');
      });

      it('refuses a button it does not know, before any input', async () => {
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/click',
          body: { x: 10, y: 10, button: 'back' },
        });

        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false, error: { kind: 'invalid-button' } });
        expect(inputCalls()).toHaveLength(0);
      });

      it('a script right-click step reports and closes the native menu in its value', async () => {
        reportVisibility('visible');
        stubResolvingSelector();
        const menu = fakeImageMenu();
        openNativeMenuOnRightRelease(menu);
        const response = await httpRequest(serverPort, {
          method: 'POST',
          path: '/script',
          body: { steps: [{ type: 'click', selector: '#img', button: 'right' }] },
        });

        const script = response.body as { trace: Array<ScriptTraceEntry & { value?: unknown }> };
        expect(script.trace[0]).toMatchObject({
          type: 'click',
          ok: true,
          value: { nativeMenu: { opened: true, kind: 'image', closed: true } },
        });
        expect(menu.closePopup).toHaveBeenCalledOnce();
      });
    });

    it('POST /wait on a hidden page succeeds with no note and never reads visibility', async () => {
      reportVisibility('hidden');
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 42 });
      stubDebugger.responses.set('DOM.getOuterHTML', { outerHTML: '<div id="target"></div>' });
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/wait',
        body: { selector: '#target', timeoutMs: 1000 },
      });

      expect(response.status).toBe(200);
      expect((response.body as NotedBody).ok).toBe(true);
      expect('note' in (response.body as object)).toBe(false);
      expect(evaluateCalls()).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // 1c. A missed capture of a minimized window (#1302)
  //
  // A background preview's window is minimized, and a capture taken in the first
  // seconds of its boot can miss the capture's bound. The bridge takes one more
  // for a minimized window only, so an agent verifying its change is not told the
  // preview cannot be captured. A visible window keeps the single attempt.
  // -------------------------------------------------------------------------

  describe('a missed capture of the preview window', () => {
    const missedFrame = () => new ScreenshotNotComposited({
      hold: 'armed',
      hostState: 'minimized',
      hostHold: 'settled',
      guestHold: 'none',
      cpuSpeedLimit: 'unknown',
      documentCommits: 'none',
      pageLoading: 'no',
      pageAnswered: 'yes',
    });
    const captured: ScreenshotResponse = {
      mode: 'file',
      filePath: '/mock/shots/shot.jpg',
      fileUri: 'file:///mock/shots/shot.jpg',
      reason: 'over-inline-ceiling',
      format: 'jpeg',
      byteLength: 10,
      width: 100,
      height: 50,
      viewportWidth: 100,
      viewportHeight: 50,
      deviceScaleFactor: 1,
      pixelsPerCssPixel: 1,
      metricsAvailable: true,
      scale: 1,
    };
    const minimizeWindow = () => {
      vi.mocked(fakeWindow.isMinimized).mockReturnValue(true);
    };

    afterEach(() => {
      captureWindowMock.mockReset();
      captureElementMock.mockReset();
      vi.mocked(fakeWindow.isMinimized).mockReturnValue(false);
      vi.mocked(fakeWindow.isDestroyed).mockReturnValue(false);
    });

    it.each([
      ['a missed frame', missedFrame],
      ['a renderer too busy to answer', () => new PageNotAnsweringError()],
    ])('GET /screenshot of a minimized window takes one more capture after %s and answers with it', async (_miss, miss) => {
      minimizeWindow();
      captureWindowMock.mockRejectedValueOnce(miss()).mockResolvedValueOnce(captured);

      const response = await httpRequest(serverPort, { path: '/screenshot?format=jpeg&quality=60' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ mode: 'file', filePath: captured.filePath });
      expect(captureWindowMock).toHaveBeenCalledTimes(2);
      // The second try asks for the same image the caller did.
      expect(captureWindowMock.mock.calls[1]).toEqual(captureWindowMock.mock.calls[0]);
      expect(captureWindowMock.mock.calls[1][1]).toMatchObject({ format: 'jpeg', quality: 60 });
    });

    it('tries a minimized window only once more, and answers with the miss when both fail', async () => {
      minimizeWindow();
      captureWindowMock.mockRejectedValue(missedFrame());

      const response = await httpRequest(serverPort, { path: '/screenshot' });

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: { kind: 'internal-error', detail: missedFrame().message } });
      expect(captureWindowMock).toHaveBeenCalledTimes(2);
    });

    it('does not try again for a window that is not minimized', async () => {
      captureWindowMock.mockRejectedValueOnce(missedFrame()).mockResolvedValue(captured);

      const response = await httpRequest(serverPort, { path: '/screenshot' });

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: { detail: missedFrame().message } });
      expect(captureWindowMock).toHaveBeenCalledTimes(1);
    });

    it('does not try again after any other capture failure, even on a minimized window', async () => {
      minimizeWindow();
      captureWindowMock.mockRejectedValueOnce(new Error('Debugger is not attached')).mockResolvedValue(captured);

      const response = await httpRequest(serverPort, { path: '/screenshot' });

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: { detail: 'Debugger is not attached' } });
      expect(captureWindowMock).toHaveBeenCalledTimes(1);
    });

    it('does not capture a window that was destroyed while the first capture waited', async () => {
      minimizeWindow();
      captureWindowMock.mockImplementationOnce(async () => {
        vi.mocked(fakeWindow.isDestroyed).mockReturnValue(true);
        throw missedFrame();
      });

      const response = await httpRequest(serverPort, { path: '/screenshot' });

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: { detail: missedFrame().message } });
      expect(captureWindowMock).toHaveBeenCalledTimes(1);
    });

    it('GET /screenshot-element takes the same second capture', async () => {
      minimizeWindow();
      captureElementMock.mockRejectedValueOnce(missedFrame()).mockResolvedValueOnce(captured);

      const response = await httpRequest(serverPort, { path: '/screenshot-element?selector=%23app' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ mode: 'file', filePath: captured.filePath });
      expect(captureElementMock).toHaveBeenCalledTimes(2);
    });

    it('a script screenshot step takes the same second capture', async () => {
      minimizeWindow();
      captureWindowMock.mockRejectedValueOnce(missedFrame()).mockResolvedValueOnce(captured);

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/script',
        body: { steps: [{ type: 'screenshot' }] },
      });

      const script = response.body as { trace: Array<{ ok: boolean; screenshotPath?: string }> };
      expect(script.trace).toHaveLength(1);
      expect(script.trace[0]).toMatchObject({ ok: true, screenshotPath: captured.filePath });
      expect(captureWindowMock).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // 2. respondQueryAll / respondBoundingBoxAll - missing-selector 400 guard
  // -------------------------------------------------------------------------

  describe('GET /query-all - missing-selector 400 guard', () => {
    it('returns 400 missing-selector when selector param is absent', async () => {
      const response = await httpRequest(serverPort, {
        path: '/query-all',
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-selector');
    });
  });

  describe('GET /bounding-box-all - missing-selector 400 guard', () => {
    it('returns 400 missing-selector when selector param is absent', async () => {
      const response = await httpRequest(serverPort, {
        path: '/bounding-box-all',
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-selector');
    });
  });

  describe('GET /query-all - evaluate-failed envelope', () => {
    it('returns 500 evaluate-failed when runtimeEvaluate reports an error', async () => {
      // `queryAllElements` calls runtimeEvaluate which calls Runtime.evaluate.
      // When CDP reports exceptionDetails, runtimeEvaluate returns { error: '...' }.
      // respondQueryAllVariant must surface that as a 500 evaluate-failed.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: undefined },
        exceptionDetails: { text: 'SyntaxError: invalid selector' },
      });

      const response = await httpRequest(serverPort, {
        path: '/query-all?selector=.test',
      });
      expect(response.status).toBe(500);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('evaluate-failed');
    });
  });

  describe('GET /query-all - query-failed envelope', () => {
    it('returns 500 query-failed when runtimeEvaluate returns null value', async () => {
      // When Runtime.evaluate succeeds but returns no value (null), queryAllElements
      // returns { value: null, error: null } and respondQueryAllVariant returns
      // the `query-failed` 500 envelope.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: null },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        path: '/query-all?selector=.no-match',
      });
      expect(response.status).toBe(500);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('query-failed');
    });
  });

  // -------------------------------------------------------------------------
  // 3. respondStoreState - missing-store, mirror-not-installed, store-read-failed
  // -------------------------------------------------------------------------

  describe('GET /store-state - missing-store 400 guard', () => {
    it('returns 400 missing-store when store param is absent', async () => {
      // This guard fires BEFORE any window/CDP check, so it is reachable
      // regardless of window state.
      const response = await httpRequest(serverPort, {
        path: '/store-state',
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-store');
      expect(responseBody.error.detail).toContain('store');
    });
  });

  describe('GET /store-state - mirror-not-installed 503', () => {
    it('returns 503 mirror-not-installed when the reader function returns null', async () => {
      // The expression evaluated via Runtime.evaluate returns null when
      // window.__kangenticPreviewStoreState is not a function yet.
      // runtimeEvaluate translates a CDP result.value of null to { value: null }.
      // respondStoreState then returns the mirror-not-installed error.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: null },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        path: '/store-state?store=board',
      });
      expect(response.status).toBe(503);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('mirror-not-installed');
    });
  });

  describe('GET /store-state - store-read-failed 500', () => {
    it('returns 500 store-read-failed when the reader returns a __error envelope', async () => {
      // When window.__kangenticPreviewStoreState is installed and throws internally,
      // the IIFE wrapping in the expression catches the error and returns
      // { __error: String(error) }. respondStoreState detects the __error key
      // and returns the store-read-failed 500 envelope.
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: { __error: 'getState threw: Cannot read properties of null' } },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        path: '/store-state?store=board',
      });
      expect(response.status).toBe(500);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('store-read-failed');
      expect(responseBody.error.detail).toContain('getState threw');
    });
  });

  describe('GET /store-state - happy path', () => {
    it('returns 200 with the store state when the reader succeeds', async () => {
      // The reader returns a StoreStateResult-shaped object. When no __error
      // is present and value is not null, respondStoreState returns it directly.
      const fakeStoreResult = { store: 'board', path: null, available: ['board', 'session'], value: { taskCount: 3 } };
      stubDebugger.responses.set('Runtime.evaluate', {
        result: { value: fakeStoreResult },
        exceptionDetails: undefined,
      });

      const response = await httpRequest(serverPort, {
        path: '/store-state?store=board',
      });
      expect(response.status).toBe(200);
      const responseBody = response.body as Record<string, unknown>;
      expect(responseBody.store).toBe('board');
      expect(responseBody.value).toEqual({ taskCount: 3 });
    });
  });

  // -------------------------------------------------------------------------
  // 4. POST /cookie-jar-list - dispatch wiring
  // -------------------------------------------------------------------------

  describe('POST /cookie-jar-list - dispatch wiring', () => {
    it('returns 403 eval-disabled when Allow Unsafe Operations is off', async () => {
      stopInspectionServer();
      let disabledPort: number | null = null;
      try {
        disabledPort = await startInspectionServer({
          getMainWindow: () => fakeWindow,
          getEvalEnabled: () => false,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        expect(disabledPort).not.toBeNull();

        const response = await httpRequest(disabledPort!, {
          method: 'POST',
          path: '/cookie-jar-list',
          body: { partition: 'persist:kng-aaaa-bbbb' },
        });
        expect(response.status).toBe(403);
        const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
        expect(responseBody.ok).toBe(false);
        expect(responseBody.error.kind).toBe('eval-disabled');
        expect(responseBody.error.detail).toContain('Allow Unsafe Operations');
      } finally {
        // Restore the shared eval-enabled server for subsequent tests, even if
        // an assertion above threw - a bare stop/start with no finally here
        // would leave the shared `activeOptions` binding pointed at a dead
        // server and cascade a failure into every later test in the file.
        stopInspectionServer();
        const restoredPort = await startInspectionServer({
          getMainWindow: () => fakeWindow,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        serverPort = restoredPort!;
      }
    });

    it('is reachable with no main window at all, because it is dispatched BEFORE the CDP-attached gate', async () => {
      stopInspectionServer();
      let noWindowPort: number | null = null;
      try {
        noWindowPort = await startInspectionServer({
          getMainWindow: () => null,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        expect(noWindowPort).not.toBeNull();

        // A request with no `partition` field reaches respondCookieJar's OWN
        // validation (400 missing-target) rather than the window/CDP gate's
        // 503 no-main-window - proving this route never falls through to the
        // CDP-backed dispatch below it. If the cookie-jar block were ever
        // moved after the `if (!window)` check, this would instead see 503
        // no-main-window.
        const response = await httpRequest(noWindowPort!, {
          method: 'POST',
          path: '/cookie-jar-list',
          body: {},
        });
        expect(response.status).toBe(400);
        const responseBody = response.body as { ok: boolean; error: { kind: string } };
        expect(responseBody.ok).toBe(false);
        expect(responseBody.error.kind).toBe('missing-target');
      } finally {
        stopInspectionServer();
        const restoredPort = await startInspectionServer({
          getMainWindow: () => fakeWindow,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        serverPort = restoredPort!;
      }
    });
  });

  // -------------------------------------------------------------------------
  // 4b. POST /workflow-agent-launch - dispatch wiring
  // -------------------------------------------------------------------------

  describe('POST /workflow-agent-launch - dispatch wiring', () => {
    const VALID_BODY = { projectId: 'proj-1', workflowId: 'wf-1' };
    const MALFORMED_BODY = '{"projectId": "proj-1", ';

    /**
     * Runs `run` against a fresh server with the given Allow Unsafe Operations gate, then restores
     * the shared eval-enabled server even when an assertion threw (see the cookie-jar tests above
     * for why a bare stop/start would cascade a failure into every later test). The server has NO
     * main window: the route answers its own errors, never the CDP gate's 503 no-main-window,
     * because it is dispatched above that gate.
     */
    async function withServer(
      evalEnabled: boolean,
      getIpcContext: () => null,
      run: (port: number) => Promise<void>,
    ): Promise<void> {
      stopInspectionServer();
      try {
        const port = await startInspectionServer({
          getMainWindow: () => null,
          getEvalEnabled: () => evalEnabled,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext,
          getProjectId: () => null,
        });
        expect(port).not.toBeNull();
        await run(port!);
      } finally {
        stopInspectionServer();
        const restoredPort = await startInspectionServer({
          getMainWindow: () => fakeWindow,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        serverPort = restoredPort!;
      }
    }

    it.each([
      ['a valid body', { body: VALID_BODY }],
      ['a malformed body, because the gate is checked before the body is read', { rawBody: MALFORMED_BODY }],
    ])('returns 403 eval-disabled and never reads the IPC context when Allow Unsafe Operations is off, for %s', async (_description, payload) => {
      const getIpcContext = vi.fn(() => null);

      await withServer(false, getIpcContext, async (port) => {
        const response = await httpRequest(port, { method: 'POST', path: '/workflow-agent-launch', ...payload });

        expect(response.status).toBe(403);
        const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
        expect(responseBody.ok).toBe(false);
        expect(responseBody.error.kind).toBe('eval-disabled');
        expect(responseBody.error.detail).toContain('Allow Unsafe Operations');
      });
      expect(getIpcContext).not.toHaveBeenCalled();
    });

    it('returns 400 invalid-json for a malformed body once Allow Unsafe Operations is on, before reading the IPC context', async () => {
      const getIpcContext = vi.fn(() => null);

      await withServer(true, getIpcContext, async (port) => {
        const response = await httpRequest(port, { method: 'POST', path: '/workflow-agent-launch', rawBody: MALFORMED_BODY });

        expect(response.status).toBe(400);
        const responseBody = response.body as { ok: boolean; error: { kind: string } };
        expect(responseBody.ok).toBe(false);
        expect(responseBody.error.kind).toBe('invalid-json');
      });
      expect(getIpcContext).not.toHaveBeenCalled();
    });

    it('reaches the handler for a valid body with no main window at all: 503 no-ipc-context while the app has no context', async () => {
      const getIpcContext = vi.fn(() => null);

      await withServer(true, getIpcContext, async (port) => {
        const response = await httpRequest(port, { method: 'POST', path: '/workflow-agent-launch', body: VALID_BODY });

        // The handler's own answer, not the CDP gate's 503 no-main-window: the route never falls
        // through to the attach check below it.
        expect(response.status).toBe(503);
        const responseBody = response.body as { ok: boolean; error: { kind: string } };
        expect(responseBody.ok).toBe(false);
        expect(responseBody.error.kind).toBe('no-ipc-context');
      });
      expect(getIpcContext).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // 5. POST /quit - reachable with no CDP, actually calls app.quit()
  // -------------------------------------------------------------------------

  describe('POST /quit', () => {
    afterEach(() => {
      vi.mocked(app.quit).mockClear();
    });

    it('responds 200 ok:true and calls app.quit()', async () => {
      const response = await httpRequest(serverPort, { method: 'POST', path: '/quit' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      // app.quit() runs on the next tick (setImmediate) after the response is
      // sent, so this polls rather than asserting immediately after the
      // response resolves - the STRICT ordering guarantee (respond, THEN
      // quit) is a source-order property, not something a real HTTP round
      // trip can assert without racing two independent socket completions
      // against each other; it is pinned separately below as a static check.
      await vi.waitFor(() => {
        expect(app.quit).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });

    it('is reachable with no main window at all, because it needs no CDP round trip and sits above the attach gate', async () => {
      stopInspectionServer();
      let noWindowPort: number | null = null;
      try {
        noWindowPort = await startInspectionServer({
          getMainWindow: () => null,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        expect(noWindowPort).not.toBeNull();

        // A 503 no-main-window here would mean the route had fallen through to
        // the CDP-attached gate below it - the exact regression that would
        // make a --stop's graceful quit fall back to a force-kill whenever the
        // main window is not ready yet.
        const response = await httpRequest(noWindowPort!, { method: 'POST', path: '/quit' });
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ ok: true });

        await vi.waitFor(() => {
          expect(app.quit).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });
      } finally {
        stopInspectionServer();
        const restoredPort = await startInspectionServer({
          getMainWindow: () => fakeWindow,
          getEvalEnabled: () => true,
          getSessionManager: () => null,
          getProjectRoot: () => null,
          getIpcContext: () => null,
          getProjectId: () => null,
        });
        serverPort = restoredPort!;
      }
    });
  });

  // -------------------------------------------------------------------------
  // 6. POST /drop-files
  // -------------------------------------------------------------------------

  describe('POST /drop-files', () => {
    const dropFilesTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-drop-'));

    afterAll(() => {
      fs.rmSync(dropFilesTempDir, { recursive: true, force: true });
    });

    it('returns 400 missing-selector when selector is absent', async () => {
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { paths: ['x'] },
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-selector');
    });

    it('returns 400 missing-paths when paths is an empty array', async () => {
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.drop-target', paths: [] },
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-paths');
    });

    it('returns 400 missing-paths when paths contains an empty string', async () => {
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.drop-target', paths: [''] },
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('missing-paths');
    });

    it('returns 400 path-not-found for a relative path', async () => {
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.drop-target', paths: ['relative/shot.png'] },
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('path-not-found');
      expect(responseBody.error.detail).toContain('relative/shot.png');
    });

    it('returns 400 path-not-found for an absolute path that does not exist, naming it', async () => {
      const missingPath = path.join(dropFilesTempDir, 'does-not-exist.png');
      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.drop-target', paths: [missingPath] },
      });
      expect(response.status).toBe(400);
      const responseBody = response.body as { ok: boolean; error: { kind: string; detail: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('path-not-found');
      expect(responseBody.error.detail).toContain(missingPath);
    });

    it('returns 404 selector-not-found when the selector misses, and dispatches no drag event', async () => {
      const realFilePath = path.join(dropFilesTempDir, 'shot.png');
      fs.writeFileSync(realFilePath, 'fake-png-bytes');
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 0 });

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.missing-target', paths: [realFilePath] },
      });
      expect(response.status).toBe(404);
      const responseBody = response.body as { ok: boolean; error: { kind: string } };
      expect(responseBody.ok).toBe(false);
      expect(responseBody.error.kind).toBe('selector-not-found');
      expect(stubDebugger.calls.some((call) => call.method === 'Input.dispatchDragEvent')).toBe(false);
    });

    it('returns 200 with { ok: true, dropped: 2 } and dispatches dragEnter, dragOver, drop in order at the centroid', async () => {
      const firstFilePath = path.join(dropFilesTempDir, 'first.png');
      const secondFilePath = path.join(dropFilesTempDir, 'second.png');
      fs.writeFileSync(firstFilePath, 'fake-png-bytes-1');
      fs.writeFileSync(secondFilePath, 'fake-png-bytes-2');
      stubDebugger.responses.set('DOM.getDocument', { root: { nodeId: 1 } });
      stubDebugger.responses.set('DOM.querySelector', { nodeId: 42 });
      stubDebugger.responses.set('DOM.getBoxModel', {
        model: { content: [10, 10, 110, 10, 110, 60, 10, 60] },
      });

      const response = await httpRequest(serverPort, {
        method: 'POST',
        path: '/drop-files',
        body: { selector: '.drop-target', paths: [firstFilePath, secondFilePath] },
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true, dropped: 2 });

      const dragCalls = stubDebugger.calls.filter((call) => call.method === 'Input.dispatchDragEvent');
      expect(dragCalls).toHaveLength(3);
      expect(dragCalls.map((call) => (call.params as { type: string }).type)).toEqual([
        'dragEnter',
        'dragOver',
        'drop',
      ]);
      for (const call of dragCalls) {
        const params = call.params as {
          x: number;
          y: number;
          data: { items: unknown[]; files: string[]; dragOperationsMask: number };
        };
        expect(params.x).toBe(60);
        expect(params.y).toBe(35);
        expect(params.data.files).toEqual([firstFilePath, secondFilePath]);
        expect(params.data.dragOperationsMask).toBe(1);
      }
    });
  });
});

/**
 * POST /quit's "respond before quitting" guarantee (so scripts/dev.js's
 * graceful-stop request gets its HTTP acknowledgement before before-quit
 * tears this same server down) is a source-ORDER property between two
 * statements in the same synchronous block. A real HTTP round trip cannot
 * assert it without racing the client's socket-read completion against the
 * server's own setImmediate callback - two independent event-loop
 * completions with no causal ordering between them, which is exactly the
 * kind of racy assertion that must not ship. `handleRequest` is not exported
 * (only reachable through the real server started above), so this is a
 * static source-text check instead, mirroring the established pattern in
 * tests/unit/before-quit-drain-wiring.test.ts.
 */
describe('POST /quit: respondJson runs before setImmediate(app.quit)', () => {
  const REPO_ROOT = path.resolve(__dirname, '../..');
  const INSPECTION_SERVER_SOURCE = fs.readFileSync(
    path.join(REPO_ROOT, 'src/devtools/main/inspection-server.ts'),
    'utf-8',
  );

  it('the route responds immediately before scheduling app.quit()', () => {
    // Both substrings are unique in the file (checked by these very
    // assertions): a second `setImmediate(() => app.quit())` elsewhere, or
    // the two statements landing out of order, both fail here.
    const quitScheduleIndex = INSPECTION_SERVER_SOURCE.indexOf('setImmediate(() => app.quit());');
    expect(quitScheduleIndex, 'setImmediate(() => app.quit()) must exist exactly as written').toBeGreaterThan(-1);

    const respondBeforeQuitPattern = /respondJson\(response, 200, \{ ok: true \}\);\s*\n\s*setImmediate\(\(\) => app\.quit\(\)\);/;
    expect(
      respondBeforeQuitPattern.test(INSPECTION_SERVER_SOURCE),
      'the /quit route must call respondJson(...) on the line immediately before setImmediate(() => app.quit()), '
        + 'so the caller has its acknowledgement before before-quit tears this server down',
    ).toBe(true);
  });

  it('the /quit route is registered before the CDP-attached gate, so it never needs a live debugger', () => {
    const quitRouteIndex = INSPECTION_SERVER_SOURCE.indexOf("if (route === 'POST /quit')");
    const cdpGateCommentIndex = INSPECTION_SERVER_SOURCE.indexOf('CDP-backed endpoints from this point on');
    expect(quitRouteIndex, "the literal \"if (route === 'POST /quit')\" must exist").toBeGreaterThan(-1);
    expect(cdpGateCommentIndex, 'the CDP-attached gate comment must exist').toBeGreaterThan(-1);
    expect(
      quitRouteIndex,
      'POST /quit must be dispatched before the CDP-attached gate, or a --stop request would 503 '
        + 'whenever no debugger is attached (e.g. DevTools closed, or before the main window exists)',
    ).toBeLessThan(cdpGateCommentIndex);
  });
});

/**
 * The lag report's two additions: what the diagnostics cost against their
 * budget, and the launches whose records are on disk. Neither needs a
 * debugger, since the report is read when the app is frozen or DevTools is
 * open, so the server here has no main window at all.
 */
describe('GET /event-loop-lag: the budget verdict and the journal', () => {
  let serverPort = 0;
  let configDir = '';
  let evalEnabled = true;

  function ensureJournalStarted(): void {
    // Idempotent, so a test that needs the journal does not depend on test order.
    startLagJournal({
      configDir,
      getMainWindow: () => null,
      facts: {
        versions: { kangentic: '0.0.0', electron: 'test', node: process.versions.node, chrome: 'test' },
        platform: process.platform,
        arch: process.arch,
        ephemeralPreview: false,
        diagnostics: { stallProfiler: true },
      },
    });
  }

  beforeAll(async () => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-lag-route-'));
    const port = await startInspectionServer({
      getMainWindow: () => null,
      getEvalEnabled: () => evalEnabled,
      getSessionManager: () => null,
      getProjectRoot: () => null,
      getIpcContext: () => null,
      getProjectId: () => null,
    });
    expect(port).not.toBeNull();
    serverPort = port!;
  });

  afterAll(async () => {
    stopLagJournal('test-end');
    await flushAllForTest();
    stopInspectionServer();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('carries the diagnostics verdict, and says the journal has not started', async () => {
    const response = await httpRequest(serverPort, { path: '/event-loop-lag' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      diagnostics: { pass: true, violations: [], budget: { maxHoldMs: 16, maxSharePercent: 0.1, shareAfterMs: 600_000, spikeMs: 75 } },
      launches: { unavailable: 'journal-not-started' },
    });
  });

  it('refuses a launch read before the journal starts, instead of answering with an empty one', async () => {
    const response = await httpRequest(serverPort, { path: '/event-loop-lag?launch=previous' });

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { kind: 'journal-not-started' } });
  });

  it('lists the running launch, reads it back, and names the launches it has when asked for one it lacks', async () => {
    startLagJournal({
      configDir,
      getMainWindow: () => null,
      facts: {
        versions: { kangentic: '0.0.0', electron: 'test', node: process.versions.node, chrome: 'test' },
        platform: process.platform,
        arch: process.arch,
        ephemeralPreview: false,
        diagnostics: { stallProfiler: true },
      },
    });
    await flushAllForTest();

    const live = await httpRequest(serverPort, { path: '/event-loop-lag' });
    const launches = (live.body as { launches: Array<{ id: string; current: boolean }> }).launches;
    expect(launches).toHaveLength(1);
    expect(launches[0].current).toBe(true);

    const current = await httpRequest(serverPort, { path: '/event-loop-lag?launch=current' });
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({
      launchId: launches[0].id,
      launch: { type: 'launch', diagnostics: { stallProfiler: true } },
      exit: null,
    });

    const previous = await httpRequest(serverPort, { path: '/event-loop-lag?launch=previous' });
    expect(previous.status).toBe(404);
    expect(JSON.stringify(previous.body)).toContain(launches[0].id);
  });

  it('holds main for the time POST /block-main is given, so a stall can be made on demand', async () => {
    const response = await httpRequest(serverPort, { method: 'POST', path: '/block-main', body: { ms: 40 } });

    expect(response.status).toBe(200);
    const body = response.body as { requestedMs: number; blockedMs: number };
    expect(body.requestedMs).toBe(40);
    expect(body.blockedMs).toBeGreaterThanOrEqual(40);
  });

  it('refuses POST /block-main with 403 eval-disabled while unsafe operations are off, and never blocks', async () => {
    evalEnabled = false;
    try {
      const response = await httpRequest(serverPort, { method: 'POST', path: '/block-main', body: { ms: 1 } });

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ error: { kind: 'eval-disabled' } });
      expect(response.body).not.toHaveProperty('blockedMs');
    } finally {
      evalEnabled = true;
    }
  });

  it('raises a POST /block-main of 0 ms to 1 ms', async () => {
    const response = await httpRequest(serverPort, { method: 'POST', path: '/block-main', body: { ms: 0 } });

    expect(response.status).toBe(200);
    expect((response.body as { requestedMs: number }).requestedMs).toBe(1);
  });

  it('holds POST /block-main for 150 ms when the body has no numeric ms', async () => {
    const response = await httpRequest(serverPort, { method: 'POST', path: '/block-main', body: { ms: 'soon' } });

    expect(response.status).toBe(200);
    const body = response.body as { requestedMs: number; blockedMs: number };
    expect(body.requestedMs).toBe(150);
    expect(body.blockedMs).toBeGreaterThanOrEqual(150);
  });

  it('maps since, until and limit onto the journal read: a range of spikes, the newest when capped, the default cap for a bad limit', async () => {
    ensureJournalStarted();
    const spikeTimes = ['2026-11-24T10:00:01.000Z', '2026-11-24T10:00:02.000Z', '2026-11-24T10:00:03.000Z'];
    for (const [index, at] of spikeTimes.entries()) {
      relayLagRecord('pty-host', { kind: 'spike', at, lagMs: 100 + index });
    }
    await flushAllForTest();

    async function readSpikes(query: string): Promise<{ spikes: Array<{ at: string }>; truncated: boolean }> {
      const response = await httpRequest(serverPort, { path: `/event-loop-lag?launch=current${query}` });
      expect(response.status).toBe(200);
      return response.body as { spikes: Array<{ at: string }>; truncated: boolean };
    }

    const everything = await readSpikes('');
    expect(everything.spikes.map((spike) => spike.at)).toEqual(spikeTimes);
    expect(everything.truncated).toBe(false);

    const since = await readSpikes(`&since=${spikeTimes[1]}`);
    expect(since.spikes.map((spike) => spike.at)).toEqual([spikeTimes[1], spikeTimes[2]]);

    const until = await readSpikes(`&until=${spikeTimes[1]}`);
    expect(until.spikes.map((spike) => spike.at)).toEqual([spikeTimes[0], spikeTimes[1]]);

    const limited = await readSpikes('&limit=1');
    expect(limited.spikes.map((spike) => spike.at)).toEqual([spikeTimes[2]]);
    expect(limited.truncated).toBe(true);

    for (const badLimit of ['abc', '0']) {
      const unlimited = await readSpikes(`&limit=${badLimit}`);
      expect(unlimited.spikes.map((spike) => spike.at)).toEqual(spikeTimes);
      expect(unlimited.truncated).toBe(false);
    }
  });
});

/**
 * `kangentic_devtools_memory_census` reads this route. A census is taken when
 * memory runs low, often with the renderer wedged, so the server here has no
 * main window: the route must answer without a debugger. What `measure` does
 * is covered in `host-memory-census-trigger.test.ts`; this is the wiring from
 * the route to the census `index.ts` registers.
 */
describe('GET /memory-census: one census on demand', () => {
  let serverPort = 0;

  beforeAll(async () => {
    const port = await startInspectionServer({
      getMainWindow: () => null,
      getEvalEnabled: () => false,
      getSessionManager: () => null,
      getProjectRoot: () => null,
      getIpcContext: () => null,
      getProjectId: () => null,
    });
    expect(port).not.toBeNull();
    serverPort = port!;
  });

  afterEach(() => {
    setOnDemandHostMemoryCensus(null);
  });

  afterAll(() => {
    stopInspectionServer();
  });

  it('answers 503 census-unavailable when no census can start, instead of an empty reading', async () => {
    setOnDemandHostMemoryCensus(null);

    const response = await httpRequest(serverPort, { path: '/memory-census' });

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { kind: 'census-unavailable' } });
  });

  it('answers the registered census\'s buckets and detail lines, with no debugger attached', async () => {
    const reading: HostMemoryCensusReading = {
      tags: { census: 'ok', terminal_task_mb: '512', unmeasured_count: '0' },
      detailLines: ['terminal_task task abcdef12 (512 MB in 3): node (300 MB, earlier session, parent gone)'],
    };
    const measure = vi.fn(async () => reading);
    setOnDemandHostMemoryCensus({ onSpellStart: async () => {}, measure });

    const response = await httpRequest(serverPort, { path: '/memory-census' });

    expect(response.status).toBe(200);
    const body = response.body as { ts: string; tags: unknown; detailLines: unknown };
    expect(body.tags).toEqual(reading.tags);
    expect(body.detailLines).toEqual(reading.detailLines);
    expect(Number.isNaN(Date.parse(body.ts))).toBe(false);
    expect(measure).toHaveBeenCalledTimes(1);
  });
});
