/**
 * A Command Terminal's conversation for a paired phone. A terminal has no
 * `sessions` row, so `resolveTaskTranscript` has nothing to anchor on: main
 * names the live session's conversation on every read (`MessageTrailSessionFacts`),
 * and this reads that one file. Runs in the retrieval worker, like every parse.
 *
 * Apart from `resolveTaskTranscript` on purpose. Its fast path compares how many
 * files a task has, never which conversation they hold, so it would serve the
 * old one after a `/clear`. It also falls back to the archive and the index,
 * where an agent with no parser must stay empty. Only the phone's reads come
 * here: the MCP transcript tools and the Conversation window do not read a
 * Command Terminal.
 */
import { transcriptEntryKey, type TranscriptEntry } from '../../shared/types';
import { agentRegistry } from './agent-registry';
import type { MessageTrailSessionFacts } from './message-trail-tracker';
import { touchBounded } from './shared/bounded-lru';
import { placeFromStored } from './shared/cli-target';
import { getCachedTranscript, isCachedFileUnchanged, peekCachedFileSignature, retainedSourceBytes, type FileSignature } from './transcript-cache';
import { sameEntry, stampAgent, STITCH_MEMO_BYTE_BUDGET, STITCH_MEMO_LIMIT, type ResolvedTaskTranscript } from './transcript-service';

/** What the phone's window and delta sync read of a resolved transcript. */
export type PhoneTranscript = Pick<ResolvedTaskTranscript, 'revision' | 'entries' | 'source' | 'degraded'>;

interface TerminalMemo {
  agentSessionId: string;
  revision: number;
  entries: TranscriptEntry[];
  /** The file the entries were read from, or null with none to stat: the next read parses. */
  signature: FileSignature | null;
}

/**
 * By PTY session id, which is one spawn's. The terminal's made-up task id is not:
 * a restart restore and an account move reuse it for the next session. Held to the
 * task stitch memo's bounds, which are what drops an ended terminal's memo.
 */
const memoByTerminal = new Map<string, TerminalMemo>();
/** Each terminal's newest read, so the next one waits for it. */
const newestReadByTerminal = new Map<string, Promise<unknown>>();

let lastRevision = 0;

/**
 * Above every revision given before, by this worker and by one it replaced: a
 * phone drops an event whose revision is below the one it holds, so a count that
 * began again at 1 would never reach it.
 */
function nextRevision(): number {
  lastRevision = Math.max(lastRevision + 1, Date.now());
  return lastRevision;
}

function transcriptAt(revision: number, entries: TranscriptEntry[]): PhoneTranscript {
  return { revision, entries, source: 'live', degraded: false };
}

/**
 * The terminal's conversation, or null for an agent with no transcript parser.
 * No id yet, or an id whose file is not there yet, is an empty conversation and
 * not null: the phone's sync starts from it, so the first message goes out as
 * a delta.
 *
 * One read of a terminal at a time. Opening Chat asks for the seed and the
 * window together, and the second then costs a stat, not a second parse.
 */
export function resolveCommandTerminalTranscript(sessionId: string, facts: MessageTrailSessionFacts): Promise<PhoneTranscript | null> {
  const previousRead = newestReadByTerminal.get(sessionId) ?? Promise.resolve();
  const read = previousRead.then(() => readTerminal(sessionId, facts));
  const settled = read.then(
    () => undefined,
    // report-ok: `read` itself is returned, so its caller gets this error. The next read goes on past it.
    () => undefined,
  ).then(() => {
    if (newestReadByTerminal.get(sessionId) === settled) newestReadByTerminal.delete(sessionId);
  });
  newestReadByTerminal.set(sessionId, settled);
  return read;
}

async function readTerminal(sessionId: string, facts: MessageTrailSessionFacts): Promise<PhoneTranscript | null> {
  const adapter = agentRegistry.getBySessionType(facts.sessionType);
  if (!adapter?.parseTranscript) return null;
  const agentSessionId = facts.agentSessionId;
  if (!agentSessionId) return transcriptAt(0, []);

  const held = memoByTerminal.get(sessionId);
  // A `/clear` moves the terminal to another conversation: nothing held of the old one answers for it.
  const memo = held?.agentSessionId === agentSessionId ? held : undefined;
  if (memo?.signature && await isCachedFileUnchanged(memo.signature)) {
    remember(sessionId, memo);
    return transcriptAt(memo.revision, memo.entries);
  }

  let parsed: TranscriptEntry[] = [];
  try {
    const cached = await getCachedTranscript(facts.sessionType, agentSessionId, () => (
      adapter.parseTranscript!(agentSessionId, facts.cwd, placeFromStored(facts.cliTarget ?? null), facts.transcriptPath ?? null)
    ));
    parsed = cached.entries;
  } catch (error) {
    // report-ok: logged, as the task read logs its own parse failure. The phone keeps the conversation
    // held here, or gets an empty one when none is held, until the next read.
    console.warn(`command terminal transcript read failed for session ${agentSessionId}:`, error);
  }
  // A conversation never goes back to empty, so a read that found nothing
  // missed the file. A new conversation has another id.
  if (parsed.length === 0 && memo) return transcriptAt(memo.revision, memo.entries);

  const entries = uniqueEntries(parsed, adapter.displayName);
  const unchanged = memo !== undefined
    && memo.entries.length === entries.length
    && entries.every((entry, index) => sameEntry(memo.entries[index], entry));
  const next: TerminalMemo = {
    agentSessionId,
    revision: unchanged ? memo.revision : nextRevision(),
    entries: unchanged ? memo.entries : entries,
    signature: parsed.length > 0 ? peekCachedFileSignature(facts.sessionType, agentSessionId) : null,
  };
  remember(sessionId, next);
  return transcriptAt(next.revision, next.entries);
}

/** In file order, each turn once (a phone keys its rows on the uuid), stamped with the agent as a task's are. */
function uniqueEntries(parsed: TranscriptEntry[], agentName: string): TranscriptEntry[] {
  const seenKeys = new Set<string>();
  const entries: TranscriptEntry[] = [];
  for (const entry of parsed) {
    const key = transcriptEntryKey(entry);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    entries.push(stampAgent(entry, agentName));
  }
  return entries;
}

function remember(sessionId: string, memo: TerminalMemo): void {
  touchBounded(memoByTerminal, sessionId, memo, {
    limit: STITCH_MEMO_LIMIT,
    byteBudget: STITCH_MEMO_BYTE_BUDGET,
    sizeOf: (record) => (record.signature ? retainedSourceBytes(record.signature.size) : 0),
    minRetained: 1,
  });
}

/** Test-only: what a restarted worker starts with. */
export function resetForTests(): void {
  memoByTerminal.clear();
  newestReadByTerminal.clear();
  lastRevision = 0;
}
