/**
 * One census per low-memory spell (Sentry DESKTOP-5C, 5P): the real sampler
 * drives the real census through `onSpellStart`, with the host request and the
 * report injected. A census on every tick would scan every same-user process
 * once a minute for as long as memory stays low; none at all leaves the next
 * spell as unexplained as the last. Its event goes at most once per 7 days
 * (DESKTOP-62), through the real send record on a temporary file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startHostMemorySampler } from '../../src/main/diagnostics/host-memory';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createHostMemoryCensus,
  createHostMemoryCensusSendRecord,
  HOST_MEMORY_CENSUS_SEND_INTERVAL_MS,
  type HostMemoryCensusRequester,
} from '../../src/main/diagnostics/host-memory-census';
import { emptyCensus, type HostMemoryCensusResult } from '../../src/main/pty/process-tag/memory-census';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/mock', getVersion: () => '0.0.0' } }));

/** A census whose event is always due, for the cases that are not about the rate. */
const ALWAYS_DUE = {
  report: () => true,
  keepOnScope: () => undefined,
  now: () => 0,
  sendRecord: { isDue: () => true, markSent: () => undefined },
};

const GB_IN_KB = 1024 * 1024;
const HEALTHY = { total: 16 * GB_IN_KB, free: 8 * GB_IN_KB, swapTotal: 38 * GB_IN_KB, swapFree: 20 * GB_IN_KB };
const LOW = { ...HEALTHY, swapFree: 0.2 * GB_IN_KB };

describe('the low-memory census trigger', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const originalInfo = (process as unknown as { getSystemMemoryInfo?: () => unknown }).getSystemMemoryInfo;
  let reading = HEALTHY;
  let recordFolder = '';

  beforeEach(() => {
    recordFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'census-trigger-'));
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    (process as unknown as { getSystemMemoryInfo: () => typeof reading }).getSystemMemoryInfo = () => reading;
    reading = HEALTHY;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    fs.rmSync(recordFolder, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', originalPlatform);
    if (originalInfo) (process as unknown as { getSystemMemoryInfo: typeof originalInfo }).getSystemMemoryInfo = originalInfo;
    else delete (process as unknown as { getSystemMemoryInfo?: unknown }).getSystemMemoryInfo;
  });

  function run(platform: NodeJS.Platform, answer: () => Promise<HostMemoryCensusResult>, options: { sent?: () => boolean } = {}) {
    const requests: number[][] = [];
    const sentNames: string[][] = [];
    const reports: Array<Record<string, string>> = [];
    const scoped: Array<Record<string, string>> = [];
    const failures: unknown[] = [];
    // The clock, held here so a test moves a week in one step instead of
    // fake-timing through a week of one-second ticks. The send record is the real one.
    const clock = { nowMs: Date.parse('2026-12-01T00:00:00.000Z') };
    const requester: HostMemoryCensusRequester = async (request) => {
      requests.push(request.electronPids);
      sentNames.push(request.agentProcessNames);
      return answer();
    };
    const census = createHostMemoryCensus({
      platform,
      requester: () => requester,
      electronPids: () => [10, 11],
      agentProcessNames: () => ['claude', '@anthropic-ai/claude-code'],
      classify: () => 'unknown',
      report: (tags) => {
        reports.push(tags);
        return options.sent ? options.sent() : true;
      },
      keepOnScope: (tags) => scoped.push(tags),
      now: () => clock.nowMs,
      sendRecord: createHostMemoryCensusSendRecord(path.join(recordFolder, 'host-memory-census.json')),
      failureReporter: { report: (error) => { failures.push(error); } },
    });
    const dispose = startHostMemorySampler({ intervalMs: 1000, onSpellStart: () => { void census.onSpellStart(); } });
    return { requests, sentNames, reports, scoped, failures, clock, dispose };
  }

  /** One spell ends and the next starts, on the 1 s sampler. */
  async function nextSpell(): Promise<void> {
    reading = HEALTHY;
    await vi.advanceTimersByTimeAsync(2000);
    reading = LOW;
    await vi.advanceTimersByTimeAsync(3000);
  }

  // Sentry DESKTOP-62: one event per spell filled the error stream at about 100
  // a month. Every spell still takes a census, logs it and keeps it on the
  // scope for the next crash; the event goes at most once per 7 days.
  it('takes one census per spell, and sends its event once per 7 days while every spell rides the scope', async () => {
    const { requests, sentNames, reports, scoped, clock, dispose } = run('win32', async () => ({ ...emptyCensus(true, false), otherSameUser: { bytes: 20 * 1024 ** 3, count: 300 } }));

    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(0);

    reading = LOW;
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toEqual([[10, 11]]);
    // The host imports no adapter: the agent names it matches labels against ride the request.
    expect(sentNames).toEqual([['claude', '@anthropic-ai/claude-code']]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ census: 'ok', other_same_user_gb: '16-32', other_same_user_count: '100+' });
    expect(scoped).toEqual(reports);

    clock.nowMs += HOST_MEMORY_CENSUS_SEND_INTERVAL_MS - 1;
    await nextSpell();
    expect(requests).toHaveLength(2);
    expect(reports).toHaveLength(1);
    expect(scoped).toHaveLength(2);

    clock.nowMs += 1;
    await nextSpell();
    expect(requests).toHaveLength(3);
    expect(reports).toHaveLength(2);
    expect(scoped).toHaveLength(3);
    dispose();
  });

  it('starts no window for an event that was not sent, so the next spell sends', async () => {
    let sent = false;
    const { reports, dispose } = run('win32', async () => emptyCensus(true, false), { sent: () => sent });
    reading = LOW;
    await vi.advanceTimersByTimeAsync(2000);
    expect(reports).toHaveLength(1);

    sent = true;
    await nextSpell();
    expect(reports).toHaveLength(2);
    await nextSpell();
    expect(reports).toHaveLength(2);
    dispose();
  });

  it('leaves the failed-census latch open when the report was not sent, so the next failed spell sends', async () => {
    let sendCount = 0;
    const { reports, dispose } = run('win32', async () => emptyCensus(true, true), { sent: () => { sendCount += 1; return sendCount > 1; } });
    reading = LOW;
    await vi.advanceTimersByTimeAsync(2000);
    expect(reports).toEqual([expect.objectContaining({ census: 'failed' })]);

    await nextSpell();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ census: 'failed' });

    await nextSpell();
    expect(reports).toHaveLength(2);
    dispose();
  });

  it('runs no census off Windows', async () => {
    const { requests, reports, dispose } = run('linux', async () => emptyCensus(true, false));
    reading = LOW;
    await vi.advanceTimersByTimeAsync(3000);

    expect(requests).toHaveLength(0);
    expect(reports).toHaveLength(0);
    dispose();
  });

  it('reports a host that did not answer once, and sends no census for it', async () => {
    const { reports, failures, dispose } = run('win32', async () => { throw new Error('host timed out'); });
    reading = LOW;
    await vi.advanceTimersByTimeAsync(3000);

    expect(failures).toHaveLength(1);
    expect(reports).toHaveLength(0);
    dispose();
  });

  // A host with no process reader answers `failed` and reports nothing itself,
  // so a failed census still sends, once per run, and never uses up the week a
  // good reading needs.
  it('sends a failed census once per run, keeps every one on the scope, and leaves the next good spell due', async () => {
    let failed = true;
    const { reports, scoped, dispose } = run('win32', async () => emptyCensus(true, failed));
    reading = LOW;
    await vi.advanceTimersByTimeAsync(2000);
    expect(reports).toEqual([expect.objectContaining({ census: 'failed' })]);

    await nextSpell();
    expect(reports).toHaveLength(1);
    expect(scoped).toEqual([expect.objectContaining({ census: 'failed' }), expect.objectContaining({ census: 'failed' })]);

    failed = false;
    await nextSpell();
    expect(reports).toEqual([expect.objectContaining({ census: 'failed' }), expect.objectContaining({ census: 'ok' })]);
    dispose();
  });

  // The devtools census measures a dogfood instance without a low spell. It
  // must log what a spell logs and send nothing, or measuring would file events.
  it('measures on demand: logs the buckets and the detail, and reports nothing', async () => {
    vi.useRealTimers();
    const warn = vi.mocked(console.warn);
    const reports: Array<Record<string, string>> = [];
    const census = createHostMemoryCensus({
      platform: 'win32',
      requester: () => async () => ({
        ...emptyCensus(true, false),
        otherSameUser: { bytes: 2 * 1024 ** 3, count: 3 },
        tagged: [{
          taskId: 'aaaaaaaa-1111-4111-8111-111111111111',
          hasLiveSession: true,
          bytes: 1024 ** 3,
          count: 1,
          earlierSession: { bytes: 1024 ** 3, count: 1 },
          parentGone: { bytes: 0, count: 0 },
          earlierAgent: { bytes: 0, count: 0 },
          earlierUnlabeled: { bytes: 0, count: 0 },
          parentGoneRepeated: { bytes: 0, count: 0 },
          parentGoneUnlabeled: { bytes: 0, count: 0 },
          detail: [{ label: 'node vite', bytes: 1024 ** 3, predatesSession: true, linkBroken: false }],
        }],
      }),
      electronPids: () => [],
      agentProcessNames: () => [],
      classify: () => 'unknown',
      ...ALWAYS_DUE,
      report: (tags) => {
        reports.push(tags);
        return true;
      },
      failureReporter: { report: () => undefined },
    });

    const reading = await census.measure();

    expect(reading?.tags).toMatchObject({ census: 'ok', other_same_user_gb: '2-4' });
    const line = 'unknown_tag task aaaaaaaa (1024 MB in 1): node vite (1024 MB, earlier session)';
    expect(reading?.detailLines).toEqual([line]);
    expect(warn).toHaveBeenCalledWith(`[host-memory] census detail ${line}`);
    expect(reports).toEqual([]);

    await census.onSpellStart();
    expect(reports).toHaveLength(1);
  });

  it('measures nothing off Windows', async () => {
    const census = createHostMemoryCensus({
      platform: 'linux',
      requester: () => async () => emptyCensus(true, false),
      electronPids: () => [],
      agentProcessNames: () => [],
      classify: () => 'unknown',
      ...ALWAYS_DUE,
      failureReporter: { report: () => undefined },
    });
    expect(await census.measure()).toBeNull();
  });

  it('starts no second census while one is still running', async () => {
    vi.useRealTimers();
    let release: (result: HostMemoryCensusResult) => void = () => undefined;
    const requests: number[] = [];
    const census = createHostMemoryCensus({
      platform: 'win32',
      requester: () => async () => {
        requests.push(1);
        return new Promise<HostMemoryCensusResult>((resolve) => { release = resolve; });
      },
      electronPids: () => [],
      agentProcessNames: () => [],
      classify: () => 'unknown',
      ...ALWAYS_DUE,
      failureReporter: { report: () => undefined },
    });
    const first = census.onSpellStart();
    await census.onSpellStart();
    expect(requests).toHaveLength(1);
    release(emptyCensus(true, false));
    await first;
    const next = census.onSpellStart();
    expect(requests).toHaveLength(2);
    release(emptyCensus(true, false));
    await next;
  });
});

// A spell can outlast a run (DESKTOP-5P: two days out of commit across
// relaunches), so the last send lives on disk: a relaunch inside the week must
// not send again.
describe('the census send record', () => {
  const sentAt = Date.parse('2026-12-01T12:00:00.000Z');
  let folder = '';
  let filePath = '';

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'census-send-record-'));
    filePath = path.join(folder, 'host-memory-census.json');
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('holds a relaunch inside 7 days, and is due again after them', () => {
    expect(createHostMemoryCensusSendRecord(filePath).isDue(sentAt)).toBe(true);
    createHostMemoryCensusSendRecord(filePath).markSent(sentAt);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8'))).toEqual({ lastSentAt: '2026-12-01T12:00:00.000Z' });

    const relaunched = createHostMemoryCensusSendRecord(filePath);
    expect(relaunched.isDue(sentAt + HOST_MEMORY_CENSUS_SEND_INTERVAL_MS - 1)).toBe(false);
    expect(relaunched.isDue(sentAt + HOST_MEMORY_CENSUS_SEND_INTERVAL_MS)).toBe(true);
  });

  it('holds the run from memory once marked, whatever the file says after', () => {
    const record = createHostMemoryCensusSendRecord(filePath);
    record.markSent(sentAt);
    fs.rmSync(filePath, { force: true });
    expect(record.isDue(sentAt + 1000)).toBe(false);
  });

  it('reads the file once per run, at the first check', () => {
    const record = createHostMemoryCensusSendRecord(filePath);
    expect(record.isDue(sentAt)).toBe(true);

    fs.writeFileSync(filePath, JSON.stringify({ lastSentAt: new Date(sentAt).toISOString() }));
    expect(record.isDue(sentAt + 1000)).toBe(true);
  });

  it('keeps a send in memory when the file cannot be written', () => {
    const record = createHostMemoryCensusSendRecord(path.join(folder, 'missing-folder', 'host-memory-census.json'));

    expect(() => record.markSent(sentAt)).not.toThrow();
    expect(record.isDue(sentAt + 1000)).toBe(false);
  });

  it('reads a malformed file, a wrong shape or a send in the future as due', () => {
    fs.writeFileSync(filePath, '{ not json');
    expect(createHostMemoryCensusSendRecord(filePath).isDue(sentAt)).toBe(true);

    fs.writeFileSync(filePath, JSON.stringify({ lastSentAt: 42 }));
    expect(createHostMemoryCensusSendRecord(filePath).isDue(sentAt)).toBe(true);

    fs.writeFileSync(filePath, JSON.stringify({ lastSentAt: 'not a date' }));
    expect(createHostMemoryCensusSendRecord(filePath).isDue(sentAt)).toBe(true);

    // A clock set back would otherwise hold the event for as long as it was moved.
    fs.writeFileSync(filePath, JSON.stringify({ lastSentAt: '2027-01-01T00:00:00.000Z' }));
    expect(createHostMemoryCensusSendRecord(filePath).isDue(sentAt)).toBe(true);
  });
});
