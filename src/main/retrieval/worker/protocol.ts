/**
 * The messages between the retrieval worker (`retrieval-worker.ts`, the
 * `kangentic-retrieval` utility process) and its client in main
 * (`retrieval-client.ts`).
 *
 * The worker owns every read and write of the retrieval index: the `memory_*`
 * tables, the vec0 and full-text tables, the turn-usage ledger and the task
 * summaries. Main schedules work and asks for results; it never runs a
 * retrieval query itself. Both processes open the same WAL database file, so
 * SQLite lets one of them write at a time (see `db/transaction.ts`).
 *
 * `RetrievalMethods` is the one list of what the worker answers: a method's
 * params and result types are declared once here and checked on both sides.
 */

import type { RetrievalMethods } from './methods';
import type { KnowledgeGraphBuildProgress } from '../../../shared/types';
import type { VecLoadCause } from '../vec-load-cause';
import type { AppNapActivityState } from '../../platform/app-nap-activity';

export type { RetrievalMethods };
export type RetrievalMethod = keyof RetrievalMethods;
export type MethodParams<Method extends RetrievalMethod> = RetrievalMethods[Method]['params'];
export type MethodResult<Method extends RetrievalMethod> = RetrievalMethods[Method]['result'];

/** Sent once, right after the fork: what the worker cannot work out itself. A
 *  worker is forked with no arguments, so it cannot see `--data-dir`, and it
 *  has no `app` to resolve the unpacked sqlite-vec binary with. */
export interface InitMessage {
  type: 'init';
  /** Where the project databases are (`PATHS.projectsDir` in main). */
  projectsDir: string;
  /** The sqlite-vec loadable binary, or null when main could not resolve it. */
  vecLoadablePath: string | null;
  /** The checkpoint thread's bundle (`retrieval-checkpoint-thread.js`, unpacked
   *  in a packaged build). Absent or null: checkpoints run on the worker's loop. */
  checkpointThreadPath?: string | null;
  /** Whether main holds its App Nap activity now (`worker-app-nap.ts`), so a
   *  worker forked mid-turn holds one from its start. Absent: not held. */
  appNapHeld?: boolean;
}

/** Main began or ended its App Nap activity; the worker does the same. */
export interface AppNapHeldMessage {
  type: 'appNapHeld';
  held: boolean;
}

export interface RequestMessage<Method extends RetrievalMethod = RetrievalMethod> {
  type: 'request';
  id: number;
  method: Method;
  params: MethodParams<Method>;
}

export interface ShutdownMessage {
  type: 'shutdown';
}

export type ToWorkerMessage = InitMessage | RequestMessage | ShutdownMessage | AppNapHeldMessage;

export interface ReadyMessage {
  type: 'ready';
}

export type ReplyMessage =
  | { type: 'reply'; id: number; ok: true; result: unknown }
  /** `errorName` and `errorCode` keep the failure's class and errno across the
   *  process line, so main can tell a SQLite lock from a defect. Optional: an
   *  older worker sends the message alone. `dbFileExists` comes with a
   *  `SQLITE_CANTOPEN` of one project's database: whether its file was there. */
  | { type: 'reply'; id: number; ok: false; error: string; errorName?: string; errorCode?: string; dbFileExists?: boolean };

/** macOS: the worker's App Nap activity would not load, begin, end or pass its self-check. */
const RETRIEVAL_APP_NAP_FAILURE_CODE_LIST = ['app_nap_load', 'app_nap_begin', 'app_nap_end', 'app_nap_check'] as const;

export type RetrievalAppNapFailureCode = (typeof RETRIEVAL_APP_NAP_FAILURE_CODE_LIST)[number];

export const RETRIEVAL_APP_NAP_FAILURE_CODES: ReadonlySet<string> = new Set<RetrievalAppNapFailureCode>(RETRIEVAL_APP_NAP_FAILURE_CODE_LIST);

/** How many of the packages a packaged app unpacks had no folder on disk (`unpacked-packages.ts`). */
const UNPACKED_MISSING_BUCKET_LIST = ['0', '1', '2-4', '>=5'] as const;

export type UnpackedMissingBucket = (typeof UNPACKED_MISSING_BUCKET_LIST)[number];

/** Main checks a bucket against these before it becomes a tag, since a type stops at the wire. */
export const UNPACKED_MISSING_BUCKETS: ReadonlySet<string> = new Set<UnpackedMissingBucket>(UNPACKED_MISSING_BUCKET_LIST);

/** How loading a late extension into the databases already open ended: every one took it, or why one did not. */
export type VecLateLoad = 'loaded' | VecLoadCause;

/**
 * A failure the worker handled and main should hear of, by a fixed code. The
 * worker cannot import Sentry (`retrieval-out-of-process.md`), so main reports
 * it. Sent once per code per worker run.
 */
export interface HandledErrorMessage {
  type: 'handledError';
  code: 'sqlite_vec_load' | RetrievalAppNapFailureCode;
  errorName?: string;
  errorCode?: string;
  /** Why the loader refused the extension, read from SQLite's message in the
   *  worker (`vec-load-cause.ts`). The message itself never crosses. */
  loadCause?: VecLoadCause;
  /** Whether the extension's file was at the path main resolved. */
  fileExists?: boolean;
  /** Whether the folder that path names was there: the platform package
   *  (`sqlite-vec-windows-x64`), so a missing folder reads apart from a lone missing file. */
  dirExists?: boolean;
  /** Packaged app, file missing: how many unpacked packages were missing at the failure. */
  unpackedMissing?: UnpackedMissingBucket;
  /** Packaged app, file missing: whether it was there after `VEC_RECHECK_DELAY_MS`. */
  fileAppeared?: boolean;
  /** The file came late: how its load into the open databases ended. Absent with none open. */
  lateLoad?: VecLateLoad;
}

/** Something main should react to that the worker noticed on its own. */
export type RetrievalEventName =
  /** A project's graph snapshot shows something new: a map rebuilt, records swept. */
  | 'graph-changed'
  /** A first build moved on. Carries `progress`, so nothing reads the snapshot for it. */
  | 'graph-progress';

export interface EventMessage {
  type: 'event';
  event: RetrievalEventName;
  projectId: string;
  /** With `graph-progress` only. */
  progress?: KnowledgeGraphBuildProgress;
}

/** A synchronous span the worker measured at 16 ms or more, relayed so main's
 *  dev lag report can name work that ran in the worker. */
export interface SlowSpanMessage {
  type: 'slow-span';
  label: string;
  ms: number;
}

/** The shortest write hold the worker posts to main. A shorter one cannot
 *  explain a write on main that waited out its 5 s busy timeout. */
export const LONG_WRITE_HOLD_MS = 1_000;

/** A write transaction of the worker's that held the database's lock at
 *  least `LONG_WRITE_HOLD_MS`, posted when it committed, in production too.
 *  Main keeps the recent ones for a `SQLITE_BUSY` report's `sqlite_busy`
 *  context (`src/main/diagnostics/sqlite-busy-holders.ts`, Sentry DESKTOP-5V),
 *  which it builds `SQLITE_BUSY_REPORT_DELAY_MS` after the failure. */
export interface WriteHoldMessage {
  type: 'write-hold';
  heldMs: number;
}

/** The message the worker posts for a committed hold of `heldMs`, or null for one too short to post. */
export function writeHoldMessageFor(heldMs: number): WriteHoldMessage | null {
  return heldMs >= LONG_WRITE_HOLD_MS ? { type: 'write-hold', heldMs: Math.round(heldMs) } : null;
}

/** A line the worker logged. Its stdout goes nowhere and its stderr is kept
 *  for crash reports, so its console reaches main's log this way. */
export interface LogMessage {
  type: 'log';
  level: 'log' | 'info' | 'warn' | 'error';
  text: string;
}

/** The worker's App Nap activity changed state. Main keeps the last one for a
 *  crash report, since a worker that is not answering cannot be asked then. */
export interface AppNapStateMessage {
  type: 'appNapState';
  state: AppNapActivityState;
}

export type FromWorkerMessage = ReadyMessage | ReplyMessage | EventMessage | SlowSpanMessage | LogMessage | HandledErrorMessage | WriteHoldMessage | AppNapStateMessage;

/** The class and errno of a thrown value, for the wire. Names that are not class names are left out. */
export function errorShapeOf(error: unknown): { errorName?: string; errorCode?: string } {
  if (!(error instanceof Error)) return {};
  const shape: { errorName?: string; errorCode?: string } = {};
  if (/^[A-Za-z_$][\w$]{0,63}$/.test(error.name)) shape.errorName = error.name;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) shape.errorCode = code;
  return shape;
}
