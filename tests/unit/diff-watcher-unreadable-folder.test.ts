/**
 * DiffWatcher over real folders, one of which this user may not read (Sentry DESKTOP-8B).
 *
 * Linux only: Node watches a tree there with one inotify watch per entry, and throws `EACCES` at the
 * first entry it may not read. Windows and macOS watch the tree natively. Root reads everything, so
 * the block is skipped for root too. `diff-watcher.test.ts` mocks `node:fs`, so it cannot hold these.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const reportMock = vi.hoisted(() => vi.fn((_error: unknown, _options?: { tags?: Record<string, string> }) => true));
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

// The folders are no git repository, so the metadata watches have nothing to add.
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({ raw: () => Promise.reject(new Error('not a git repository')) })),
}));

import { DiffWatcher, FALLBACK_POLL_MS } from '../../src/main/git/diff-watcher';

const canBeRefused = process.platform === 'linux' && process.getuid?.() !== 0;

/** Well under the fallback poll, so a call inside it came from the watch. */
const EVENT_WAIT = { timeout: FALLBACK_POLL_MS / 3, interval: 50 };

describe.skipIf(!canBeRefused)('DiffWatcher over a tree with an entry it may not read', () => {
  let outside: string;
  let root: string;
  let watcher: DiffWatcher;
  const uncaught: unknown[] = [];
  const noteUncaught = (error: unknown): void => { uncaught.push(error); };

  beforeEach(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-watcher-unreadable-'));
    root = path.join(outside, 'project');
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'nested', 'app.ts'), 'one');
    watcher = new DiffWatcher();
    reportMock.mockClear();
    uncaught.length = 0;
    process.on('uncaughtException', noteUncaught);
  });

  afterEach(() => {
    watcher.closeAll();
    process.off('uncaughtException', noteUncaught);
    for (const locked of [path.join(outside, 'locked'), path.join(root, 'locked'), path.join(root, 'late')]) {
      if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    }
    fs.rmSync(outside, { recursive: true, force: true });
  });

  async function expectEditIsHeard(callback: ReturnType<typeof vi.fn>): Promise<void> {
    callback.mockClear();
    fs.writeFileSync(path.join(root, 'src', 'nested', 'app.ts'), `edit ${Date.now()}`);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled(), EVENT_WAIT);
  }

  it.each([
    ['a folder', () => { fs.mkdirSync(path.join(root, 'locked'), { mode: 0o000 }); }],
    ['a link to a folder', () => {
      fs.mkdirSync(path.join(outside, 'locked'), { mode: 0o000 });
      fs.symlinkSync(path.join(outside, 'locked'), path.join(root, 'link'));
    }],
  ])('hears edits in the rest of the tree beside %s it may not read, and reports nothing', async (_name, addEntry) => {
    addEntry();
    const callback = vi.fn();
    watcher.subscribe(root, callback);

    await expectEditIsHeard(callback);
    expect(reportMock).not.toHaveBeenCalled();
  });

  it('throws nothing uncaught when such a folder appears under a running watch, and keeps hearing edits', async () => {
    const callback = vi.fn();
    watcher.subscribe(root, callback);
    fs.mkdirSync(path.join(root, 'late'), { mode: 0o000 });

    // The folder is skipped, so it fires nothing itself. Events arrive in order, so an edit heard
    // after it means Node has met the folder.
    await expectEditIsHeard(callback);
    expect(uncaught).toEqual([]);
  });

  it('still hears a deletion once an unreadable folder has turned the check on', async () => {
    fs.mkdirSync(path.join(root, 'locked'), { mode: 0o000 });
    const callback = vi.fn();
    watcher.subscribe(root, callback);
    await expectEditIsHeard(callback);

    callback.mockClear();
    fs.rmSync(path.join(root, 'src', 'nested', 'app.ts'), { force: true });
    await vi.waitFor(() => expect(callback).toHaveBeenCalled(), EVENT_WAIT);
  });
});
