/**
 * Two callers that need one missing model file share one download (Sentry
 * DESKTOP-5S, GitHub #1224). Each used to start its own into the same `.part`:
 * the first renamed it away, and the second's rename failed with ENOENT, which
 * the Dictation tab showed as "Download failed". Two configs that share a model
 * have different engine keys, so a settings change mid-download did it.
 *
 * The real downloader runs against a local server that holds a response
 * mid-body until the test lets it go. The service block keeps the real
 * `computeEngineKey` and the real model manager on purpose: with one key for
 * both configs the service's own dedupe would hide the bug.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: { fork: vi.fn() },
}));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));
vi.mock('../../src/main/transcription/hardware/detect-hardware', () => ({
  detectHardware: vi.fn(async () => ({ cpuModel: 'Test CPU', cpuCores: 8, totalRamGb: 16, hasAvx2: true, gpu: 'none', platform: 'linux', arch: 'x64' })),
  selectTier: vi.fn(() => 'accurate-base'),
}));
vi.mock('../../src/main/transcription/models/model-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/transcription/models/model-registry')>()),
  getModel: vi.fn(),
}));
vi.mock('../../src/main/transcription/engines/engine-selection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/transcription/engines/engine-selection')>()),
  selectEngine: vi.fn(),
}));

import { PATHS } from '../../src/main/config/paths';
import type { DictationClient } from '../../src/main/transcription/dictation-client';
import { computeEngineKey, selectEngine, type EngineSelection } from '../../src/main/transcription/engines/engine-selection';
import { downloadModelFiles } from '../../src/main/transcription/models/download-model';
import { getModel, type ModelDef } from '../../src/main/transcription/models/model-registry';
import { TranscriptionService } from '../../src/main/transcription/transcription-service';
import type { DictationConfig, DictationModelProgress } from '../../src/shared/types';

const FIRST_HALF = 'first half, ';
const SECOND_HALF = 'second half';
const BODY = FIRST_HALF + SECOND_HALF;

let server: http.Server;
let baseUrl = '';
let destination = '';
let requestsByPath: Map<string, number>;
/** Responses to a `/held/` path, waiting with half their body sent. */
let heldResponses: http.ServerResponse[];
/** Off once the test lets go, so a later request is answered whole. */
let holding = true;

beforeEach(async () => {
  destination = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-model-sharing-'));
  requestsByPath = new Map();
  heldResponses = [];
  holding = true;
  server = http.createServer((request, response) => {
    const urlPath = request.url ?? '';
    requestsByPath.set(urlPath, (requestsByPath.get(urlPath) ?? 0) + 1);
    response.writeHead(200, { 'content-length': String(BODY.length) });
    if (holding && urlPath.startsWith('/held/')) {
      response.write(FIRST_HALF);
      heldResponses.push(response);
      return;
    }
    response.end(BODY);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function finishHeldResponses(): void {
  holding = false;
  for (const response of heldResponses) response.end(SECOND_HALF);
}

function dropHeldResponses(): void {
  holding = false;
  for (const response of heldResponses) response.destroy();
}

/** Start a download of the held file, and record the byte counts it reports. */
function startDownload(): { outcome: Promise<PromiseSettledResult<void>>; reported: number[] } {
  const reported: number[] = [];
  const download = downloadModelFiles(
    { files: [{ url: `${baseUrl}/held/model`, file: 'model.bin' }], approxSizeMb: 1 },
    destination,
    (progress) => reported.push(progress.downloadedBytes),
  );
  // Settled into a value at once, so a rejection is never unhandled while the test waits.
  const outcome = Promise.allSettled([download]).then(([result]) => result);
  return { outcome, reported };
}

/** Two downloads of one file, the second started while the first is mid-body. A
 *  second download reports bytes whether it joined or made its own request, so
 *  waiting on that works with and without the sharing. */
async function startTwoDownloads() {
  const first = startDownload();
  await expect.poll(() => first.reported.length).toBeGreaterThan(0);
  const second = startDownload();
  await expect.poll(() => second.reported.length).toBeGreaterThan(0);
  return { first, second };
}

describe('two downloads of one model file', () => {
  it('make one request, and both resolve with the whole file', async () => {
    const { first, second } = await startTwoDownloads();
    finishHeldResponses();

    expect((await first.outcome).status).toBe('fulfilled');
    expect((await second.outcome).status).toBe('fulfilled');
    expect(requestsByPath.get('/held/model')).toBe(1);
    expect(fs.readFileSync(path.join(destination, 'model.bin'), 'utf8')).toBe(BODY);
    expect(fs.readdirSync(destination)).toEqual(['model.bin']);
  });

  it('show the second caller the bytes already in, then the same count to the end', async () => {
    const { first, second } = await startTwoDownloads();
    expect(second.reported[0]).toBe(FIRST_HALF.length);
    finishHeldResponses();
    await Promise.all([first.outcome, second.outcome]);

    // The last report is the estimated total, so the one before it is the last count of real bytes.
    expect(second.reported.at(-2)).toBe(BODY.length);
    expect(first.reported.at(-2)).toBe(BODY.length);
  });

  it('both fail when the shared one fails, and the next call downloads again', async () => {
    const { first, second } = await startTwoDownloads();
    dropHeldResponses();

    expect((await first.outcome).status).toBe('rejected');
    expect((await second.outcome).status).toBe('rejected');
    expect(requestsByPath.get('/held/model')).toBe(1);
    expect(fs.readdirSync(destination)).toEqual([]);

    expect((await startDownload().outcome).status).toBe('fulfilled');
    expect(requestsByPath.get('/held/model')).toBe(2);
    expect(fs.readFileSync(path.join(destination, 'model.bin'), 'utf8')).toBe(BODY);
  });
});

describe('a dictation settings change while the live model downloads', () => {
  function makeModel(id: string, urlPath: string, approxSizeMb: number): ModelDef {
    return {
      id,
      engineKind: 'offline-nemo-transducer',
      displayName: id,
      license: 'MIT',
      accuracy: { rank: 1, label: 'Basic accuracy' },
      approxSizeMb,
      files: [{ url: `${baseUrl}${urlPath}`, file: 'model.bin' }],
      roles: { model: 'model.bin' },
    };
  }

  function makeSelection(live: ModelDef, final: ModelDef): EngineSelection {
    return {
      id: 'hybrid',
      info: { id: 'hybrid', displayName: 'Hybrid', streaming: true, punctuation: true, license: 'MIT', requiresModelDownload: true },
      models: [live, final],
      liveModelId: live.id,
      liveModelKind: live.engineKind,
      finalModelId: final.id,
      isRemote: false,
      language: 'en',
    };
  }

  function makeConfig(finalModelId: string): DictationConfig {
    return { enabled: true, engineMode: 'auto', modelId: finalModelId, liveModelId: 'shared-live', language: 'en' };
  }

  function selectionFor(finalModelId: string): EngineSelection {
    const live = makeModel('shared-live', '/held/live', 1);
    // Different sizes, so each prep's progress events carry a total of their own.
    if (finalModelId === 'final-before') return makeSelection(live, makeModel('final-before', '/final-before', 2));
    if (finalModelId === 'final-after') return makeSelection(live, makeModel('final-after', '/final-after', 4));
    const installed = makeModel('installed', '/installed', 8);
    return makeSelection(installed, installed);
  }

  let service: TranscriptionService;
  let client: EventEmitter;
  let ensureWarm: ReturnType<typeof vi.fn>;
  let progress: DictationModelProgress[];
  const totalsReported = (): Set<number> => new Set(progress.map((event) => event.totalBytes));

  beforeEach(() => {
    vi.spyOn(PATHS, 'modelDir').mockImplementation((modelId: string) => path.join(destination, modelId));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(selectEngine).mockImplementation((_profile, config) => selectionFor(config.modelId ?? ''));
    ensureWarm = vi.fn(async () => undefined);
    client = Object.assign(new EventEmitter(), { ensureWarm });
    service = new TranscriptionService(client as unknown as DictationClient);
    progress = [];
    service.on('model-progress', (event: DictationModelProgress) => progress.push(event));
  });

  /** Change the final model while the live one is mid-download. Resolves once
   *  each prep has reported progress; `finished` settles once both are over. */
  async function changeFinalModelMidDownload(): Promise<{ finished: Promise<unknown> }> {
    const firstWarm = service.prewarm(makeConfig('final-before'));
    await expect.poll(() => totalsReported().size).toBe(1);
    const secondWarm = service.prewarm(makeConfig('final-after'));
    await expect.poll(() => totalsReported().size).toBe(2);
    return { finished: Promise.all([firstWarm, secondWarm]) };
  }

  it('shows only the new choice, not the old one beside it', async () => {
    const { finished } = await changeFinalModelMidDownload();
    const eventsBeforeFinish = progress.length;
    finishHeldResponses();
    await finished;

    const newTotal = (1 + 4) * 1024 * 1024;
    expect(new Set(progress.slice(eventsBeforeFinish).map((event) => event.totalBytes))).toEqual(new Set([newTotal]));
    expect(progress.some((event) => event.modelId === 'final-after')).toBe(true);
    expect(progress.filter((event) => event.status === 'done')).toHaveLength(1);
    expect(progress.at(-1)?.status).toBe('done');
  });

  it('clears the bar when the new choice needs no download, and shows it again on a change back', async () => {
    fs.mkdirSync(path.join(destination, 'installed'));
    fs.writeFileSync(path.join(destination, 'installed', 'model.bin'), BODY);

    const firstWarm = service.prewarm(makeConfig('final-before'));
    await expect.poll(() => progress.length).toBeGreaterThan(0);
    await service.prewarm(makeConfig('installed'));
    expect(progress.at(-1)?.status).toBe('done');
    const eventsWhileAway = progress.length;

    const changeBack = service.prewarm(makeConfig('final-before'));
    finishHeldResponses();
    await Promise.all([firstWarm, changeBack]);

    const shownAgain = progress.slice(eventsWhileAway);
    expect(shownAgain.some((event) => event.status === 'downloading' && event.modelId === 'final-before')).toBe(true);
    expect(shownAgain.at(-1)?.status).toBe('done');
  });

  it('leaves the bar of a model being replaced alone when the new choice needs no download', async () => {
    fs.mkdirSync(path.join(destination, 'installed'));
    fs.writeFileSync(path.join(destination, 'installed', 'model.bin'), BODY);
    vi.mocked(getModel).mockReturnValue(makeModel('shared-live', '/held/live', 1));

    client.emit('model-load-failed', 'shared-live');
    await expect.poll(() => progress.length).toBeGreaterThan(0);
    await service.prewarm(makeConfig('installed'));
    expect(progress.map((event) => event.status)).not.toContain('done');

    finishHeldResponses();
    await expect.poll(() => progress.at(-1)?.status).toBe('done');
    // The replacement warms the engine back, its last step.
    await expect.poll(() => ensureWarm.mock.calls.length).toBe(2);
  });

  it('downloads the live model once when only the final model changed', async () => {
    // What makes the service's own dedupe miss.
    expect(computeEngineKey(selectionFor('final-before'), makeConfig('final-before')))
      .not.toBe(computeEngineKey(selectionFor('final-after'), makeConfig('final-after')));

    const { finished } = await changeFinalModelMidDownload();
    finishHeldResponses();
    await finished;

    expect(progress.filter((event) => event.status === 'error')).toEqual([]);
    expect(Object.fromEntries(requestsByPath)).toEqual({ '/held/live': 1, '/final-before': 1, '/final-after': 1 });
    // The first warm was superseded, so only the second loads an engine.
    expect(ensureWarm).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(destination, 'shared-live', 'model.bin'), 'utf8')).toBe(BODY);
  });
});
