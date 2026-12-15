import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { provisionAccountFolder } from '../../src/main/accounts/account-folder';
import type { SharedEntry } from '../../src/main/accounts/account-support';
import { CLAUDE_ACCOUNT_SUPPORT } from '../../src/main/agent/adapters/claude/accounts';
import { readFileTracked } from '../../src/main/open-reads';

// The failure latch is keyed by the source a write names, so the source a derived file is written
// under is what keeps one file's failed write from being cleared by another's good one.
const writeSources = vi.hoisted(() => [] as Array<{ fileName: string; source: string }>);

vi.mock('../../src/main/safe-write', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/safe-write')>('../../src/main/safe-write');
  return {
    ...actual,
    safeWriteJson: (filePath: string, value: unknown, source: string, options?: { mode?: number; createFolder?: boolean }): boolean => {
      writeSources.push({ fileName: filePath.split(/[\\/]/).pop() ?? '', source });
      return actual.safeWriteJson(filePath, value, source, options);
    },
  };
});

vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: vi.fn(),
}));

let root: string;
let home: string;
let account: string;

const sourceOf = (fileName: string): string | undefined => writeSources.find((write) => write.fileName === fileName)?.source;

beforeEach(() => {
  writeSources.length = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-account-write-source-'));
  home = path.join(root, 'home');
  account = path.join(root, 'accounts', 'agent', '2');
  fs.mkdirSync(home, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a derived file this process is reading', () => {
  const originalPlatform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    vi.restoreAllMocks();
  });

  it('is written only once the read closes on Windows, inside its lock', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const order: string[] = [];
    let closeRead!: (text: string) => void;
    const statePath = path.join(account, 'state.json');
    vi.spyOn(fs.promises, 'readFile').mockReturnValue(new Promise<string>((resolve) => { closeRead = resolve; }));
    const read = readFileTracked(statePath).then(() => { order.push('read closed'); });
    let lockTaken!: () => void;
    const locked = new Promise<void>((resolve) => { lockTaken = resolve; });
    const entries: SharedEntry[] = [{
      name: 'state.json',
      how: 'derive-json',
      derive: (source, current) => {
        order.push('derived');
        return { ...current, ...source };
      },
      lock: async (_targetPath, operation) => {
        order.push('locked');
        lockTaken();
        await operation();
        order.push('unlocked');
      },
    }];
    fs.writeFileSync(path.join(home, 'state.json'), '{"theme":"dark"}');

    const provisioned = provisionAccountFolder({ accountFolder: account, defaultHome: home, entries });
    await locked;
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['locked']);

    closeRead('{}');
    await read;
    await provisioned;
    expect(order).toEqual(['locked', 'read closed', 'derived', 'unlocked']);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf-8'))).toEqual({ theme: 'dark' });
  });
});

describe('the source a derived file is written under', () => {
  it('is agent_account_settings for the Claude settings file', async () => {
    fs.writeFileSync(path.join(home, 'settings.json'), '{"theme":"dark"}');
    await provisionAccountFolder({ accountFolder: account, defaultHome: home, entries: CLAUDE_ACCOUNT_SUPPORT.sharedEntries });

    expect(sourceOf('settings.json')).toBe('agent_account_settings');
  });

  it('is agent_account_state for an entry that names none', async () => {
    const entries: SharedEntry[] = [{ name: 'state.json', how: 'derive-json', derive: (source, current) => ({ ...current, ...source }) }];
    fs.writeFileSync(path.join(home, 'state.json'), '{"theme":"dark"}');
    await provisionAccountFolder({ accountFolder: account, defaultHome: home, entries });

    expect(sourceOf('state.json')).toBe('agent_account_state');
  });
});
