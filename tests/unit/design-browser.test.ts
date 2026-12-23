/**
 * The life of a Design agent's hidden browser page
 * (src/main/browser/design-browser.ts, #1517).
 *
 * The page closes at every end of the Designer's work and its address is kept
 * for the next turn, so a Designer comes back to the page it was drawing from.
 * A column move drops the address, since the port may serve another build by
 * then. A stopped served build closes the page and drops the address only when
 * they are on that server. Each function is called from a session event or a
 * teardown path with more to do after it, so none may throw.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const seams = vi.hoisted(() => ({
  list: vi.fn((): Array<{ taskId: string; alive: boolean; url: string | null }> => []),
  destroyLanesForTask: vi.fn((_ownerKey: string, _reason?: string) => 1),
  report: vi.fn(),
}));

vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: { list: seams.list },
}));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  destroyLanesForTask: seams.destroyLanesForTask,
}));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report: seams.report }),
}));

import {
  closeDesignBrowser,
  closeDesignBrowserOnServer,
  forgetDesignBrowser,
  rememberedDesignUrl,
  resetDesignBrowserForTests,
} from '../../src/main/browser/design-browser';
import { designAgentBrowserOwner } from '../../src/shared/browser/browser-owner';
import {
  clearAllBrowserPaneReasons,
  getBrowserPaneReason,
  setBrowserPaneReason,
} from '../../src/main/browser/browser-pane-reason';

const TASK = 'task-abcdef12';
const DESIGNER = designAgentBrowserOwner(TASK);

function pageAt(url: string | null, overrides: Record<string, unknown> = {}) {
  return { taskId: DESIGNER, alive: true, url, ...overrides };
}

describe('the Design agent browser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seams.list.mockReturnValue([]);
    seams.destroyLanesForTask.mockReturnValue(1);
    resetDesignBrowserForTests();
    clearAllBrowserPaneReasons();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it("closes the Designer's page under its own key, never the task's, and keeps its address", () => {
    seams.list.mockReturnValue([
      { taskId: TASK, alive: true, url: 'http://localhost:3000/the-task-pane' },
      pageAt('http://127.0.0.1:7123/settings?tab=browser'),
    ]);

    const closed = closeDesignBrowser(TASK);

    expect(closed).toBe(1);
    expect(seams.destroyLanesForTask.mock.calls).toEqual([[DESIGNER, 'lane-destroyed']]);
    expect(rememberedDesignUrl(TASK)).toBe('http://127.0.0.1:7123/settings?tab=browser');
  });

  it("passes the closer's reason on, so an agent holding the page's handle reads why it went", () => {
    seams.list.mockReturnValue([pageAt('http://127.0.0.1:7123/board')]);

    closeDesignBrowser(TASK, 'idle-closed');

    expect(seams.destroyLanesForTask.mock.calls).toEqual([[DESIGNER, 'idle-closed']]);
  });

  it('clears the reason the Designer gave, and leaves the reason on the task pane', () => {
    setBrowserPaneReason(DESIGNER, { purpose: 'own-work', reason: 'reading the page', sessionId: 'sess-design' });
    setBrowserPaneReason(TASK, { purpose: 'for-user', reason: 'showing the login', sessionId: 'sess-task' });

    closeDesignBrowser(TASK);

    expect(getBrowserPaneReason(DESIGNER)).toBeNull();
    expect(getBrowserPaneReason(TASK)).not.toBeNull();
  });

  it('keeps the address it already had when the page is closed with none open', () => {
    seams.list.mockReturnValue([pageAt('http://127.0.0.1:7123/board')]);
    closeDesignBrowser(TASK);
    seams.list.mockReturnValue([]);
    seams.destroyLanesForTask.mockReturnValue(0);

    // The turn-end close and the Designer-ended close both run for one turn.
    expect(closeDesignBrowser(TASK)).toBe(0);

    expect(rememberedDesignUrl(TASK)).toBe('http://127.0.0.1:7123/board');
  });

  it.each([
    ['a blank page', 'about:blank'],
    ['an error page', 'chrome-error://chromewebdata/'],
    ['no address yet', null],
    ['text that is no address', 'not a url'],
  ])('remembers nothing for %s', (_description, url) => {
    seams.list.mockReturnValue([pageAt(url)]);

    closeDesignBrowser(TASK);

    expect(rememberedDesignUrl(TASK)).toBeNull();
  });

  it('reads the address only from a live page', () => {
    seams.list.mockReturnValue([pageAt('http://127.0.0.1:7123/stale', { alive: false })]);

    closeDesignBrowser(TASK);

    expect(rememberedDesignUrl(TASK)).toBeNull();
  });

  it('forgets the address when the task leaves its column', () => {
    seams.list.mockReturnValue([pageAt('http://127.0.0.1:7123/board')]);

    const closed = forgetDesignBrowser(TASK);

    expect(closed).toBe(1);
    expect(seams.destroyLanesForTask).toHaveBeenCalledWith(DESIGNER, 'lane-destroyed');
    expect(rememberedDesignUrl(TASK)).toBeNull();
  });

  describe('when the served build stops', () => {
    const SERVED = 'http://127.0.0.1:7123/demo/?view=board';

    it.each([
      ['the served address itself', 'http://127.0.0.1:7123/demo/?view=board'],
      ['another page of that server', 'http://127.0.0.1:7123/settings'],
      ['that server by its other loopback name', 'http://localhost:7123/settings'],
    ])('closes a page on %s and forgets its address', (_description, url) => {
      seams.list.mockReturnValue([pageAt(url)]);

      expect(closeDesignBrowserOnServer(TASK, SERVED)).toBe(1);

      expect(seams.destroyLanesForTask.mock.calls).toEqual([[DESIGNER, 'lane-destroyed']]);
      expect(rememberedDesignUrl(TASK)).toBeNull();
    });

    // A serve command that fails seconds into a turn closed the page the Designer was reading on
    // another site: seen in a live run, 12 s before the turn ended.
    it.each([
      ['another site', 'https://example.com/pricing'],
      ['another port of this computer', 'http://127.0.0.1:7124/board'],
      ['a site on the same port that is not this computer', 'http://example.com:7123/'],
    ])('leaves a page on %s open', (_description, url) => {
      seams.list.mockReturnValue([pageAt(url)]);

      expect(closeDesignBrowserOnServer(TASK, SERVED)).toBe(0);

      expect(seams.destroyLanesForTask).not.toHaveBeenCalled();
    });

    it('forgets an address on the server with no page open, and keeps one on another site', () => {
      seams.list.mockReturnValue([pageAt('http://localhost:7123/board')]);
      closeDesignBrowser(TASK);
      seams.list.mockReturnValue([{ taskId: designAgentBrowserOwner('task-two'), alive: true, url: 'https://example.com/pricing' }]);
      closeDesignBrowser('task-two');
      seams.list.mockReturnValue([]);
      seams.destroyLanesForTask.mockClear();

      closeDesignBrowserOnServer(TASK, SERVED);
      closeDesignBrowserOnServer('task-two', SERVED);

      expect(seams.destroyLanesForTask).not.toHaveBeenCalled();
      expect(rememberedDesignUrl(TASK)).toBeNull();
      expect(rememberedDesignUrl('task-two')).toBe('https://example.com/pricing');
    });

    it('closes nothing for a served address that never got its port', () => {
      seams.list.mockReturnValue([pageAt('http://127.0.0.1:7123/board')]);

      expect(closeDesignBrowserOnServer(TASK, 'http://127.0.0.1:{{port}}/')).toBe(0);

      expect(seams.destroyLanesForTask).not.toHaveBeenCalled();
    });
  });

  it('keeps each task its own address', () => {
    seams.list.mockReturnValue([
      pageAt('http://127.0.0.1:7123/one'),
      { taskId: designAgentBrowserOwner('task-two'), alive: true, url: 'http://127.0.0.1:7124/two' },
    ]);
    closeDesignBrowser(TASK);
    closeDesignBrowser('task-two');

    forgetDesignBrowser(TASK);

    expect(rememberedDesignUrl(TASK)).toBeNull();
    expect(rememberedDesignUrl('task-two')).toBe('http://127.0.0.1:7124/two');
  });

  it('never throws: a close that fails is reported as a warning with no text of the error, and counts nothing', () => {
    seams.destroyLanesForTask.mockImplementation(() => { throw new Error('window gone at http://secret.example'); });

    expect(closeDesignBrowser(TASK)).toBe(0);
    expect(() => forgetDesignBrowser(TASK)).not.toThrow();

    expect(seams.report).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'close' }, level: 'warning' });
  });

  it('never throws when a served build stops and the pages cannot be listed, and reports it', () => {
    seams.list.mockImplementation(() => { throw new Error('registry gone'); });

    expect(closeDesignBrowserOnServer(TASK, 'http://127.0.0.1:7123/demo/')).toBe(0);

    expect(seams.destroyLanesForTask).not.toHaveBeenCalled();
    expect(seams.report.mock.calls).toEqual([[expect.any(Error), { tags: { stage: 'server_stopped' }, level: 'warning' }]]);
  });
});
