/**
 * UI coverage for what the Changes diff DRAWS while a file switch settles.
 *
 * A switch puts the incoming file into the mounted editor, and monaco then takes several frames
 * to lay it out: an empty editor, the file unfolded from line 1 with no diff, the fold, and last
 * the position. A user who clicks between files in a maximized window saw each of those as a
 * screen of the wrong lines. DiffViewer veils the editor from the swap until the settle has
 * applied the position (`data-diff-veil`), so the only frames drawn are the outgoing file as it
 * was and the incoming file as it stays.
 *
 * Only a browser proves this: it is about which frames reach the screen. Each frame is read in a
 * ResizeObserver callback, which the browser runs after every animation frame callback and
 * before it paints, so a reading is what that frame draws. A reading taken at the start of the
 * frame would show monaco's DOM before its own render for that frame.
 *
 * The veil has a time cap. A switch whose settle outlasts it (a loaded runner) draws its steps,
 * as every switch did before the veil, and says so with `data-diff-veil="timed-out"`. So the test
 * switches until one switch settles under the cap and judges that one. With no veil no switch
 * qualifies and the test fails.
 *
 * Red checks: with the `data-diff-veil` rule in index.css drawing the editor, both cases fail on
 * two drawn frames of the incoming file's line 1. With no veilFirstLayout() call at the swap no
 * switch is veiled, and with no unveilFirstLayout() call in the settle every switch times out.
 */
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-diff-no-flash';
const TASK_ID = 'task-diff-no-flash';
const SESSION_ID = 'sess-diff-no-flash';
const TASK_TITLE = 'Diff No Flash Task';

// Long files whose one change sits far from line 1, so the unfolded top of a file, its fold and
// its final position are three different readings.
const FILE_NAMES = ['first.txt', 'second.txt'] as const;
const FILE_LINES = 400;
const CHANGE_LINES = [150, 260] as const;
const MAX_SWITCHES = 6;

function makePreConfig(collapseUnchanged: boolean): string {
  return `
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    state.config.diffCollapseUnchanged = ${collapseUnchanged};
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Diff No Flash Test', path: '/mock/diff-no-flash',
      github_url: null, default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
    });
    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      var id = 'lane-' + swimlane.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[swimlane.name] = id;
      state.swimlanes.push(Object.assign({}, swimlane, { id: id, position: index, created_at: timestamp }));
    });
    state.sessions.push({
      id: '${SESSION_ID}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}', pid: 9999,
      status: 'running', shell: 'bash', cwd: '/mock/diff-no-flash', startedAt: timestamp, exitCode: null,
    });
    state.tasks.push({
      id: '${TASK_ID}', title: '${TASK_TITLE}', description: 'Task for the diff file switch test',
      swimlane_id: laneIds['Code Review'], position: 0, agent: 'claude', session_id: '${SESSION_ID}',
      worktree_path: '/mock/worktrees/diff-no-flash', branch_name: 'feature/diff-no-flash',
      pr_number: null, pr_url: null, base_branch: 'main', archived_at: null, created_at: timestamp, updated_at: timestamp,
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;
}

const fixture = `
  (function () {
    function numberedLines(label, count) {
      var result = [];
      for (var lineNumber = 1; lineNumber <= count; lineNumber++) result.push(label + ' line ' + lineNumber);
      return result;
    }
    function entry(name, label, changeLine) {
      var original = numberedLines(label, ${FILE_LINES});
      var modified = original.slice();
      modified[changeLine - 1] = label + ' line changed';
      return {
        path: name, status: 'M', insertions: 1, deletions: 1,
        original: original.join('\\n'), modified: modified.join('\\n'), language: 'plaintext',
      };
    }
    window.__mockGitDiff = {
      files: [
        entry('${FILE_NAMES[0]}', 'first', ${CHANGE_LINES[0]}),
        entry('${FILE_NAMES[1]}', 'second', ${CHANGE_LINES[1]}),
      ],
    };
  })();
`;

// One reading per frame of what the modified editor draws, taken in a ResizeObserver callback
// (see the header). An animation frame callback resizes a probe element, which is what makes the
// observer run in that same frame.
const frameRecorder = `
  (function () {
    window.__diffFrames = [];
    window.__diffFramesOn = false;
    var probe = null;
    var probeWide = false;
    function read() {
      if (!window.__diffFramesOn) return;
      var area = document.querySelector('[data-testid="diff-editor-area"]');
      var host = area ? area.querySelector('.monaco-diff-editor') : null;
      var modified = host ? host.querySelector('.editor.modified') : null;
      var lines = modified ? Array.prototype.slice.call(modified.querySelectorAll('.view-line')) : [];
      var topmost = null;
      lines.forEach(function (line) {
        var top = line.getBoundingClientRect().top;
        if (topmost === null || top < topmost.top) topmost = { top: top, text: line.textContent };
      });
      var drawn = host !== null;
      for (var node = host; drawn && node && node !== document.body; node = node.parentElement) {
        var style = getComputedStyle(node);
        if (style.opacity === '0' || style.visibility === 'hidden' || style.display === 'none') drawn = false;
      }
      var veiled = area ? area.querySelector('[data-diff-veil]') : null;
      window.__diffFrames.push({
        veil: veiled ? veiled.getAttribute('data-diff-veil') : null,
        state: area ? area.getAttribute('data-diff-state') : null,
        drawn: drawn,
        picture: [
          lines.length,
          topmost ? topmost.text : '',
          area ? area.querySelectorAll('.diff-hidden-lines').length : 0,
          modified ? modified.querySelectorAll('.line-insert, .char-insert').length : 0,
        ].join(' | '),
      });
    }
    function tick() {
      if (probe === null && document.body) {
        probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;left:-10px;top:-10px;height:1px;width:1px;pointer-events:none';
        document.body.appendChild(probe);
        new ResizeObserver(read).observe(probe);
      }
      if (probe !== null) {
        probeWide = !probeWide;
        probe.style.width = probeWide ? '2px' : '1px';
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  })();
`;

interface DiffFrame {
  veil: string | null;
  state: string | null;
  drawn: boolean;
  picture: string;
}

interface FrameHost {
  __diffFrames: DiffFrame[];
  __diffFramesOn: boolean;
}

let browser: Browser;
let context: BrowserContext;
let page: Page;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
});

test.afterAll(async () => {
  await browser?.close();
});

test.afterEach(async () => {
  await context?.close();
});

test.describe.configure({ timeout: 45_000 });

async function launch(collapseUnchanged: boolean): Promise<void> {
  context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(makePreConfig(collapseUnchanged));
  await page.addInitScript(fixture);
  await page.addInitScript(frameRecorder);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').locator(`text=${TASK_TITLE}`).first().click();
  await page.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 5000 });
  const diffArea = page.locator('[data-testid="diff-editor-area"]');
  try {
    await diffArea.waitFor({ state: 'visible', timeout: 3000 });
  } catch {
    await page.locator('[data-testid="changes-toggle"]').click();
    await diffArea.waitFor({ state: 'visible', timeout: 10000 });
  }
}

/** Switch to `fileName` and return every frame from before the click until two frames after the new file is laid out. */
async function recordSwitch(fileName: string): Promise<DiffFrame[]> {
  const area = page.locator('[data-testid="diff-editor-area"]');
  await page.evaluate(() => {
    const host = window as unknown as FrameHost;
    host.__diffFrames = [];
    host.__diffFramesOn = true;
  });
  // A reading of the outgoing file before anything changes.
  await expect.poll(() => page.evaluate(() => (window as unknown as FrameHost).__diffFrames.length), { timeout: 5000 }).toBeGreaterThan(0);
  await page.locator('button', { hasText: fileName }).first().click();
  // The swap sets pending from an effect after the click, so laid-out can still be the outgoing file's here.
  await expect.poll(() => page.evaluate(() => (window as unknown as FrameHost).__diffFrames.some((frame) => frame.state === 'pending')), { timeout: 15000 }).toBe(true);
  await expect(area).toHaveAttribute('data-diff-state', 'laid-out', { timeout: 15000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.evaluate(() => {
    const host = window as unknown as FrameHost;
    host.__diffFramesOn = false;
    return host.__diffFrames.slice();
  });
}

// Records every value `data-diff-veil` ever takes from now on, the old value of each write and
// the attribute on any node added with it, so an on that lasted less than a frame is still kept.
const veilRecorder = `
  (function () {
    window.__veilSeen = [];
    function note(value) { if (value !== null && value !== undefined) window.__veilSeen.push(value); }
    new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        if (mutation.type === 'attributes') {
          note(mutation.oldValue);
          note(mutation.target.getAttribute('data-diff-veil'));
        }
        Array.prototype.forEach.call(mutation.addedNodes || [], function (node) {
          if (node.nodeType !== 1) return;
          if (node.hasAttribute('data-diff-veil')) note(node.getAttribute('data-diff-veil'));
          Array.prototype.forEach.call(node.querySelectorAll('[data-diff-veil]'), function (inner) { note(inner.getAttribute('data-diff-veil')); });
        });
      });
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-diff-veil'], attributeOldValue: true });
  })();
`;

// A live diff push for the SAME file is never veiled: the veil is for a switch to another file,
// and blanking the pane on every fs.watch push would lose the reader's place. Red check: with
// veilFirstLayout() also called for a refresh (outside the fileChanged branch of swapDiffContent)
// the refresh step fails on a recorded 'on'.
test('a live refresh of the same file is never veiled, and the same recorder sees the veil on a file switch', async () => {
  await launch(true);
  const area = page.locator('[data-testid="diff-editor-area"]');
  await expect(area).toHaveAttribute('data-diff-state', 'laid-out', { timeout: 15000 });
  const readVeilSeen = () => page.evaluate(() => (window as unknown as { __veilSeen: string[] }).__veilSeen.slice());
  const modifiedText = () => page.evaluate(() => {
    const modified = document.querySelector('[data-testid="diff-editor-area"] .monaco-diff-editor .editor.modified');
    // Monaco draws spaces as no-break spaces.
    return modified ? (modified.textContent ?? '').replace(/ /g, ' ') : '';
  });

  await test.step('refresh: the changed text lands and the veil never came on', async () => {
    await page.evaluate(veilRecorder);
    await page.evaluate(() => {
      (window as unknown as FrameHost).__diffFrames = [];
      (window as unknown as FrameHost).__diffFramesOn = true;
    });
    await expect.poll(modifiedText, { timeout: 10000 }).toContain('first line changed');
    await page.evaluate((changeLine) => {
      const pageWindow = window as unknown as {
        __mockGitDiff: { files: Array<{ path: string; modified: string }> };
        __mockFireDiffChanged: (worktreePath?: string) => void;
      };
      const entry = pageWindow.__mockGitDiff.files.find((file) => file.path === 'first.txt');
      if (!entry) throw new Error('no fixture entry for first.txt');
      const lines = entry.modified.split('\n');
      lines[changeLine - 1] = 'first line refreshed by a live push';
      entry.modified = lines.join('\n');
      pageWindow.__mockFireDiffChanged();
    }, CHANGE_LINES[0]);
    await expect.poll(modifiedText, { timeout: 10000 }).toContain('refreshed by a live push');
    await expect(area).toHaveAttribute('data-diff-state', 'laid-out', { timeout: 15000 });
    // The refresh went through the content swap (the editor left laid-out and came back), so a
    // veil that never came on is not a refresh that never reached the editor.
    const states = await page.evaluate(() => (window as unknown as FrameHost).__diffFrames.map((frame) => frame.state));
    expect(states).toContain('pending');
    expect(await readVeilSeen()).not.toContain('on');
    expect(await readVeilSeen()).not.toContain('timed-out');
  });

  await test.step('control: the same recorder sees the veil on a switch to another file', async () => {
    await page.locator('button', { hasText: FILE_NAMES[1] }).first().click();
    await expect.poll(readVeilSeen, { timeout: 15000 }).toContain('on');
  });
});

for (const collapseUnchanged of [true, false]) {
  const mode = collapseUnchanged ? 'collapse on' : 'collapse off';

  test(`a file switch draws the outgoing file and then the incoming file laid out, nothing between (${mode})`, async () => {
    await launch(collapseUnchanged);
    await expect(page.locator('[data-testid="diff-editor-area"]')).toHaveAttribute('data-diff-state', 'laid-out', { timeout: 15000 });

    let judged: DiffFrame[] | null = null;
    for (let switchIndex = 0; switchIndex < MAX_SWITCHES && judged === null; switchIndex++) {
      const frames = await recordSwitch(FILE_NAMES[(switchIndex + 1) % FILE_NAMES.length]);
      const veils = frames.map((frame) => frame.veil);
      if (veils.includes('on') && !veils.includes('timed-out')) judged = frames;
    }
    expect(judged, `no switch in ${MAX_SWITCHES} was veiled and settled under the veil's cap`).not.toBeNull();
    const frames = judged ?? [];

    const outgoing = frames[0];
    const incoming = frames[frames.length - 1];
    expect(outgoing.drawn).toBe(true);
    expect(incoming.drawn).toBe(true);
    expect(incoming.state).toBe('laid-out');
    expect(incoming.veil).toBe('off');
    // The two files are different readings, so a frame that matches one is not the other.
    expect(incoming.picture).not.toBe(outgoing.picture);

    const strayPictures = frames
      .filter((frame) => frame.drawn && frame.picture !== outgoing.picture && frame.picture !== incoming.picture)
      .map((frame) => frame.picture);
    expect(strayPictures, 'frames drawn that are neither the outgoing file nor the incoming file laid out').toEqual([]);
  });
}
