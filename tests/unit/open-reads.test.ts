import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openReadBlockingRename, readFileTracked } from '../../src/main/open-reads';

// A write waits on these records, so one that outlived its read would hold every later
// save of that file back, and one dropped early would send it into a refused rename.

const originalPlatform = process.platform;
const filePath = path.join(os.tmpdir(), 'open-reads', 'Config.json');

/** Each `fs.promises.readFile` call stays open until its entry here ends it. */
let reads: { finish: (text: string) => void; fail: (error: Error) => void }[];

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

beforeEach(() => {
  reads = [];
  setPlatform('win32');
  vi.useFakeTimers();
  vi.spyOn(fs.promises, 'readFile').mockImplementation(() => new Promise<string>((resolve, reject) => {
    reads.push({ finish: resolve, fail: reject });
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setPlatform(originalPlatform);
});

describe('openReadBlockingRename', () => {
  it('waits for every open read of the file, one that fails and one that started later included', async () => {
    const first = readFileTracked(filePath).catch(() => 'failed');
    const settled = vi.fn();
    const waiting = openReadBlockingRename(filePath.toUpperCase());
    void waiting?.then(settled);
    const second = readFileTracked(filePath);

    reads[0].fail(new Error('EIO'));
    expect(await first).toBe('failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();

    reads[1].finish('{}');
    expect(await second).toBe('{}');
    await waiting;
    expect(openReadBlockingRename(filePath)).toBeNull();
  });

  it('lets the reader itself write as soon as it has the text', async () => {
    const read = readFileTracked(filePath).then(() => openReadBlockingRename(filePath));
    reads[0].finish('{}');
    expect(await read).toBeNull();
  });

  it('stops waiting for a read that never ends', async () => {
    void readFileTracked(filePath);
    const settled = vi.fn();
    void openReadBlockingRename(filePath)?.then(settled);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);

    reads[0].finish('{}');
    await vi.advanceTimersByTimeAsync(0);
  });

  it('never holds a write back off Windows, where the rename works over an open file', async () => {
    setPlatform('linux');
    const read = readFileTracked(filePath);
    expect(openReadBlockingRename(filePath)).toBeNull();
    reads[0].finish('{}');
    await read;
  });
});
