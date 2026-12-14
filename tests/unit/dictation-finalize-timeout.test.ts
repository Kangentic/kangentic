/**
 * A dictation stop whose worker does not answer in time (Sentry DESKTOP-6T).
 *
 * The stop used to wait 30 s, reject, and lose the utterance, and the IPC wrap
 * reported that rejection at the threshold with nothing to say whether the
 * worker was slow, stuck or gone. Now the stop commits the live text the user
 * watched, the client keeps listening for the late answer, and one report goes
 * out when that watch ends, tagged with how it ended.
 *
 * The real DictationClient and TranscriptionService run here, over a stub
 * worker (a fake `utilityProcess.fork` child) and fake timers. Only the
 * chokepoint reporter, the hardware probe and the model files are replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const { mockFork, reportMock } = vi.hoisted(() => ({ mockFork: vi.fn(), reportMock: vi.fn() }));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  utilityProcess: { fork: mockFork },
}));

vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));

vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

vi.mock('../../src/main/transcription/hardware/detect-hardware', () => ({
  detectHardware: vi.fn(async () => ({
    cpuModel: 'Test CPU', cpuCores: 8, totalRamGb: 16, hasAvx2: true, gpu: 'none', platform: 'linux', arch: 'x64',
  })),
  selectTier: vi.fn(() => 'accurate-base'),
}));

vi.mock('../../src/main/transcription/models/model-manager', () => ({
  ensureModel: vi.fn(async (model: { id: string; engineKind: string }) => ({ modelId: model.id, kind: model.engineKind, dir: '/mock/dir', paths: {} })),
  isModelInstalled: vi.fn(() => true),
  listInstalledModels: vi.fn(() => []),
  deleteModel: vi.fn(),
}));

vi.mock('../../src/main/transcription/engines/engine-selection', () => ({
  listEngineInfos: vi.fn(() => []),
  computeEngineKey: vi.fn(() => 'hybrid-key'),
  finalNeedsSentenceCase: vi.fn(() => false),
  selectEngine: vi.fn(),
}));

import { DictationClient, FINALIZE_LATE_WAIT_MS } from '../../src/main/transcription/dictation-client';
import { selectEngine, type EngineSelection } from '../../src/main/transcription/engines/engine-selection';
import type { ModelDef } from '../../src/main/transcription/models/model-registry';
import { TranscriptionService, lateByBucket, heldForBucket } from '../../src/main/transcription/transcription-service';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

// Mirrors the private FINALIZE_TIMEOUT_MS in dictation-client.ts.
const FINALIZE_TIMEOUT_MS = 30_000;
/** 20 ms frames: 600 is a 12 s hold. */
const TWELVE_SECONDS_OF_FRAMES = 600;

function modelDef(id: string, engineKind: ModelDef['engineKind']): ModelDef {
  return {
    id,
    engineKind,
    displayName: id,
    license: 'MIT',
    accuracy: { rank: 1, label: 'Basic accuracy' },
    approxSizeMb: 10,
    files: [],
    roles: {},
  };
}

function hybridSelection(isRemote = false): EngineSelection {
  return {
    id: 'hybrid',
    info: { id: 'hybrid', displayName: 'Hybrid', streaming: true, punctuation: true, license: 'MIT', requiresModelDownload: true },
    models: [modelDef('live-model', 'online-transducer'), modelDef('final-model', 'offline-nemo-transducer')],
    liveModelId: 'live-model',
    liveModelKind: 'online-transducer',
    finalModelId: 'final-model',
    isRemote,
    language: 'en',
  } as EngineSelection;
}

interface FakeChild extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  pid: number | undefined;
  /** What the client drains into its StderrTail: it only listens for `data`. */
  stderr: EventEmitter;
}

// The phrases the worker's event-loop watchdog writes (stderr-tail.ts).
const HELD_LINE = '[dictation-worker] event loop held for 31000 ms\n';
const NOT_SCHEDULED_LINE = '[dictation-worker] process not scheduled for 31000 ms\n';
/** Above the worker commit ceiling, so the idle recycle uses the short window. */
const OVER_COMMIT_CEILING_BYTES = 2 * 1024 * 1024 * 1024;
const HEAVY_IDLE_WINDOW_MS = 2 * 60_000;

let child: FakeChild;
/** Left unset, so the real commit reader (which needs Electron's `app`) is never asked. */
let forkedChildPid: number | undefined;

/** Every message the client posted of one type. */
function posted(type: string): Array<{ id?: number; dictationSessionId?: string }> {
  return child.postMessage.mock.calls.map((call) => call[0]).filter((message) => message.type === type);
}

/** Start a press: the stub worker answers the session's create at once. */
async function startPress(service: TranscriptionService): Promise<string> {
  const { dictationSessionId } = await service.start({ engineMode: 'auto', language: 'en' });
  return dictationSessionId;
}

function holdFor(service: TranscriptionService, dictationSessionId: string, frames: number): void {
  for (let frame = 0; frame < frames; frame++) service.ingest(dictationSessionId, new Int16Array(320));
}

function workerSays(message: Record<string, unknown>): void {
  child.emit('message', message);
}

function finalizeRequestId(): number {
  const [request] = posted('finalize');
  return request.id as number;
}

beforeEach(() => {
  vi.useFakeTimers();
  reportMock.mockReset();
  forkedChildPid = undefined;
  mockFork.mockReset();
  mockFork.mockImplementation(() => {
    child = new EventEmitter() as FakeChild;
    child.kill = vi.fn();
    child.pid = forkedChildPid;
    child.stderr = new EventEmitter();
    child.postMessage = vi.fn((message: { type: string; id?: number }) => {
      if (message.type === 'createSession' || message.type === 'prewarm') {
        queueMicrotask(() => child.emit('message', { type: 'result', id: message.id }));
      }
    });
    return child;
  });
  vi.mocked(selectEngine).mockReturnValue(hybridSelection());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a dictation stop whose worker does not answer in time', () => {
  it('commits the live text at the threshold, and reports once, after the late answer, with how it ended', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const finals: string[] = [];
    service.on('final', (_id: string, text: string) => finals.push(text));
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'ship the release notes' });
    holdFor(service, dictationSessionId, TWELVE_SECONDS_OF_FRAMES);

    const stop = service.finalize(dictationSessionId);
    workerSays({ type: 'finalize-step', dictationSessionId, step: 'decode' });
    workerSays({ type: 'finalize-step', dictationSessionId, step: 'final_load_wait' });

    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await expect(stop).resolves.toBe('ship the release notes');
    expect(finals).toEqual(['ship the release notes']);
    expect(reportMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    workerSays({ type: 'result', id: finalizeRequestId(), text: 'Ship the release notes.' });
    await vi.advanceTimersByTimeAsync(0);

    expect(reportMock).toHaveBeenCalledTimes(1);
    const [error, options] = reportMock.mock.calls[0];
    expect((error as Error).name).toBe('DictationTimeoutError');
    expect(options).toEqual({
      tags: { stage: 'finalize', outcome: 'late_answer' },
      detailTags: {
        late_by: '<15s',
        finalize_step: 'final_load_wait',
        engine: 'hybrid',
        live_model_kind: 'online-transducer',
        final_model_kind: 'offline-nemo-transducer',
        held_for: '10-60s',
        committed: 'partial',
        worker_held: 'no',
        worker_not_scheduled: 'no',
      },
    });
    // The worker answered, so it closed the session itself.
    expect(posted('cancel')).toEqual([]);
    client.dispose();
  });

  it('refuses the stop when there is no live text, and reports no_answer and cancels once the watch ends', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);

    const stop = service.finalize(dictationSessionId);
    const refused = expect(stop).rejects.toBeInstanceOf(RefusalError);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await refused;
    expect(reportMock).not.toHaveBeenCalled();
    expect(posted('cancel')).toEqual([]);

    await vi.advanceTimersByTimeAsync(FINALIZE_LATE_WAIT_MS);

    expect(reportMock).toHaveBeenCalledTimes(1);
    const [, options] = reportMock.mock.calls[0];
    expect(options.tags).toEqual({ stage: 'finalize', outcome: 'no_answer' });
    expect(options.detailTags).toMatchObject({ finalize_step: 'not_started', committed: 'none', held_for: '<10s' });
    expect(options.detailTags).not.toHaveProperty('late_by');
    expect(posted('cancel')).toEqual([{ type: 'cancel', dictationSessionId }]);
    client.dispose();
  });

  it('reports late_error for a worker that answers late with an error', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS + 50_000);
    await expect(stop).resolves.toBe('hello');
    workerSays({ type: 'error', id: finalizeRequestId(), message: 'decode failed' });
    await vi.advanceTimersByTimeAsync(0);

    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1].tags).toEqual({ stage: 'finalize', outcome: 'late_error' });
    expect(reportMock.mock.calls[0][1].detailTags.late_by).toBe('45-90s');
    client.dispose();
  });

  it('reports worker_exit for a worker that exits during the watch', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await expect(stop).resolves.toBe('hello');
    child.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(0);

    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1].tags).toEqual({ stage: 'finalize', outcome: 'worker_exit' });
    client.dispose();
  });

  it('reports nothing when dictation is turned off during the watch', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await expect(stop).resolves.toBe('hello');
    client.release();
    await vi.advanceTimersByTimeAsync(FINALIZE_LATE_WAIT_MS);

    expect(reportMock).not.toHaveBeenCalled();
    client.dispose();
  });

  it('reports nothing for a remote engine, whose latency is the user\'s own server', async () => {
    vi.mocked(selectEngine).mockReturnValue(hybridSelection(true));
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await expect(stop).resolves.toBe('hello');
    await vi.advanceTimersByTimeAsync(FINALIZE_LATE_WAIT_MS);

    expect(reportMock).not.toHaveBeenCalled();
    client.dispose();
  });

  it('reports nothing when the app quits during the watch', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await expect(stop).resolves.toBe('hello');
    client.dispose();
    await vi.advanceTimersByTimeAsync(FINALIZE_LATE_WAIT_MS);

    expect(reportMock).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only live partial as no text: refuses the stop and reports committed none', async () => {
    const client = new DictationClient();
    const service = new TranscriptionService(client);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: '   ' });

    const stop = service.finalize(dictationSessionId);
    const refused = expect(stop).rejects.toBeInstanceOf(RefusalError);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await refused;
    await vi.advanceTimersByTimeAsync(FINALIZE_LATE_WAIT_MS);

    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1].detailTags.committed).toBe('none');
    client.dispose();
  });
});

describe('the worker state tags on a late finalize report', () => {
  /** Press, speak, and send the stop; resolves once the worker has been sent the finalize. */
  async function sendStop(service: TranscriptionService, beforeStop?: () => void): Promise<{ stop: Promise<string> }> {
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });
    beforeStop?.();
    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(posted('finalize')).toHaveLength(1);
    return { stop };
  }

  async function endWatchWithLateResult(stop: Promise<string>): Promise<Record<string, string>> {
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await stop;
    workerSays({ type: 'result', id: finalizeRequestId(), text: 'Hello.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(reportMock).toHaveBeenCalledTimes(1);
    return reportMock.mock.calls[0][1].detailTags as Record<string, string>;
  }

  it('tags worker_held when a held-loop line lands after the finalize was sent', async () => {
    const client = new DictationClient();
    const { stop } = await sendStop(new TranscriptionService(client));
    child.stderr.emit('data', HELD_LINE);

    const detailTags = await endWatchWithLateResult(stop);

    expect(detailTags).toMatchObject({ worker_held: 'yes', worker_not_scheduled: 'no' });
    client.dispose();
  });

  it('tags worker_not_scheduled when a not-scheduled line lands after the finalize was sent', async () => {
    const client = new DictationClient();
    const { stop } = await sendStop(new TranscriptionService(client));
    child.stderr.emit('data', NOT_SCHEDULED_LINE);

    const detailTags = await endWatchWithLateResult(stop);

    expect(detailTags).toMatchObject({ worker_held: 'no', worker_not_scheduled: 'yes' });
    client.dispose();
  });

  it('does not count lines written before the finalize was sent', async () => {
    const client = new DictationClient();
    const { stop } = await sendStop(new TranscriptionService(client), () => {
      child.stderr.emit('data', HELD_LINE);
      child.stderr.emit('data', NOT_SCHEDULED_LINE);
    });

    const detailTags = await endWatchWithLateResult(stop);

    expect(detailTags).toMatchObject({ worker_held: 'no', worker_not_scheduled: 'no' });
    client.dispose();
  });
});

describe('the idle recycle around a late finalize watch', () => {
  it('stays off while the watch is open and is armed when it ends, so the worker is recycled one window later', async () => {
    forkedChildPid = 4242;
    const client = new DictationClient(undefined, { readCommitBytes: () => OVER_COMMIT_CEILING_BYTES });
    const service = new TranscriptionService(client);
    const recycled = vi.fn();
    client.on('recycled', recycled);
    const dictationSessionId = await startPress(service);
    workerSays({ type: 'partial', dictationSessionId, text: 'hello' });
    const servingWorker = child;

    const stop = service.finalize(dictationSessionId);
    await vi.advanceTimersByTimeAsync(FINALIZE_TIMEOUT_MS);
    await stop;

    // Still inside the watch, 85 s after the threshold.
    await vi.advanceTimersByTimeAsync(85_000);
    expect(servingWorker.kill).not.toHaveBeenCalled();
    expect(recycled).not.toHaveBeenCalled();

    // The late answer ends the watch and arms the recycle from here. Had the
    // recycle been armed at the threshold instead, it would already have fired.
    workerSays({ type: 'result', id: finalizeRequestId(), text: 'Hello.' });
    await vi.advanceTimersByTimeAsync(HEAVY_IDLE_WINDOW_MS - 1_000);
    expect(servingWorker.kill).not.toHaveBeenCalled();
    expect(recycled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(servingWorker.kill).toHaveBeenCalledTimes(1);
    expect(recycled).toHaveBeenCalledTimes(1);
    client.dispose();
  });
});

describe('report buckets', () => {
  it.each([
    [0, '<15s'],
    [14_999, '<15s'],
    [15_000, '15-45s'],
    [44_999, '15-45s'],
    [45_000, '45-90s'],
  ])('lateByBucket(%i ms) is %s', (lateMs, bucket) => {
    expect(lateByBucket(lateMs)).toBe(bucket);
  });

  // 20 ms per frame.
  it.each([
    [499, '<10s'],
    [500, '10-60s'],
    [2_999, '10-60s'],
    [3_000, '1-5m'],
    [14_999, '1-5m'],
    [15_000, '5m+'],
  ])('heldForBucket(%i frames) is %s', (frameCount, bucket) => {
    expect(heldForBucket(frameCount)).toBe(bucket);
  });
});
