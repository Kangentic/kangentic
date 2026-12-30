import fs from 'node:fs/promises';
import type { TranscriptEntry } from '../../shared/types';
import { touchBounded } from './shared/bounded-lru';
import { timeSyncWork } from '../diagnostics/event-loop-lag';
import { parseWindowBytes } from './shared/transcript-truncation';

/** Per-block/content clamp so a multi-MB transcript never ships whole over IPC
 *  into React state. Individual spans over this are truncated with a marker.
 *  Exported so the index-fallback path in `transcript-service.ts` clamps by the
 *  identical rule instead of maintaining a second copy that could drift. */
export const MAX_SPAN_CHARS = 20_000;

/**
 * Cached results are keyed by `(sessionType, agentSessionId)`.
 *
 * The entry cap used to be 16, which is smaller than a single working set: a
 * `--resume` writes a NEW transcript file replaying its parent's whole
 * history, so one task resumed five times owns five files, and a live board
 * measured 20 files (319MB) behind ONE mobile Home-feed refresh. At 16 the
 * LRU evicted faster than the feed could reuse it, so every refresh re-parsed
 * from scratch - the cache was doing strictly negative work.
 *
 * Raised well past a realistic board, and bounded by BYTES as well so the
 * larger count cannot turn into unbounded memory: parsed entries are roughly
 * proportional to their source file, and a handful of 50MB transcripts would
 * otherwise dwarf everything else. Whichever bound binds first evicts.
 *
 * THE BYTE BUDGET COUNTS SOURCE BYTES, NOT RETAINED HEAP: the bytes a record's
 * entries can have been parsed from (`retainedSourceBytes`), at most two parse
 * windows of the file. That is a CONSERVATIVE proxy: measured on a real 137.9MB
 * transcript, a whole-file parse retained 12.7MB of entries (0.09x source), and
 * these records are truncated on top of that. So the nominal 192MB corresponds
 * to well under 192MB of heap in practice. The one place the proxy understates
 * cost is tool-heavy transcripts, because `truncateEntries` passes `tool_use`
 * blocks through by reference with their `input` deliberately unclamped.
 *
 * Kept at 192MB rather than lowered: the working set this exists to hold was
 * measured at 20 files / 319MB behind a single mobile Home-feed refresh, and
 * cutting under that reintroduces the thrash described above. The per-parse cap
 * (`MAX_PARSE_SOURCE_BYTES`) is what keeps any SINGLE record small.
 */
const CACHE_LIMIT = 64;
const CACHE_BYTE_BUDGET = 192 * 1024 * 1024;

export function clampSpan(text: string): string {
  if (text.length <= MAX_SPAN_CHARS) return text;
  return `${text.slice(0, MAX_SPAN_CHARS)}\n[truncated ${text.length - MAX_SPAN_CHARS} chars]`;
}

/**
 * Each parsed entry's clamped form, keyed by the parsed entry. A parser never
 * changes an entry after emitting it (Claude's incremental parse appends new
 * ones to the same array), so a re-parse that kept an entry gets back the SAME
 * clamped object. That stability is what lets the stitch, the revision and the
 * delta sent to a viewer skip entries that did not change.
 */
const clampedByParsed = new WeakMap<TranscriptEntry, TranscriptEntry>();

function clampEntry(entry: TranscriptEntry): TranscriptEntry {
  const known = clampedByParsed.get(entry);
  if (known) return known;
  let clamped: TranscriptEntry = entry;
  switch (entry.kind) {
    case 'user':
    case 'system':
      if (entry.text.length > MAX_SPAN_CHARS) clamped = { ...entry, text: clampSpan(entry.text) };
      break;
    case 'tool_result':
      if (entry.content.length > MAX_SPAN_CHARS) clamped = { ...entry, content: clampSpan(entry.content) };
      break;
    case 'assistant':
      if (entry.blocks.some((block) => block.type !== 'tool_use' && block.text.length > MAX_SPAN_CHARS)) {
        clamped = {
          ...entry,
          blocks: entry.blocks.map((block) =>
            block.type === 'tool_use' ? block : { ...block, text: clampSpan(block.text) },
          ),
        };
      }
      break;
  }
  clampedByParsed.set(entry, clamped);
  return clamped;
}

/** Apply the per-span clamp across every entry's text/blocks/content. A
 *  tool_use block's `input` is deliberately left untouched (the diff/tool-use
 *  renderer needs it intact). An entry with nothing to clamp is returned as
 *  is, and one already clamped returns its earlier result. */
export function truncateEntries(entries: TranscriptEntry[]): TranscriptEntry[] {
  return entries.map(clampEntry);
}

/** What a conversation's file looked like by stat, to tell later whether it changed. */
export interface FileSignature {
  sourcePath: string;
  mtimeMs: number;
  /** The file's own size, without its WAL: the byte budgets charge it. */
  size: number;
  /** The write-ahead log beside a SQLite source, or null for none (or an empty one). */
  wal: { mtimeMs: number; size: number } | null;
}

/**
 * An agent that keeps its conversations in SQLite names the database as their
 * source. In WAL mode a new row goes to `<database>-wal`, and the database file
 * does not change until a checkpoint, so its stat alone calls a conversation
 * that grew unchanged.
 */
const SQLITE_SOURCE = /\.db$/i;

async function readWalSignature(sourcePath: string): Promise<FileSignature['wal']> {
  if (!SQLITE_SOURCE.test(sourcePath)) return null;
  try {
    const { mtimeMs, size } = await fs.stat(`${sourcePath}-wal`);
    // Our own read-only open can leave an empty one, which holds no row.
    return size > 0 ? { mtimeMs, size } : null;
  } catch {
    // report-ok: a database has no WAL once its last connection closes
    return null;
  }
}

/** The file's signature now, or null when there is no such file. */
async function readFileSignature(sourcePath: string): Promise<FileSignature | null> {
  try {
    const [{ mtimeMs, size }, wal] = await Promise.all([fs.stat(sourcePath), readWalSignature(sourcePath)]);
    return { sourcePath, mtimeMs, size, wal };
  } catch {
    // report-ok: a missing file is an expected outcome, and any other failed stat only costs a parse
    return null;
  }
}

function sameSignature(left: FileSignature, right: FileSignature): boolean {
  return left.sourcePath === right.sourcePath
    && left.mtimeMs === right.mtimeMs
    && left.size === right.size
    && left.wal?.mtimeMs === right.wal?.mtimeMs
    && left.wal?.size === right.wal?.size;
}

interface CacheRecord {
  signature: FileSignature;
  /** The conversation's size in its adapter's position unit (the file's size by default). */
  totalPosition: number;
  truncatedEntries: TranscriptEntry[];
}

const cache = new Map<string, CacheRecord>();

/**
 * Source bytes a record's entries can have been parsed from. A parse reads at
 * most two windows of a file however large it is (`MAX_PARSE_SOURCE_BYTES`, and
 * Claude's incremental append re-windows past two), so charging the whole file
 * let one 548 MB transcript take the entire budget and evict every other
 * session behind a single Conversation window.
 */
export function retainedSourceBytes(fileSize: number): number {
  return Math.min(fileSize, 2 * parseWindowBytes());
}

/** Move `key` to the most-recently-used end and evict past both bounds. The
 *  eviction itself lives in `shared/bounded-lru.ts`: this loop used to be
 *  hand-copied into the sibling caches, and one copy silently dropped the byte
 *  budget, which is what caused a main-process OOM. */
function touch(key: string, record: CacheRecord): void {
  touchBounded(cache, key, record, {
    limit: CACHE_LIMIT,
    byteBudget: CACHE_BYTE_BUDGET,
    sizeOf: (held) => retainedSourceBytes(held.signature.size),
    minRetained: 1,
  });
}

export interface ParsedTranscriptResult {
  entries: TranscriptEntry[];
  sourcePath: string | null;
  /** The conversation's size in its adapter's position unit; the file's size when the adapter gives none. */
  totalPosition?: number;
}

/**
 * Stat-validated per-file result cache wrapping an adapter's `parseTranscript`
 * call. On a cache hit (the previously-parsed file's path/mtime/size are
 * unchanged), returns the SAME `truncatedEntries` array reference with zero
 * parsing - this is what lets the task-level stitch memo (see
 * `transcript-service.ts`) and the renderer's row reconciler skip their own
 * re-work when a live-poll tick finds nothing new.
 *
 * Deliberately does not require a separate "locate" call: the cache
 * remembers the sourcePath the last successful parse returned and re-stats
 * THAT path directly on the next call, so a session whose file is genuinely
 * unchanged never has to ask the adapter to parse at all. The first call for
 * a session (or a call after the remembered path stops matching) always
 * parses once to (re)learn the current path.
 */
export async function getCachedTranscript(
  sessionType: string,
  agentSessionId: string,
  parse: () => Promise<ParsedTranscriptResult>,
): Promise<ParsedTranscriptResult> {
  const key = `${sessionType}:${agentSessionId}`;
  const cached = cache.get(key);
  // Taken before the parse, so it can only be older than what the parse reads.
  const beforeParse = cached ? await readFileSignature(cached.signature.sourcePath) : null;

  if (cached && beforeParse && sameSignature(beforeParse, cached.signature)) {
    touch(key, cached);
    return { entries: cached.truncatedEntries, sourcePath: cached.signature.sourcePath, totalPosition: cached.totalPosition };
  }

  const parsed = await parse();
  const truncatedEntries = timeSyncWork('transcript:truncate', () => truncateEntries(parsed.entries));

  let totalPosition = parsed.totalPosition;
  const afterParse = parsed.sourcePath ? await readFileSignature(parsed.sourcePath) : null;
  if (afterParse) {
    totalPosition ??= afterParse.size;
    // A line written after the parser read the file and before this stat is in
    // `afterParse` but not in the entries. Kept as the signature, it would hide
    // that line until the next write, and a turn's last line has no next write.
    // The first read of a path has only the stat after it.
    const signature = beforeParse?.sourcePath === afterParse.sourcePath ? beforeParse : afterParse;
    touch(key, { signature, totalPosition, truncatedEntries });
  } else {
    // No file, or one that disappeared between the parse and this stat (or a
    // source that is no file, such as an export command): the next read could
    // not validate a record, so none is kept.
    cache.delete(key);
  }

  return { entries: truncatedEntries, sourcePath: parsed.sourcePath, totalPosition };
}

/**
 * The file signature this session's cached parse was validated against, or
 * null when nothing is cached for it yet.
 *
 * Exported so the task-level stitch memo can ask "is every file behind this
 * task still untouched?" using stats alone. Without it, answering that
 * question required parsing every session first, which is precisely the work
 * the memo exists to avoid - a task with five resumed sessions re-read
 * hundreds of megabytes of near-identical JSONL to serve one tail request.
 */
export function peekCachedFileSignature(sessionType: string, agentSessionId: string): FileSignature | null {
  return cache.get(`${sessionType}:${agentSessionId}`)?.signature ?? null;
}

/** True when the file behind a signature is still byte-identical by stat. */
export async function isCachedFileUnchanged(signature: FileSignature): Promise<boolean> {
  const current = await readFileSignature(signature.sourcePath);
  return current !== null && sameSignature(current, signature);
}

/** Test-only: clear the module-scope cache between test cases. */
export function resetForTests(): void {
  cache.clear();
}
