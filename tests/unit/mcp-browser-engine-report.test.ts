/**
 * `kangentic_browser_open_pane` and `kangentic_browser_list_panes` name the
 * pane's engine (kangentic.com #192). The pane's Chromium trailed Chrome
 * stable, so an agent saw a sandboxed frame focus in the pane while it failed
 * for every visitor on current Chrome. Without the engine in the result the
 * agent cannot know its check may not hold, short of running eval.
 *
 * Runs a real MCP client against the real server over an in-memory transport,
 * so it pins the text the agent receives. The opener is stubbed to succeed.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: () => null },
  app: { getPath: () => '/tmp', isPackaged: false },
}));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: {} }));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: vi.fn(() => null),
}));
vi.mock('../../src/main/search/search-core', () => ({ runSearchEverything: vi.fn() }));
vi.mock('../../src/main/diagnostics/process-metrics', () => ({ getProcessMetrics: vi.fn() }));
vi.mock('../../src/main/git/worktree-list', () => ({ enumerateWorktrees: vi.fn() }));
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-opener', () => ({
  openPaneForCallerTask: vi.fn(async () => ({
    ok: true,
    data: { url: 'http://localhost:5173', pane: { sessionId: 'pane_00000000' } },
  })),
  closePanes: vi.fn(),
}));

import { callBrowserTool as callTool } from './helpers/mcp-browser-tool-client';
import { openPaneForCallerTask } from '../../src/main/browser/browser-pane-opener';
import { browserEngine } from '../../src/main/browser/browser-engine';

/** Vitest runs under Node, which has no `process.versions.chrome`, so the test names one. */
const STAND_IN_CHROMIUM = '156.0.8078.129';

function expectEngine(engine: Record<string, unknown>): void {
  expect(engine.location).toBe('local');
  expect(engine.chromium).toBe(STAND_IN_CHROMIUM);
  expect(engine.chromiumMajor).toBe(156);
  expect(engine.note).toContain('Chromium 156');
  expect(engine.note).toContain('ask the user to confirm in their own browser');
}

describe('browser tools name the pane engine', () => {
  beforeAll(() => {
    Object.defineProperty(process.versions, 'chrome', { value: STAND_IN_CHROMIUM, configurable: true, enumerable: true });
  });
  afterAll(() => {
    Reflect.deleteProperty(process.versions, 'chrome');
  });

  it('kangentic_browser_list_panes carries engine, with no pane open', async () => {
    const result = await callTool('kangentic_browser_list_panes', {});
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.text) as { engine: Record<string, unknown> };
    expectEngine(payload.engine);
  });

  it('kangentic_browser_open_pane carries engine beside the surface it opened', async () => {
    const result = await callTool('kangentic_browser_open_pane', {
      url: 'http://localhost:5173',
      purpose: 'own-work',
      reason: 'checking the engine report',
    });
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.text) as { pane: { sessionId: string }; engine: Record<string, unknown> };
    expect(payload.pane.sessionId).toBe('pane_00000000');
    expectEngine(payload.engine);
  });

  it('kangentic_browser_open_pane reports a refusal as it came, with no engine', async () => {
    vi.mocked(openPaneForCallerTask).mockResolvedValueOnce({
      ok: false,
      error: { kind: 'browser-pane-disabled', detail: 'Browser automation is turned off in Settings.' },
    });
    const result = await callTool('kangentic_browser_open_pane', {
      url: 'http://localhost:5173',
      purpose: 'own-work',
      reason: 'checking the refusal path',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('browser-pane-disabled');
    expect(result.text).not.toContain('engine');
    expect(result.text).not.toContain('chromium');
  });
});

type VersionKey = 'chrome' | 'electron';

/** Runs `body` with one `process.versions` entry set (or absent for `undefined`), then restores it exactly. */
function withProcessVersion(key: VersionKey, value: string | undefined, body: () => void): void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process.versions, key);
  try {
    if (value === undefined) {
      Reflect.deleteProperty(process.versions, key);
    } else {
      Object.defineProperty(process.versions, key, { value, configurable: true, enumerable: true });
    }
    body();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process.versions, key, originalDescriptor);
    } else {
      Reflect.deleteProperty(process.versions, key);
    }
  }
}

describe('browserEngine() when the versions are missing or odd', () => {
  it('names an unknown Chromium when process.versions.chrome is absent', () => {
    withProcessVersion('chrome', undefined, () => {
      const engine = browserEngine();
      expect(engine.chromium).toBe('unknown');
      expect(engine.chromiumMajor).toBeNull();
      expect(engine.note).toContain('an unknown Chromium');
      expect(engine.note).not.toContain('NaN');
    });
  });

  it('has no major for a non-numeric Chromium version, and keeps the raw string', () => {
    withProcessVersion('chrome', 'dev-build', () => {
      const engine = browserEngine();
      expect(engine.chromium).toBe('dev-build');
      expect(engine.chromiumMajor).toBeNull();
      expect(engine.note).toContain('an unknown Chromium');
      expect(engine.note).not.toContain('NaN');
    });
  });

  it('passes process.versions.electron through', () => {
    withProcessVersion('electron', '45.6.1', () => {
      expect(browserEngine().electron).toBe('45.6.1');
    });
  });

  it('reports electron as unknown when it is absent', () => {
    withProcessVersion('electron', undefined, () => {
      expect(browserEngine().electron).toBe('unknown');
    });
  });
});
