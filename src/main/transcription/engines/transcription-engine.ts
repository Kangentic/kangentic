import type { DictationEngineInfo, DictationModelEngineKind } from '../../../shared/types';

/**
 * A model resolved on disk and ready to load. `paths` holds the absolute
 * locations of the model's files keyed by role (e.g. `encoder`/`decoder`/
 * `joiner` for a transducer, `encoder`/`decoder`/`tokens` for whisper). `kind`
 * lets a composite engine (hybrid) route each model to the right sub-engine.
 * Engines that need no model (stub/remote) receive an empty array.
 */
export interface ResolvedModel {
  id: string;
  engineId: string;
  kind: DictationModelEngineKind;
  /** Absolute paths to the model's files, keyed by role. */
  paths: Record<string, string>;
}

/**
 * sherpa-onnx refused a model's files at load. Since 2.0 a corrupt model rejects
 * here instead of aborting the process, and the files will fail the same way
 * every time, since `isModelInstalled` checks only that they exist. So it names
 * the model: `HybridEngine` reports it and main replaces the files. Thrown around
 * the addon's load call and nowhere else, so a timeout, a worker exit or a missing
 * slot can never read as a bad model and delete one.
 */
export class ModelLoadError extends Error {
  readonly modelId: string;

  constructor(modelId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'The model failed to load', { cause });
    this.name = 'ModelLoadError';
    this.modelId = modelId;
  }
}

/**
 * The step a finalize was on, as a fixed word main can send in a report of a
 * finalize that did not answer in time (DESKTOP-6T). The worker says `decode`
 * as it hands the session its finalize; `HybridEngine` then names its own steps:
 * waiting for the accurate model to load, decoding with it, or committing the
 * live text instead.
 */
export type FinalizeStepName = 'decode' | 'final_load_wait' | 'final_decode' | 'live_fallback';

/**
 * Per-dictation-session creation options. `onPartial` is called repeatedly
 * by streaming engines with the latest (possibly revising) hypothesis; it is
 * safe to revise because the live transcript renders in the popup, not the
 * terminal. Only `finalize()`'s return value is committed to the PTY.
 */
export interface CreateSessionOptions {
  /** Capture rate is fixed at 16 kHz mono; engines may assert on this. */
  sampleRate: 16000;
  language: string;
  onPartial: (text: string) => void;
  /** Called as `finalize()` moves between its steps. Optional: only an engine
   *  with steps worth naming calls it. */
  onFinalizeStep?: (step: FinalizeStepName) => void;
}

/**
 * A live transcription session. PCM frames (16 kHz mono Int16) are pushed in
 * via the service funnel; `finalize()` flushes the engine and returns the
 * committed text; `cancel()` aborts without committing; `dispose()` releases
 * any native resources held by the session.
 */
export interface TranscriptionEngineSession {
  push(pcm: Int16Array): void;
  finalize(): Promise<string>;
  cancel(): void;
  dispose(): void;
  /**
   * Resolves once work this session put on the libuv threadpool has settled.
   * `cancel()` and `dispose()` are synchronous by contract, so neither can wait
   * for a decode already running; the worker calls this afterwards and holds off
   * disposing the engine until it resolves. Optional because most engines end a
   * session with nothing outstanding: the streaming transducer decodes inside
   * `push()`, and the remote and stub engines hold no threadpool work. The two
   * offline engines do, on two paths - the chunked-offline live loop between
   * passes, and either of them during the final decode, which a cancel can land
   * on top of. Never rejects.
   */
  drain?(): Promise<void>;
}

/**
 * The pluggable transcription engine boundary. Implementations live under
 * `src/main/transcription/engines/` and follow the agent/board adapter
 * convention: nothing outside that folder branches on a specific engine id;
 * callers read `info`. The selection-to-engine mapping is split across a
 * process boundary (see DESKTOP-X /
 * .claude/rules/dictation-out-of-process.md): `engine-selection.ts` (main)
 * maps a config to an `EngineSelection` - pure data, no `sherpa-onnx-node`
 * import - and `engine-build.ts` (the `kangentic-dictation` utilityProcess
 * worker only) is the one place that constructs a concrete engine from it.
 * `TranscriptionService` (main) owns session bookkeeping and routes all
 * audio (local renderer PCM today, a future mobile client later) to the
 * worker via `DictationClient`; the engines themselves - and every
 * `TranscriptionEngine` / `TranscriptionEngineSession` instance - live only
 * in the worker.
 */
export interface TranscriptionEngine {
  readonly info: DictationEngineInfo;
  /** Load weights. Single-model engines take a one-element array; the hybrid
   *  takes both its transducer and whisper models; stub/remote take `[]`. */
  load(models: ResolvedModel[]): Promise<void>;
  createSession(options: CreateSessionOptions): TranscriptionEngineSession;
  dispose(): Promise<void>;
}
