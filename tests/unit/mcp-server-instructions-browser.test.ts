/**
 * Tests for the browser section of buildServerInstructions
 * (src/main/agent/mcp-http/server-instructions.ts).
 *
 * The `buildBrowserSection` helper, called inside `buildServerInstructions`,
 * has five falsifiable branches:
 *   1. No open panes    - only the static guidance text is emitted
 *   2. Single pane w/ URL  - single-pane advertisement with the URL
 *   3. Single pane, no URL - single-pane advertisement without a URL component
 *   4. Multiple panes   - multi-pane summary
 *   5. Pane list cap    - more than 5 panes: total count is correct, only 5
 *                          task names appear in the summary
 *
 * Two cross-cutting filter behaviors are also tested:
 *   - alive filter: panes with alive=false are never advertised
 *   - projectId filter: when an active project is bound, only that project's
 *     panes appear; when no active project is bound, all alive panes appear
 *
 * `browserPaneRegistry` is mocked at the module level so no Electron binary
 * or real CDP state is required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted spy - must be defined before vi.mock() factories run.
// ---------------------------------------------------------------------------

const { fakeList } = vi.hoisted(() => {
  const fakeList = vi.fn(
    () =>
      [] as Array<{
        sessionId: string;
        taskId: string;
        projectId: string | null;
        webContentsId: number;
        url: string | null;
        registeredAt: number;
        alive: boolean;
        debuggerAttached: boolean;
      }>,
  );
  return { fakeList };
});

// ---------------------------------------------------------------------------
// Module mock - replace the registry singleton so list() is controllable.
// Mocking the whole module means electron (imported by the real module) is
// never loaded by this test file.
// ---------------------------------------------------------------------------

vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: { list: fakeList },
}));

// ---------------------------------------------------------------------------
// Import under test (after all vi.mock calls)
// ---------------------------------------------------------------------------

import { buildServerInstructions, MCP_INSTRUCTIONS_CHARACTER_CAP } from '../../src/main/agent/mcp-http/server-instructions';
import { designAgentBrowserOwner } from '../../src/shared/browser/browser-owner';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ProjectSummary = ReturnType<RequestResolver['listProjects']>[number];

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj-a',
    name: 'MyApp',
    path: '/projects/myapp',
    lastOpened: '2026-01-01T00:00:00Z',
    isActive: true,
    ...overrides,
  };
}

function makeResolver(projects: ProjectSummary[]): RequestResolver {
  return {
    listProjects: vi.fn(() => projects),
  } as unknown as RequestResolver;
}

type PaneStatus = ReturnType<typeof fakeList>[number];

function makePane(overrides: Partial<PaneStatus> = {}): PaneStatus {
  return {
    sessionId: 'sess-1',
    taskId: 'task-1',
    projectId: 'proj-a',
    webContentsId: 1,
    url: 'http://localhost:3000',
    registeredAt: Date.now(),
    alive: true,
    debuggerAttached: false,
    ...overrides,
  };
}

/** A resolver with a single active project (id='proj-a', name='MyApp'). */
const ACTIVE_RESOLVER = makeResolver([makeProject()]);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('buildServerInstructions - browser section', () => {
  beforeEach(() => {
    fakeList.mockReset();
    fakeList.mockReturnValue([]);
  });

  // -------------------------------------------------------------------------
  // Branch 1: static content - always present
  // -------------------------------------------------------------------------

  it('always includes the BROWSER header and the policy', () => {
    // No panes registered - the static block must still appear.
    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).toContain('BROWSER (kangentic_browser_* tools):');
    expect(instructions).toContain('kangentic_browser_list_panes');
    // The Agent Browser is the only browser, for any page and any purpose
    // (task #977). An agent capturing a production page for an artifact read
    // the old verification-only wording as out of scope and drove Playwright.
    expect(instructions).toContain('the only browser you drive');
    expect(instructions).toContain('production');
    expect(instructions).toContain('artifact');
    // Other browsers named by tool prefix rather than described, so the agent
    // has a literal to match. Playwright MCP was the tool family used in the
    // report, and was named only as "a Playwright script" before.
    expect(instructions).toContain('mcp__playwright__*');
    expect(instructions).toContain('mcp__claude-in-chrome__*');
    expect(instructions).toContain('chrome-devtools or puppeteer MCP servers');
    expect(instructions).toContain('Playwright/Puppeteer/Selenium');
    // "Unless the user names it" contradicts the deny hook, which cannot see
    // what the user said, and the verification-only scoping is gone.
    expect(instructions).not.toContain('explicitly names it');
    expect(instructions).not.toContain('Do not drive the browser proactively');
    expect(instructions).toContain('Open a browser only when the work needs one');
    // The capture gap that pushed the agent to Playwright is advertised closed.
    expect(instructions).toContain('saveToFile');
    // A copy out of Claude Code's tool-results folder stops on a permission prompt (task #1136).
    expect(instructions).toContain('Copy or publish a screenshot from the filePath it names, never from the path your client gives the image');
    // A remote project or a failed copy names no filePath, so the agent is given a way out.
    expect(instructions).toContain('With no filePath, use saveToFile.');
    // Open the pane, and do not treat "the user closed it" as a reason not to.
    expect(instructions).toContain('OPEN THE PANE.');
    // One surface per task, stated so the agent does not go looking for a
    // second one. The `isolated` argument came out on 2026-09-21 because an
    // offscreen surface is unsupervisable, so the instructions must not
    // advertise it - an agent passing a parameter zod does not know gets a
    // schema error instead of a browser.
    expect(instructions).toContain('exactly ONE browser surface');
    expect(instructions).not.toContain('isolated: true');
    // The way out of "no pane open" must be something the AGENT can do. This
    // used to point at the Browser pill, a UI affordance an agent cannot reach,
    // which left it no option but to stop and ask the user - the most common
    // dead end on this whole family. Pin the tool, and pin that the old
    // ask-the-user advice has not crept back in.
    expect(instructions).toContain('kangentic_browser_open_pane');
    expect(instructions).toContain('you do not need to ask the user');
    expect(instructions).not.toContain('Browser pill in the task header');
    // Closing is advertised too, so an agent puts the user's layout back.
    expect(instructions).toContain('kangentic_browser_close_pane');
    // Task #1290: an agent that asked the user to sign in polled a locking
    // call over the sign-in. The rule that stops it lives here, and the lock
    // fact itself in each tool's description.
    expect(instructions).toContain('LET THE USER ACT.');
    expect(instructions).toContain('call only tools that say they do not lock it until they finish');
  });

  it('omits the entire BROWSER section when browser automation is disabled', () => {
    // When the policy is off, the kangentic_browser_* tools are not registered,
    // so the section must not advertise tools the agent cannot call (and its
    // tokens are shed). The rest of the instructions are unaffected.
    fakeList.mockReturnValue([makePane({ taskId: 'task-abc' })]);
    const instructions = buildServerInstructions(ACTIVE_RESOLVER, { browserAutomationEnabled: false });

    expect(instructions).not.toContain('BROWSER (kangentic_browser_* tools)');
    expect(instructions).not.toContain('kangentic_browser_list_panes');
    expect(instructions).not.toContain('mcp__playwright__*');
    expect(instructions).not.toContain('A Browser pane is currently open');
    // Non-browser content survives.
    expect(instructions).toContain('PROJECT ROUTING RULE');
  });

  it('includes the BROWSER section when browser automation is enabled', () => {
    const instructions = buildServerInstructions(ACTIVE_RESOLVER, { browserAutomationEnabled: true });
    expect(instructions).toContain('BROWSER (kangentic_browser_* tools):');
  });

  it('cuts a long pane URL so one pane cannot push the project list past the cap', () => {
    const longUrl = `http://localhost:3000/${'segment/'.repeat(40)}`;
    fakeList.mockReturnValue([makePane({ taskId: 'task-long', url: longUrl })]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).not.toContain(longUrl);
    expect(instructions).toContain(`at ${longUrl.slice(0, 77)}... (task task-long)`);
  });

  it('adds no pane advertisement when the registry is empty', () => {
    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).not.toContain('A Browser pane is currently open');
    expect(instructions).not.toContain('Browser panes are currently open');
  });

  // -------------------------------------------------------------------------
  // Branch 2: single pane with URL
  // -------------------------------------------------------------------------

  it('emits a single-pane advertisement with the URL when one alive pane is open', () => {
    fakeList.mockReturnValue([makePane({ taskId: 'task-abc', url: 'http://localhost:3000' })]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).toContain(
      'A Browser pane is currently open at http://localhost:3000 (task task-abc).',
    );
    expect(instructions).toContain('Drive this pane, not a separate external browser.');
    // Must NOT also emit the multi-pane format.
    expect(instructions).not.toContain('Browser panes are currently open:');
  });

  // -------------------------------------------------------------------------
  // Branch 3: single pane, url is null
  // -------------------------------------------------------------------------

  it('emits a single-pane advertisement without a URL component when pane.url is null', () => {
    fakeList.mockReturnValue([makePane({ taskId: 'task-xyz', url: null })]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    // The "at URL" part must be absent when url is null.
    expect(instructions).not.toContain('currently open at');
    expect(instructions).toContain('A Browser pane is currently open (task task-xyz).');
  });

  // -------------------------------------------------------------------------
  // Branch 4: multiple panes
  // -------------------------------------------------------------------------

  it('emits a multi-pane summary when two panes are open', () => {
    fakeList.mockReturnValue([
      makePane({ sessionId: 'sess-1', taskId: 'task-1', url: 'http://localhost:3000' }),
      makePane({ sessionId: 'sess-2', taskId: 'task-2', url: null }),
    ]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).toContain('2 Browser panes are currently open:');
    // Both tasks appear in the summary.
    expect(instructions).toContain('task task-1 (http://localhost:3000)');
    expect(instructions).toContain('task task-2');
    // Agent is told to pass sessionId or taskId to disambiguate.
    expect(instructions).toContain('Drive one by passing its handle as sessionId or its taskId');
    // Steering suffix: drive the in-app panes, not a separate external browser.
    expect(instructions).toContain('drive these panes, not a separate external browser');
    // Must NOT also emit the single-pane format.
    expect(instructions).not.toContain('A Browser pane is currently open');
  });

  it('includes the pane URL in the multi-pane summary and omits the URL component when null', () => {
    fakeList.mockReturnValue([
      makePane({ sessionId: 'sess-1', taskId: 'task-with-url', url: 'http://localhost:5173' }),
      makePane({ sessionId: 'sess-2', taskId: 'task-no-url', url: null }),
    ]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    // Pane with URL: "task task-with-url (http://localhost:5173)"
    expect(instructions).toContain('task task-with-url (http://localhost:5173)');
    // Pane without URL: "task task-no-url" with no trailing "(null)" or similar.
    expect(instructions).toContain('task task-no-url');
    expect(instructions).not.toContain('task task-no-url (');
  });

  // -------------------------------------------------------------------------
  // Branch 5: pane list cap (INSTRUCTIONS_PANE_LIST_CAP = 5)
  // -------------------------------------------------------------------------

  it('caps the pane summary at 5 entries even when more panes are open', () => {
    // 7 panes - the cap is 5, so task-5 and task-6 must not appear in the summary.
    const panes = Array.from({ length: 7 }, (_, index) =>
      makePane({ sessionId: `sess-${index}`, taskId: `task-${index}`, url: null }),
    );
    fakeList.mockReturnValue(panes);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    // Total count is still the actual number (7), not the cap.
    expect(instructions).toContain('7 Browser panes are currently open:');
    // The first 5 task names (task-0 through task-4) appear in the summary.
    for (let index = 0; index < 5; index++) {
      expect(instructions).toContain(`task task-${index}`);
    }
    // task-5 and task-6 are beyond the cap.
    expect(instructions).not.toContain('task task-5');
    expect(instructions).not.toContain('task task-6');
  });

  // -------------------------------------------------------------------------
  // alive filter
  // -------------------------------------------------------------------------

  it('excludes panes where alive=false from the advertisement', () => {
    fakeList.mockReturnValue([makePane({ alive: false, taskId: 'dead-pane' })]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    expect(instructions).not.toContain('Browser pane is currently open');
    expect(instructions).not.toContain('dead-pane');
  });

  it('counts only alive panes: a dead pane plus a live pane shows the single-pane format', () => {
    fakeList.mockReturnValue([
      makePane({ sessionId: 'dead', taskId: 'dead-task', alive: false }),
      makePane({ sessionId: 'live', taskId: 'live-task', alive: true, url: 'http://localhost:8080' }),
    ]);

    const instructions = buildServerInstructions(ACTIVE_RESOLVER);

    // Only the live pane survives the filter.
    expect(instructions).toContain('A Browser pane is currently open at http://localhost:8080 (task live-task).');
    expect(instructions).not.toContain('dead-task');
    // Multi-pane format must not appear.
    expect(instructions).not.toContain('Browser panes are currently open:');
  });

  // -------------------------------------------------------------------------
  // projectId filter
  // -------------------------------------------------------------------------

  it('excludes panes from other projects when an active project is bound', () => {
    fakeList.mockReturnValue([
      makePane({ sessionId: 'sess-a', projectId: 'proj-a', taskId: 'in-scope', url: 'http://localhost:3000' }),
      makePane({ sessionId: 'sess-b', projectId: 'proj-b', taskId: 'out-of-scope', url: 'http://other:4000' }),
    ]);
    // Active project is proj-a.
    const instructions = buildServerInstructions(
      makeResolver([makeProject({ id: 'proj-a', isActive: true })]),
    );

    // Only the proj-a pane is advertised (single-pane path).
    expect(instructions).toContain(
      'A Browser pane is currently open at http://localhost:3000 (task in-scope).',
    );
    expect(instructions).not.toContain('out-of-scope');
    expect(instructions).not.toContain('proj-b');
  });

  it('shows all alive panes regardless of projectId when no active project is bound', () => {
    fakeList.mockReturnValue([
      makePane({ sessionId: 'sess-a', projectId: 'proj-a', taskId: 'task-from-a', url: 'http://localhost:3000' }),
      makePane({ sessionId: 'sess-b', projectId: 'proj-b', taskId: 'task-from-b', url: null }),
    ]);
    // Empty project list -> no active project -> activeProjectId is null.
    const instructions = buildServerInstructions(makeResolver([]));

    expect(instructions).toContain('2 Browser panes are currently open:');
    expect(instructions).toContain('task task-from-a');
    expect(instructions).toContain('task task-from-b');
  });

  it('shows zero-project-filtered panes as no advertisement even when dead panes are present', () => {
    fakeList.mockReturnValue([
      // Alive, but belongs to a different project.
      makePane({ sessionId: 'sess-x', projectId: 'proj-other', taskId: 'other-task', alive: true }),
    ]);
    // Active project is proj-a, so proj-other is excluded.
    const instructions = buildServerInstructions(
      makeResolver([makeProject({ id: 'proj-a', isActive: true })]),
    );

    expect(instructions).not.toContain('Browser pane is currently open');
    expect(instructions).not.toContain('other-task');
  });

  // -------------------------------------------------------------------------
  // A Design agent's hidden page (#1517)
  // -------------------------------------------------------------------------

  /**
   * What a Design agent loses without its own section: it is told a task has
   * one browser surface, that a pane is open and to drive it, and it opens,
   * navigates and locks the pane the user is looking at.
   */
  describe("for a task's Design agent", () => {
    const DESIGNER = designAgentBrowserOwner('task-1');
    const designerPage = makePane({ sessionId: 'lane_dddddddd', taskId: DESIGNER, url: 'http://127.0.0.1:7123/' });
    const forDesigner = (): string => buildServerInstructions(ACTIVE_RESOLVER, { designRole: 'drawer', browserOwner: DESIGNER });

    it('says its browser is a hidden page of its own that closes at the turn end, and what to do at a sign-in page', () => {
      const instructions = forDesigner();

      expect(instructions).toContain('BROWSER (kangentic_browser_* tools):');
      expect(instructions).toContain('YOUR BROWSER IS A HIDDEN PAGE OF YOUR OWN.');
      expect(instructions).toMatch(/closes when your turn ends/);
      expect(instructions).toMatch(/SIGN-IN\..*stop at a sign-in page.*in the task's Browser pane.*then try again/);
      // Still the one browser it may drive.
      expect(instructions).toContain('mcp__playwright__*');
    });

    it('is told nothing about a pane the user acts in, and no pane is advertised to it as one to drive', () => {
      fakeList.mockReturnValue([makePane({ taskId: 'task-1', url: 'http://localhost:3000' }), designerPage]);

      const instructions = forDesigner();

      expect(instructions).not.toContain('LET THE USER ACT');
      expect(instructions).not.toContain('currently open');
      expect(instructions).not.toContain('Drive this pane');
    });

    it("never advertises a Designer's page to any other caller, while the task's own pane still is", () => {
      // Red before: the lane was registered under the task id and read "A Browser pane is currently open".
      fakeList.mockReturnValue([designerPage]);
      expect(buildServerInstructions(ACTIVE_RESOLVER)).not.toContain('currently open');
      expect(buildServerInstructions(ACTIVE_RESOLVER, { designRole: 'task_agent', browserOwner: 'task-1' })).not.toContain('currently open');

      fakeList.mockReturnValue([makePane({ taskId: 'task-1', url: 'http://localhost:3000' }), designerPage]);
      const forTaskAgent = buildServerInstructions(ACTIVE_RESOLVER, { designRole: 'task_agent', browserOwner: 'task-1' });
      expect(forTaskAgent).toContain('A Browser pane is currently open at http://localhost:3000 (task task-1).');
      expect(forTaskAgent).not.toContain(DESIGNER);
    });

    it('stays under the character cap with a typical project list', () => {
      const names = Array.from({ length: 16 }, (_, index) => `project-name-${index}`);
      const resolver = makeResolver(names.map((name, index) => makeProject({ id: `proj-${index}`, name, isActive: index === 0 })));

      const instructions = buildServerInstructions(resolver, { designRole: 'drawer', browserOwner: DESIGNER });

      expect(instructions.length).toBeLessThanOrEqual(MCP_INSTRUCTIONS_CHARACTER_CAP);
      for (const name of names) expect(instructions).toContain(`- ${name}`);
    });
  });
});
