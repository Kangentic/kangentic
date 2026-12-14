import { EventEmitter } from 'events';
import type {
  DictationConfig,
  DictationHardwareProfile,
  DictationInfo,
  DictationModelProgress,
  DictationStartOptions,
  DictationStartResult,
} from '../../shared/types';
import { detectHardware, selectTier } from './hardware/detect-hardware';
import { computeEngineKey, finalNeedsSentenceCase, selectEngine, type EngineSelection } from './engines/engine-selection';
import { deleteModel, ensureModel, isModelInstalled, listInstalledModels } from './models/model-manager';
import { getModel, type ModelDef } from './models/model-registry';
import { buildDictationInfo, primaryModel } from './dictation-info';
import { trackFeatureUsed } from '../analytics/usage';
import { createChokepointReporter, isNetworkFailure } from '../analytics/handled-report';
import type { ResolvedModel } from './engines/transcription-engine';
import { DictationClient, FinalizeTimeoutError, dictationClient, type FinalizeLateOutcome } from './dictation-client';
import { RefusalError } from '../../shared/error-reporting/refusal';

/** What a finalize timeout report says about the engine, read off the selection
 *  at `start`. Every value is a registry id or kind, never user text. */
interface FinalizeReportFacts {
  engine: string;
  liveModelKind: string;
  finalModelKind: string;
  remote: boolean;
}

interface ActiveDictation {
  /** How many PCM frames this session has ingested so far. The finalize drain
   *  barrier waits for this to reach the renderer's sent-frame count. */
  frameCount: number;
  /** Set by finalize while it waits for the last frames; ingest pokes it. */
  onFrame?: () => void;
  /** The last live hypothesis, the text the user is watching. A finalize that
   *  does not answer in time commits it. */
  lastPartial: string;
  reportFacts: FinalizeReportFacts;
}

/** One PCM frame is 320 samples at 16 kHz, the renderer worklet's
 *  FRAME_SAMPLES (`src/renderer/audio/pcm-worklet.js`, which main cannot import). */
const FRAME_MS = 20;

function reportFactsFor(selected: EngineSelection): FinalizeReportFacts {
  const finalModel = selected.models.find((model) => model.id === selected.finalModelId);
  return {
    engine: selected.id,
    liveModelKind: selected.liveModelKind ?? 'none',
    finalModelKind: finalModel?.engineKind ?? 'none',
    remote: selected.isRemote,
  };
}

/** How far past the threshold a late answer came, as a bucket. */
export function lateByBucket(lateMs: number): string {
  if (lateMs < 15_000) return '<15s';
  if (lateMs < 45_000) return '15-45s';
  return '45-90s';
}

/** How long the key was held, as a bucket, from the frames the session took in. */
export function heldForBucket(frameCount: number): string {
  const heldMs = frameCount * FRAME_MS;
  if (heldMs < 10_000) return '<10s';
  if (heldMs < 60_000) return '10-60s';
  if (heldMs < 5 * 60_000) return '1-5m';
  return '5m+';
}

/** Upper bound on the finalize drain wait. A frame that never arrives (genuine
 *  loss) must not hang the decode, so the barrier resolves after this regardless.
 *  In the normal case the frames are already in and the barrier is a no-op. */
const FRAME_DRAIN_TIMEOUT_MS = 500;

interface PreparedModels {
  resolved: ResolvedModel[];
  needsDownload: boolean;
}

/** A model whose download failed, named so the error event can say which: the
 *  Dictation tab marks only that model's line failed. It keeps the cause's
 *  message, so the text the user reads is the same. */
class ModelDownloadError extends Error {
  readonly modelId: string;

  constructor(modelId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Model download failed', { cause });
    this.name = 'ModelDownloadError';
    this.modelId = modelId;
  }
}

/** One report per dictation failure class per run. */
const dictationReporter = createChokepointReporter('dictation');

/** Rejections that are not defects: the worker went away (its crash reports itself) or was turned off. */
const DICTATION_NOT_A_DEFECT: ReadonlySet<string> = new Set([
  'DictationUnavailableError',
  'DictationWorkerLostError',
  'DictationTurnedOffError',
]);

/**
 * Report a dictation engine that failed to prepare, start or warm. Left out: the
 * worker going away or being turned off, a download the network failed, and a
 * remote engine's own failure (its text names the user's server). A download
 * that failed some other way reports by its cause, since `ModelDownloadError`
 * itself is an expected class. A timeout reports: it is a hang.
 */
function reportDictationFailure(error: unknown, remote: boolean): void {
  if (error instanceof Error && DICTATION_NOT_A_DEFECT.has(error.name)) return;
  if (remote && error instanceof Error && error.name === 'DictationWorkerError') return;
  const reported = error instanceof ModelDownloadError ? error.cause : error;
  if (error instanceof ModelDownloadError && isNetworkFailure(reported)) return;
  dictationReporter.report(reported, { tags: { stage: error instanceof ModelDownloadError ? 'download' : 'prepare' } });
}

/**
 * Report a finalize that did not answer within the client's threshold, once its
 * late watch says how it ended (Sentry DESKTOP-6T was sent at the threshold and
 * could say nothing more). `outcome` is the latch key's half: a worker that
 * answered late and one that never answered are different defects. The rest
 * describes this one press. Left out: dictation turned off or the app quitting
 * during the watch, and a remote engine, whose latency is the user's own server.
 */
function reportFinalizeTimeout(
  error: FinalizeTimeoutError,
  outcome: FinalizeLateOutcome,
  facts: FinalizeReportFacts,
  frameCount: number,
  committedPartial: boolean,
): void {
  if (outcome.kind === 'turned_off' || facts.remote) return;
  const detailTags: Record<string, string> = {
    finalize_step: outcome.step,
    engine: facts.engine,
    live_model_kind: facts.liveModelKind,
    final_model_kind: facts.finalModelKind,
    held_for: heldForBucket(frameCount),
    committed: committedPartial ? 'partial' : 'none',
    worker_held: outcome.workerHeld ? 'yes' : 'no',
    worker_not_scheduled: outcome.workerNotScheduled ? 'yes' : 'no',
  };
  if (outcome.lateMs !== null) detailTags.late_by = lateByBucket(outcome.lateMs);
  dictationReporter.report(error, { tags: { stage: 'finalize', outcome: outcome.kind }, detailTags });
}

/** The model a `downloadModel` failure names: the one whose download failed,
 *  else the first of the selection for a failure no download was tagged with. */
function failedModelId(selected: EngineSelection, error: unknown): string {
  return error instanceof ModelDownloadError ? error.modelId : selected.models[0].id;
}

/**
 * The single transcription funnel and choke point. The renderer's local PCM
 * stream and a future mobile/network source both reach the active engine
 * through `ingest(dictationSessionId, pcm)` - the transport-agnostic boundary.
 * Emits `'partial'` (revising hypothesis) and `'final'` (committed text)
 * events, which the IPC handler forwards to the renderer popup. The handler
 * then writes only the finalized text into the focused PTY.
 *
 * The engine itself - sherpa-onnx-node, whose native module a C++ throw
 * inside can crash whatever process it runs in (DESKTOP-X) - runs in the
 * `kangentic-dictation` utilityProcess worker, never here. This service owns
 * only session bookkeeping (the active map, the frame-drain barrier) and
 * model download; `DictationClient` (dictation-client.ts) is the boundary to
 * the worker, and the warm-engine LRU that used to live on this class now
 * lives worker-side (dictation-worker.ts), since only the worker ever holds
 * a real engine object. See engines/transcription-engine.ts for the
 * engine-selection/engine-build split and .claude/rules/dictation-out-of-process.md.
 *
 * Engines are kept WARM (in the worker), but only as far as they are cheap.
 * The renderer pre-warms the selected engine the moment dictation is enabled
 * (and on every model change), which loads the live model so the first press
 * streams partials at once. The refinement model loads on the first press
 * itself, overlapped with the utterance (see
 * engines/hybrid-engine.ts), and is then REUSED across presses - until the
 * worker has gone IDLE_SHUTDOWN_MS without a request, when DictationClient
 * recycles it (a process exit is the only thing that gives onnxruntime's
 * reservation back) and this service warms a fresh live-only one. So a user
 * who dictated once this morning pays for the live model for the rest of the
 * day, not for the accurate one. Turning dictation off releases the worker
 * outright.
 */
export class TranscriptionService extends EventEmitter {
  private readonly active = new Map<string, ActiveDictation>();
  /** The config of the last `prewarm(config)`, so a recycled worker can be
   *  warmed straight back to the live-only baseline. Null once dictation is
   *  turned off (or this service is disposed), so a late recycle warms nothing. */
  private warmConfig: DictationConfig | null = null;
  /** Bumped by every `prewarm()` call (null included) and `dispose()`. A
   *  prewarm that finds itself stale after its awaits stops before touching
   *  the worker: a disable landing mid-warm must not spawn a worker after the
   *  user turned dictation off, and a superseded config must not load a
   *  second engine. It also decides whose failure is worth reporting. */
  private prewarmGeneration = 0;
  // In-flight main-side prep (model download, keyed by engineKey) so a
  // prewarm racing the first press (or two near-simultaneous presses) share
  // one prep and its progress events. It is not what keeps a file from being
  // fetched twice: two configs that share a model have different engine keys,
  // so the downloader itself shares a download per file (`downloadOrJoin` in
  // models/download-model.ts). The worker's own warm/warming maps separately
  // dedupe the ENGINE LOAD half.
  private readonly warming = new Map<string, Promise<PreparedModels>>();
  /** The engine the last press or warm asked for. Only its prep puts progress
   *  on the model-progress stream, which draws one bar: a prep a settings change
   *  left behind goes on downloading, and the two would take turns on the bar. */
  private shownEngineKey: string | null = null;
  /** The bar a prep has up, so the next prep can end it when it downloads
   *  nothing. Null once another download draws on the bar: a model being
   *  replaced ends its own. */
  private unfinishedPrepProgress: DictationModelProgress | null = null;
  /** Models this run has already replaced. Files carry no checksum, so a load
   *  failure cannot be told from corruption: an out-of-memory failure reads the
   *  same. This caps the cost of that at one download per model per run. */
  private readonly replacedModels = new Set<string>();
  /** Replacements in flight, by model id. `prepareModels` waits on these so a
   *  press never reads a model, or starts downloading it, around its delete. */
  private readonly replacing = new Map<string, Promise<boolean>>();
  private counter = 0;

  constructor(private readonly client: DictationClient = dictationClient) {
    super();
    this.client.on('partial', (dictationSessionId: string, text: string) => {
      const entry = this.active.get(dictationSessionId);
      if (entry) {
        entry.lastPartial = text;
        this.emit('partial', dictationSessionId, text);
      }
    });
    // An idle recycle killed a worker that held the accurate model; bring the
    // baseline back so the next press still streams partials instantly.
    // Silent: a failure here would toast half an hour after the last press,
    // out of any context, and the next press reports its own failure anyway.
    this.client.on('recycled', () => {
      if (this.warmConfig) void this.prewarm(this.warmConfig, { silent: true });
    });
    this.client.on('model-load-failed', (modelId: string) => {
      void this.replaceModel(modelId);
    });
  }

  /**
   * Delete a model the addon refused and download it again, so a corrupt file
   * fixes itself rather than failing every press from now on. The press that hit
   * it has already failed, or committed its live text if only the refinement
   * model was bad; the next one finds the new files. Never rejects: a delete that
   * fails leaves the file for the next failed load, and a failed download reports
   * on the model-progress stream like any other.
   */
  private async replaceModel(modelId: string): Promise<void> {
    if (this.replacedModels.has(modelId)) return;
    const model = getModel(modelId);
    if (!model) return;
    this.replacedModels.add(modelId);
    console.warn(`[transcription] ${modelId} failed to load; downloading it again`);
    const replacement = this.downloadReplacement(model);
    this.replacing.set(modelId, replacement);
    const replaced = await replacement;
    this.replacing.delete(modelId);
    if (replaced && this.warmConfig) void this.prewarm(this.warmConfig, { silent: true });
  }

  private async downloadReplacement(model: ModelDef): Promise<boolean> {
    // A prep already running may be downloading this model, or reach it later in its set.
    // The delete would take that download's `.part` file with it.
    await Promise.allSettled(this.warming.values());
    try {
      deleteModel(model.id);
    } catch (error) {
      // On Windows a file still open elsewhere refuses the delete. Nothing downloaded,
      // so this spends no replacement and the next failed load tries again.
      console.warn(`[transcription] could not delete ${model.id}:`, error instanceof Error ? error.message : error);
      this.replacedModels.delete(model.id);
      return false;
    }
    try {
      // The engine id goes unused: nothing reads what this resolves, only the files it leaves.
      await this.ensureModels([model], model.id);
      const totalBytes = totalModelBytes([model]);
      this.emitModelProgress({ modelId: model.id, status: 'done', downloadedBytes: totalBytes, totalBytes });
      return true;
    } catch (error) {
      console.warn(`[transcription] could not download ${model.id} again:`, error instanceof Error ? error.message : error);
      this.reportPrepareFailure(error);
      return false;
    }
  }

  /**
   * Begin a dictation session. Reuses a warm engine when the resolved engine +
   * model selection matches (instant), else loads it (and downloads the model
   * if missing, surfacing progress in the popup).
   */
  async start(options: DictationStartOptions): Promise<DictationStartResult> {
    const config = normalizeConfig(options);
    const profile = await detectHardware();
    const selected = selectEngine(profile, config);
    const engineKey = computeEngineKey(selected, config);

    let prepared: PreparedModels;
    try {
      prepared = await this.prepareModels(selected, engineKey);
    } catch (error) {
      throw this.reportPrepareFailure(error, { remote: selected.isRemote });
    }

    const dictationSessionId = `dictation-${++this.counter}`;
    this.active.set(dictationSessionId, { frameCount: 0, lastPartial: '', reportFacts: reportFactsFor(selected) });
    try {
      await this.client.createSession({
        dictationSessionId,
        engineKey,
        selection: selected,
        models: prepared.resolved,
        remote: config.remote,
        warmCap: this.warmCap(profile),
        sessionOptions: { language: config.language ?? 'en' },
      });
    } catch (error) {
      this.active.delete(dictationSessionId);
      // A REJECT here does not prove the worker never created the session -
      // a timeout means the client gave up while the worker was still
      // building/loading, and that createSession may still land and
      // active.set() a live session in the worker nobody will ever
      // finalize/cancel. cancel() is a safe no-op everywhere else (crash: no
      // child to send to; a worker-reported error: never got as far as
      // active.set), so send it unconditionally rather than only in the
      // timeout case.
      this.client.cancel(dictationSessionId);
      throw this.reportPrepareFailure(error, { remote: selected.isRemote });
    }

    return {
      dictationSessionId,
      engineId: selected.id,
      modelId: primaryModel(selected.models)?.id ?? null,
      needsDownload: prepared.needsDownload,
      sentenceCaseFinal: finalNeedsSentenceCase(selected),
    };
  }

  /**
   * Pre-load the live engine for the given config so the next press streams
   * partials at once (the accurate model waits for the press itself). A
   * best-effort background call that never rejects. A failed download names
   * its model on the Dictation tab through model progress, unless `silent`, and
   * any other failure is only logged. Passing `null` (dictation was disabled)
   * releases the worker outright.
   */
  async prewarm(config: DictationConfig | null, options?: { silent?: boolean }): Promise<void> {
    const generation = ++this.prewarmGeneration;
    if (!config) {
      this.warmConfig = null;
      for (const dictationSessionId of [...this.active.keys()]) {
        this.cancel(dictationSessionId);
      }
      this.client.release();
      return;
    }
    this.warmConfig = config;
    let remote = false;
    try {
      const profile = await detectHardware();
      const selected = selectEngine(profile, config);
      remote = selected.isRemote;
      const engineKey = computeEngineKey(selected, config);
      const prepared = await this.prepareModels(selected, engineKey);
      // Superseded during the awaits: by a disable (the worker must stay
      // dead) or by a newer config (whose own prewarm carries the load).
      if (generation !== this.prewarmGeneration) return;
      await this.client.ensureWarm({
        engineKey,
        selection: selected,
        models: prepared.resolved,
        remote: config.remote,
        warmCap: this.warmCap(profile),
      });
    } catch (error) {
      // Superseded: a release() rejects the request this warm was waiting on,
      // and that is the user turning dictation off, not a failure. A newer
      // config's own warm carries the load.
      if (generation !== this.prewarmGeneration) return;
      // Best-effort: a failed warm only means the next press pays the load,
      // and the next warm or press retries. The log line is the trace.
      console.warn('[transcription] dictation warm failed:', error instanceof Error ? error.message : error);
      if (!options?.silent) this.reportPrepareFailure(error, { remote });
    }
  }

  /**
   * Download (if missing) every model the selection needs and resolve their
   * on-disk paths, deduped by engineKey. Does NOT touch the worker - the
   * caller sends the result on to createSession/ensureWarm for that half.
   */
  private async prepareModels(selected: EngineSelection, engineKey: string): Promise<PreparedModels> {
    this.shownEngineKey = engineKey;
    const replacements = selected.models.flatMap((model) => this.replacing.get(model.id) ?? []);
    if (replacements.length > 0) await Promise.all(replacements);

    const pending = this.warming.get(engineKey);
    if (pending) return pending;

    const needsDownload = selected.models.some((model) => !isModelInstalled(model));
    const promise = this.downloadAndResolve(selected, engineKey, needsDownload);
    this.warming.set(engineKey, promise);
    try {
      return await promise;
    } finally {
      this.warming.delete(engineKey);
    }
  }

  private async downloadAndResolve(selected: EngineSelection, engineKey: string, needsDownload: boolean): Promise<PreparedModels> {
    const isShown = (): boolean => this.shownEngineKey === engineKey;
    const resolved = await this.ensureModels(selected.models, selected.id, isShown);
    if (isShown()) {
      if (needsDownload && selected.models.length > 0) {
        const totalBytes = totalModelBytes(selected.models);
        this.emitModelProgress({ modelId: selected.models[0].id, status: 'done', downloadedBytes: totalBytes, totalBytes });
      } else if (this.unfinishedPrepProgress) {
        this.emitModelProgress({ ...this.unfinishedPrepProgress, status: 'done' });
      }
    }
    return { resolved, needsDownload };
  }

  /** Return the Error to throw for a failed engine prep, and put a failed
   *  DOWNLOAD on the model-progress stream as an 'error' naming that model.
   *  Only a download goes there: the stream is the download's, and the
   *  Dictation tab reads its 'error' as "Download failed" on the model's line.
   *  A failed worker load would name a model that downloaded fine, so it is
   *  reported only through the Error: a press shows it, and a warm logs it. */
  private reportPrepareFailure(error: unknown, context: { remote: boolean } = { remote: false }): Error {
    const message = error instanceof Error ? error.message : 'Failed to prepare the dictation engine';
    if (error instanceof ModelDownloadError) {
      this.emitModelProgress({ modelId: error.modelId, status: 'error', downloadedBytes: 0, totalBytes: 0, error: message });
    }
    reportDictationFailure(error, context.remote);
    return new Error(message);
  }

  /**
   * Warm-engine cap: 2 on the accurate tier (hold the previously-used model so
   * an A/B switch back to it is instant), 1 on the low-resource tier (do not pin
   * two large models on a weak machine). Computed here (the profile comes from
   * detectHardware, which needs the `app` module) and passed to the worker
   * rather than re-derived there.
   *
   * Two stays right for 600 MB live models too. onnxruntime keeps a disposed
   * engine's arena reserved in-process, so a cap of 1 frees nothing: a switch
   * away and back with a cap of 1 grew the worker by an engine at each step,
   * where a cap of 2 serves the switch back from the warm engine (figures in
   * DictationClient's IDLE_SHUTDOWN_MS note).
   */
  private warmCap(profile: DictationHardwareProfile): number {
    return selectTier(profile) === 'streaming-tiny' ? 1 : 2;
  }

  private emitModelProgress(progress: DictationModelProgress, fromPrep = false): void {
    this.unfinishedPrepProgress = fromPrep && progress.status === 'downloading' ? progress : null;
    this.emit('model-progress', progress);
  }

  /**
   * Download (if missing) and resolve every model in the set, emitting a single
   * aggregate progress bar across the whole set (the hybrid pulls two models).
   * A prep passes `isShown`, and nothing is emitted while it says another prep
   * has the bar.
   */
  private async ensureModels(models: ModelDef[], engineId: string, isShown?: () => boolean): Promise<ResolvedModel[]> {
    const resolved: ResolvedModel[] = [];
    const totalBytes = totalModelBytes(models);
    let priorBytes = 0;
    // Throttle: the file download fires onProgress per network chunk (~11k times
    // for a 730 MB model). Emit at most every 150 ms so the popup bar animates
    // smoothly without flooding IPC, but always emit the final byte so it hits 100%.
    let lastEmitMs = 0;
    for (const model of models) {
      let resolvedPaths: Awaited<ReturnType<typeof ensureModel>>;
      try {
        resolvedPaths = await ensureModel(model, (progress) => {
          if (isShown && !isShown()) return;
          const downloadedBytes = priorBytes + progress.downloadedBytes;
          const now = Date.now();
          if (now - lastEmitMs < 150 && downloadedBytes < totalBytes) return;
          lastEmitMs = now;
          // The aggregate drives the popup's one bar; the per-model pair drives
          // the Dictation tab's line for this model.
          this.emitModelProgress({
            modelId: model.id,
            status: 'downloading',
            downloadedBytes,
            totalBytes,
            modelDownloadedBytes: progress.downloadedBytes,
            modelTotalBytes: progress.totalBytes,
          }, isShown !== undefined);
        });
      } catch (error) {
        throw new ModelDownloadError(model.id, error);
      }
      priorBytes += Math.round(model.approxSizeMb * 1024 * 1024);
      resolved.push({ id: model.id, engineId, kind: resolvedPaths.kind, paths: resolvedPaths.paths });
    }
    return resolved;
  }

  /**
   * Pre-download the model for the given config (the settings "Download" button),
   * emitting progress. Resolves when the model is present; a no-op for the
   * remote/stub engines that carry no model.
   */
  async downloadModel(config: DictationConfig): Promise<void> {
    const profile = await detectHardware();
    const selected = selectEngine(profile, config);
    if (selected.models.length === 0) return;
    try {
      await this.ensureModels(selected.models, selected.id);
      const totalBytes = totalModelBytes(selected.models);
      this.emitModelProgress({ modelId: selected.models[0].id, status: 'done', downloadedBytes: totalBytes, totalBytes });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Model download failed';
      this.emitModelProgress({ modelId: failedModelId(selected, error), status: 'error', downloadedBytes: 0, totalBytes: 0, error: message });
      throw new Error(message, { cause: error });
    }
  }

  /**
   * Feed one PCM frame (16 kHz mono Int16) into the active session. This is
   * the transport-agnostic ingest boundary (local IPC today, a future
   * remote client later). Unknown ids are ignored (a late frame after stop).
   * Fire-and-forget to the worker, mirroring the original direct
   * `session.push()` call - see dictation-client.ts's push() for the
   * ordering argument that keeps this safe against the finalize drain.
   */
  ingest(dictationSessionId: string, pcm: Int16Array): void {
    const entry = this.active.get(dictationSessionId);
    if (!entry) return;
    this.client.push(dictationSessionId, pcm);
    entry.frameCount += 1;
    entry.onFrame?.();
  }

  /** Flush the session and return the finalized, committed text. The engine
   *  itself stays warm in the worker for the next press; only the session
   *  is disposed there.
   *
   *  Drain barrier: PCM frames arrive over a fire-and-forget channel while this
   *  `stop` arrives over a separate invoke channel, so the last few frames can
   *  still be in flight when finalize runs. When the renderer reports how many
   *  frames it sent (`expectedFrames`), wait (bounded) until they have all been
   *  ingested before decoding, so the refinement always sees the COMPLETE
   *  utterance and the tail is never cut off. */
  async finalize(dictationSessionId: string, expectedFrames?: number): Promise<string> {
    const entry = this.active.get(dictationSessionId);
    if (!entry) return '';
    if (typeof expectedFrames === 'number' && expectedFrames > 0) {
      await this.waitForFrames(entry, expectedFrames, FRAME_DRAIN_TIMEOUT_MS);
      // A concurrent cancel() during the drain wait disposes this session and
      // removes it from `active`. Bail rather than finalize a disposed session
      // (which would double-dispose and emit a spurious empty 'final').
      if (!this.active.has(dictationSessionId)) return '';
    }
    let text: string;
    try {
      text = await this.client.finalize(dictationSessionId);
    } catch (error) {
      if (!(error instanceof FinalizeTimeoutError)) {
        // A worker CRASH or a worker-REPORTED error already cleans up the
        // worker-side session as part of that failure; cancel() is a safe
        // no-op wherever the worker has already forgotten this session.
        this.client.cancel(dictationSessionId);
        throw error;
      }
      // A finalize that did not answer in time. No cancel: the worker may
      // still be decoding, and the client's late watch cancels the session
      // itself if nothing comes back. Closing it now would turn a late answer
      // into an error and spoil the report, which waits for that outcome.
      const committedPartial = entry.lastPartial.trim().length > 0;
      const frameCount = entry.frameCount;
      void error.outcome.then((outcome) => {
        reportFinalizeTimeout(error, outcome, entry.reportFacts, frameCount, committedPartial);
      });
      if (!committedPartial) {
        // refusal-wrap-ok: classified as FinalizeTimeoutError, which reports at its outcome above.
        throw new RefusalError('The dictation worker did not respond in time', { cause: error });
      }
      // The words the user watched as they spoke, committed rather than lost.
      // The renderer replaces its preview with them, cased as it cased the preview.
      text = entry.lastPartial;
    } finally {
      entry.onFrame = undefined;
      this.active.delete(dictationSessionId);
    }
    this.emit('final', dictationSessionId, text);
    // Adoption signal for a completed utterance; the two early returns above
    // (no session, cancelled mid-drain) never count. Main dedups to once per
    // day.
    trackFeatureUsed('dictation');
    return text;
  }

  /** Resolve once the session has ingested `expectedFrames` frames, or after
   *  `timeoutMs` (a lost frame must never hang finalize). Event-driven via
   *  `entry.onFrame`, so it resolves the instant the final frame lands. */
  private waitForFrames(
    entry: ActiveDictation,
    expectedFrames: number,
    timeoutMs: number,
  ): Promise<void> {
    if (entry.frameCount >= expectedFrames) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        entry.onFrame = undefined;
        resolve();
      };
      entry.onFrame = () => {
        if (entry.frameCount >= expectedFrames) finish();
      };
      // Safety net: a genuinely lost frame must not hang finalize. The timer is
      // idempotent with the frame-count path, so whichever fires first wins.
      setTimeout(finish, timeoutMs);
    });
  }

  /** Whether a session is still recording or finalizing. A session leaves this
   *  set when it is finalized or cancelled, so a window that started one and
   *  never ended it (a crash) holds nothing once main cancels it. */
  isActive(dictationSessionId: string): boolean {
    return this.active.has(dictationSessionId);
  }

  /** Abort a dictation session without committing any text (engine stays warm). */
  cancel(dictationSessionId: string): void {
    const entry = this.active.get(dictationSessionId);
    if (!entry) return;
    this.client.cancel(dictationSessionId);
    this.active.delete(dictationSessionId);
  }

  /** Hardware profile + available engines for the settings panel. */
  async getInfo(config: DictationConfig): Promise<DictationInfo> {
    return {
      ...buildDictationInfo(await detectHardware(), config, listInstalledModels()),
      // The dictation worker gave up after repeated crashes: name why, so the
      // settings panel can say so instead of leaving push-to-talk a silent
      // dead end. Mirrors EmbedClient.crashReason surfaced in the Knowledge Graph tab.
      workerUnavailable: this.client.crashed,
      workerError: this.client.crashReason ?? undefined,
    };
  }

  /** Release in-flight sessions and the worker (synchronous-shutdown safe). */
  dispose(): void {
    this.warmConfig = null;
    this.prewarmGeneration += 1;
    for (const dictationSessionId of [...this.active.keys()]) {
      this.cancel(dictationSessionId);
    }
    this.client.dispose();
  }
}

function normalizeConfig(options: DictationStartOptions): DictationConfig {
  return {
    enabled: true,
    engineMode: options.engineMode,
    mode: options.mode,
    modelId: options.modelId ?? null,
    liveModelId: options.liveModelId ?? null,
    language: options.language,
  };
}

/** Aggregate approximate download size of a model set, in bytes (floored at 1). */
function totalModelBytes(models: ModelDef[]): number {
  return Math.max(1, Math.round(models.reduce((sum, model) => sum + model.approxSizeMb, 0) * 1024 * 1024));
}
