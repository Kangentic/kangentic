/**
 * `removeProjectFolder` on a real folder with one entry Windows denies access to
 * (Sentry DESKTOP-86, DESKTOP-96): a deleted project used to keep its whole
 * `.kangentic`, because the walk stopped at that entry and the delete then
 * stopped at a copy that might hold a link. Only the entry and its parents may
 * stay, and the answer names it.
 *
 * The walk, the link removal and the retry budget are real. `readlink` is made to
 * refuse on one path with the platform stubbed as Windows, so this runs on any OS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type nodeFs from 'node:fs';

const { control, report } = vi.hoisted(() => ({
  control: { deniedPath: '', heldPath: '' },
  report: vi.fn(),
}));

vi.mock('../../src/main/git/original-fs', async () => {
  const actual = await vi.importActual<typeof nodeFs>('node:fs');
  const refuse = (code: string, syscall: string, target: string): Error =>
    Object.assign(new Error(`${code}: simulated`), { code, syscall, path: target });
  return {
    default: {
      ...actual,
      promises: {
        ...actual.promises,
        readlink: async (target: string) => {
          if (path.resolve(target) === control.deniedPath) throw refuse('EPERM', 'readlink', target);
          return actual.promises.readlink(target);
        },
        rmdir: async (target: string) => {
          if (path.resolve(target) === control.heldPath) throw refuse('EBUSY', 'rmdir', target);
          return actual.promises.rmdir(target);
        },
      },
    },
  };
});
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => false }));
vi.mock('../../src/main/ipc/helpers/handler-step-report', () => ({ handlerStepReporter: { report } }));

import { removeProjectFolder } from '../../src/main/ipc/helpers/project-folder-removal';

vi.setConfig({ testTimeout: 30_000 });

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let projectPath = '';

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-project-folder-'));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  // The clock still runs: only the 30 second budget is skipped through.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', realPlatform);
  control.deniedPath = '';
  control.heldPath = '';
  report.mockReset();
  vi.restoreAllMocks();
  fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Run the delete, skipping through its retry waits. */
async function removeKangentic(worktreePaths: string[]): ReturnType<typeof removeProjectFolder> {
  let settled = false;
  const removal = removeProjectFolder({ projectPath, worktreePaths, worktreePathsListed: true, reapLeftRunning: false })
    .finally(() => { settled = true; });
  while (!settled) {
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return removal;
}

function writeFiles(folder: string, count: number): void {
  fs.mkdirSync(folder, { recursive: true });
  for (let index = 0; index < count; index += 1) fs.writeFileSync(path.join(folder, `file-${index}.txt`), '\n');
}

/** Every path left under `folder`, relative to it. */
function leftUnder(folder: string): string[] {
  return (fs.readdirSync(folder, { recursive: true }) as string[]).sort();
}

describe('removeProjectFolder on a real folder', () => {
  it('leaves only the denied folder and its parents, and names it', async () => {
    const kangenticDir = path.join(projectPath, '.kangentic');
    const copy = path.join(kangenticDir, 'removed-worktrees', '42-mabc123-0a1b2c');
    control.deniedPath = path.join(copy, 'cache');
    writeFiles(control.deniedPath, 1);
    writeFiles(copy, 20);
    writeFiles(path.join(copy, 'src'), 3);
    writeFiles(path.join(kangenticDir, 'worktrees', '43', 'src'), 12);
    writeFiles(path.join(kangenticDir, 'sessions'), 12);

    const answer = await removeKangentic([path.join(kangenticDir, 'worktrees', '43')]);

    expect(answer).toMatchObject({ path: kangenticDir, blockedPath: control.deniedPath });
    expect(leftUnder(kangenticDir)).toEqual([
      'removed-worktrees',
      path.join('removed-worktrees', '42-mabc123-0a1b2c'),
      path.join('removed-worktrees', '42-mabc123-0a1b2c', 'cache'),
      path.join('removed-worktrees', '42-mabc123-0a1b2c', 'cache', 'file-0.txt'),
    ]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][1]).toMatchObject({
      tags: { step: 'delete_kangentic_folder' },
      detailTags: { blocked_by: 'no_access', links_cleared: 'no' },
    });
  });

  it('names no entry when .kangentic itself is what will not go', async () => {
    const kangenticDir = path.join(projectPath, '.kangentic');
    control.heldPath = kangenticDir;
    writeFiles(path.join(kangenticDir, 'sessions'), 3);

    const answer = await removeKangentic([]);

    expect(answer).toMatchObject({ path: kangenticDir });
    expect(answer).not.toHaveProperty('blockedPath');
    expect(leftUnder(kangenticDir)).toEqual([]);
    expect(report.mock.calls[0][1]).toMatchObject({ detailTags: { blocked_by: 'held', links_cleared: 'yes' } });
  });
});
