import { promises as fs } from 'node:fs';
import type { AgentAdapter } from './agent-adapter';
import type { AssistantMessageTrailEntry, TranscriptEntry } from '../../shared/types';
import { artifactKey, findNamedArtifactLinks, type NamedArtifactLink } from '../../shared/artifacts/artifact-platforms';
import { timeSyncWork } from '../diagnostics/event-loop-lag';
import { placeFromStored, type CliPlace } from './shared/cli-target';
import { assistantMessagePreviews } from './shared/message-preview';
import { getCachedTranscript } from './transcript-cache';
import { finalAgentReply, latestTurnMessages, ownerRepliesAfter, turnUserMessages, type AgentReply, type OwnerReply, type TurnUserMessages } from './shared/agent-reply';
import { canReadTurnUserMessages } from './shared/transcript-reader-capability';
import type { TranscriptAnchor } from './shared/transcript-anchor';
import {
  MESSAGE_TRAIL_ENTRY_MAX_CHARS,
  MESSAGE_TRAIL_MAX_ENTRIES,
  MESSAGE_TRAIL_MAX_WINDOWS_PER_READ,
  MESSAGE_TRAIL_TAIL_BYTES,
  MESSAGE_TRAIL_WINDOW_BYTES,
  type MessageTrailReadFacts,
  type TrailRead,
} from './message-trail-tracker';

/**
 * One read of a session's message trail: the transcript parsing behind
 * `MessageTrailTracker`, which runs in the retrieval worker
 * (`transcript.trailRead`) so main parses no transcript. Returns the newest
 * assistant previews among the entries read (a few short lines, not the
 * entries), where the next read starts, and whether the adapter needed the
 * whole-tail fallback.
 *
 * Read: the adapter's stateless bounded window (`parseTranscriptWindow`) over
 * only the bytes appended since `cursor`. The first read starts
 * `MESSAGE_TRAIL_TAIL_BYTES` from the end, so a resumed session shows what its
 * previous run said at once. An adapter without the window capability falls
 * back to the stat-validated cached parse of its bounded tail.
 */

/** The three optional adapter capabilities a trail read goes through. */
export type MessageTrailAdapter = Pick<
  AgentAdapter,
  'parseTranscript' | 'parseTranscriptWindow' | 'locateSessionHistoryFile'
>;

async function statSize(filePath: string): Promise<number> {
  return (await fs.stat(filePath)).size;
}

export async function readTrail(
  adapter: MessageTrailAdapter,
  facts: MessageTrailReadFacts,
  cursor: number | null,
  fileSize: (filePath: string) => Promise<number> = statSize,
): Promise<TrailRead> {
  const place = placeFromStored(facts.cliTarget ?? null);
  const parseWindow = adapter.parseTranscriptWindow;
  const locateFile = adapter.locateSessionHistoryFile;
  if (parseWindow && locateFile) {
    const read = await readWindows(adapter, parseWindow, locateFile, facts, place, cursor, fileSize, {
      tailBytes: MESSAGE_TRAIL_TAIL_BYTES,
      maxWindows: MESSAGE_TRAIL_MAX_WINDOWS_PER_READ,
    });
    return { previews: previewsOf(read.entries), cursor: read.cursor, usedFallback: false, artifactLinks: artifactLinksOf(read.entries) };
  }
  const parseTranscript = adapter.parseTranscript;
  if (parseTranscript) {
    const cached = await getCachedTranscript(
      facts.sessionType,
      facts.agentSessionId,
      () => parseTranscript.call(adapter, facts.agentSessionId, facts.cwd, place, facts.transcriptPath ?? null),
    );
    return { previews: previewsOf(cached.entries), cursor, usedFallback: true, artifactLinks: artifactLinksOf(cached.entries) };
  }
  return { previews: [], cursor, usedFallback: false };
}

/**
 * The artifact links the agent wrote in the entries read (#1056): designs,
 * diagrams and generated apps, never documents, which agents cite in passing.
 * Only the agent's own prose is read. A link in a tool result or in what the
 * user typed is not something the agent produced for the task.
 */
function artifactLinksOf(entries: TranscriptEntry[]): NamedArtifactLink[] {
  if (entries.length === 0) return [];
  return timeSyncWork('transcript:artifact-links', () => {
    const prose: string[] = [];
    for (const entry of entries) {
      if (entry.kind !== 'assistant') continue;
      for (const block of entry.blocks) {
        // A cheap gate: most messages hold no link at all.
        if (block.type === 'text' && block.text.includes('://')) prose.push(block.text);
      }
    }
    // Each message is its own Markdown document, as it is shown: a fence or a link
    // definition in one does not reach the next. A link keeps its first spelling and
    // the first name any message gives it.
    const found = new Map<string, NamedArtifactLink>();
    for (const text of prose) {
      for (const link of findNamedArtifactLinks(text, { documents: false })) {
        const key = artifactKey(link.url);
        const earlier = found.get(key);
        if (earlier === undefined) found.set(key, link);
        else if (earlier.name === undefined && link.name !== undefined) found.set(key, { ...earlier, name: link.name, nameFrom: link.nameFrom });
      }
    }
    return [...found.values()];
  });
}

/** A reader over `resolveAdapter`, for a tracker running its reads in-process (tests). */
export function localTrailReader(
  resolveAdapter: (sessionType: string) => MessageTrailAdapter | undefined,
  fileSize?: (filePath: string) => Promise<number>,
): (facts: MessageTrailReadFacts, cursor: number | null) => Promise<TrailRead> {
  return async (facts, cursor) => {
    const adapter = resolveAdapter(facts.sessionType);
    if (!adapter) return { previews: [], cursor, usedFallback: false };
    return readTrail(adapter, facts, cursor, fileSize);
  };
}

/**
 * How much of a transcript's end a final-reply read parses. A review's verdict
 * runs about 11k characters, but the tool results before it can be large, and
 * the read has to reach back to the turn's own prompt to know where the turn
 * began. One megabyte reaches it in the cases measured; past it the reply is
 * still found, since it is the newest thing in the file. An anchored read
 * starts no further back than this either (`anchoredStart`).
 */
const FINAL_REPLY_TAIL_BYTES = 1024 * 1024;
const FINAL_REPLY_MAX_WINDOWS = 8;

/**
 * The most windows a read of a turn's user messages takes (32 MB at 256 KB a
 * window), from the turn's anchor. A turn larger than that is unreadable and
 * its row does not run: a Design turn that render-checks a canvas carries its
 * screenshots, so this is set well past the final reply's bound. Measured on
 * kangentic.com #173: a Design agent's first turn, which a fresh spawn reads
 * from byte 0, was 10.22 MB at its end, with 16 lines past one window. The 8 MB
 * this was before failed it closed.
 */
export const TURN_USER_MESSAGES_MAX_WINDOWS = 128;

/**
 * The session's final reply (`finalAgentReply`) from a bounded tail of its
 * transcript, for `{{agentReply}}`. Runs in the retrieval worker
 * (`transcript.finalReply`). Null for an agent with no transcript reader.
 *
 * `since` is where the turn being judged began (`TranscriptAnchor`). With a
 * window read and an anchor in the same agent session's history file, the
 * read starts there, or at the tail when the turn is longer than the tail, so
 * nothing the turn did not write can be its reply. Without one, or for an
 * adapter with no window read, the reply is the newest one in the tail.
 */
export async function readFinalReply(
  adapter: MessageTrailAdapter,
  facts: MessageTrailReadFacts,
  since: TranscriptAnchor | null = null,
  fileSize: (filePath: string) => Promise<number> = statSize,
): Promise<AgentReply | null> {
  const place = placeFromStored(facts.cliTarget ?? null);
  const parseWindow = adapter.parseTranscriptWindow;
  const locateFile = adapter.locateSessionHistoryFile;
  if (parseWindow && locateFile) {
    const start = since !== null && since.agentSessionId === facts.agentSessionId
      ? await anchoredStart(adapter, locateFile, facts, place, since.byteOffset, fileSize)
      : null;
    const read = await readWindows(adapter, parseWindow, locateFile, facts, place, start, fileSize, {
      tailBytes: FINAL_REPLY_TAIL_BYTES,
      maxWindows: FINAL_REPLY_MAX_WINDOWS,
    });
    return replyOf(read.entries);
  }
  const parseTranscript = adapter.parseTranscript;
  if (parseTranscript) {
    const cached = await getCachedTranscript(
      facts.sessionType,
      facts.agentSessionId,
      () => parseTranscript.call(adapter, facts.agentSessionId, facts.cwd, place, facts.transcriptPath ?? null),
    );
    return replyOf(cached.entries);
  }
  return null;
}

/**
 * The user's messages in the turn that began at `since`, oldest first, for a
 * Text match on the user's message (#1078). Runs in the retrieval worker
 * (`transcript.turnUserMessages`).
 *
 * Fails closed: null (unreadable) unless every condition below holds, because
 * reading too much could hand an earlier turn's "signed off" to this one, and
 * reading too little could miss the message that overrules it.
 *
 * - The adapter has a windowed reader (`canReadTurnUserMessages`).
 * - The turn has an anchor in this agent session's history file. A turn with
 *   none (Run again, or a fresh spawn of an agent that learns its conversation
 *   id only once it runs) is unreadable. A fresh spawn whose id was minted at
 *   spawn reads from byte 0 (`opensConversation`). The read leaves out the
 *   conversation's first prompt, which is Kangentic's opening, by its place.
 *   A shim launch can flatten that text so it no longer matches the
 *   typed-message record. That flag anywhere but byte 0 is unreadable.
 * - The anchor lies within the file, and the read reached the end of it
 *   without the file being replaced under it.
 * - The adapter's queued-input read succeeded. An adapter with none is
 *   unreadable (`canReadTurnUserMessages`): a message typed mid-turn could be
 *   the one that overrules the turn's first.
 *
 * Kangentic's own typed text is still in the result; the caller drops it.
 */
export async function readTurnUserMessages(
  adapter: MessageTrailAdapter & Pick<AgentAdapter, 'readQueuedUserMessages'>,
  facts: MessageTrailReadFacts,
  since: TranscriptAnchor | null,
  fileSize: (filePath: string) => Promise<number> = statSize,
): Promise<TurnUserMessages | null> {
  const parseWindow = adapter.parseTranscriptWindow;
  const locateFile = adapter.locateSessionHistoryFile;
  const readQueued = adapter.readQueuedUserMessages;
  if (!parseWindow || !locateFile || !readQueued || !canReadTurnUserMessages(adapter)) return null;
  if (since === null || since.agentSessionId !== facts.agentSessionId) return null;
  const skipsOpening = since.opensConversation === true;
  if (skipsOpening && since.byteOffset !== 0) return null;
  const place = placeFromStored(facts.cliTarget ?? null);
  // From the anchor itself, never a clamped tail: the turn's first user message
  // sits right after the anchor, and a turn past the tail (screenshots in a
  // Design turn) would otherwise lose it.
  const filePath = await locateFile.call(adapter, facts.agentSessionId, facts.cwd, place, facts.transcriptPath ?? null);
  if (!filePath) return null;
  const size = await fileSize(filePath);
  if (since.byteOffset > size) return null;
  const start = since.byteOffset;
  // `tailBytes` only shapes a re-anchored read, which is refused below.
  const read = await readWindows(adapter, parseWindow, locateFile, facts, place, start, fileSize, {
    tailBytes: FINAL_REPLY_TAIL_BYTES,
    maxWindows: TURN_USER_MESSAGES_MAX_WINDOWS,
  });
  if (!read.reachedEnd || read.reanchored) return null;
  const queued = await readQueued.call(adapter, facts.agentSessionId, facts.cwd, start, place, facts.transcriptPath ?? null);
  if (queued === null) return null;
  return timeSyncWork('transcript:turn-user-messages', () => turnUserMessages(read.entries, queued, { skipsOpening }));
}

/**
 * How far back from the end of the transcript a read for a marker looks, and the
 * windows that takes. The agent's question and the answer follow the marker
 * closely, so a marker further back is an old question, which is asked again.
 */
const OWNER_REPLIES_TAIL_BYTES = 4 * 1024 * 1024;
const OWNER_REPLIES_MAX_WINDOWS = 24;

/**
 * What the person said after the agent was handed `marker`
 * (`ownerRepliesAfter`), from a bounded tail of the transcript. Runs in the
 * retrieval worker (`transcript.ownerReplies`). Null when the marker is not in
 * the tail, or the tail cannot be read to its end: a message not seen could be
 * the one that takes a yes back.
 */
export async function readOwnerReplies(
  adapter: MessageTrailAdapter & Pick<AgentAdapter, 'readQueuedUserMessages'>,
  facts: MessageTrailReadFacts,
  marker: string,
  fileSize: (filePath: string) => Promise<number> = statSize,
): Promise<OwnerReply[] | null> {
  const tail = await readConversationTail(adapter, facts, fileSize);
  return tail && timeSyncWork('transcript:owner-replies', () => ownerRepliesAfter(tail.entries, tail.queued, marker));
}

/**
 * The user's messages in the conversation's newest turn (`latestTurnMessages`),
 * from the same tail. Runs in the retrieval worker (`transcript.latestTurnMessages`).
 * Null when the turn began before the tail, or the tail cannot be read to its end.
 */
export async function readLatestTurnMessages(
  adapter: MessageTrailAdapter & Pick<AgentAdapter, 'readQueuedUserMessages'>,
  facts: MessageTrailReadFacts,
  fileSize: (filePath: string) => Promise<number> = statSize,
): Promise<string[] | null> {
  const tail = await readConversationTail(adapter, facts, fileSize);
  return tail && timeSyncWork('transcript:latest-turn-messages', () => latestTurnMessages(tail.entries, tail.queued));
}

/** The end of a conversation, with the messages typed mid-turn. Null when it cannot be read to its end. */
async function readConversationTail(
  adapter: MessageTrailAdapter & Pick<AgentAdapter, 'readQueuedUserMessages'>,
  facts: MessageTrailReadFacts,
  fileSize: (filePath: string) => Promise<number>,
): Promise<{ entries: TranscriptEntry[]; queued: ReadonlyArray<{ text: string; ts: number }> } | null> {
  const parseWindow = adapter.parseTranscriptWindow;
  const locateFile = adapter.locateSessionHistoryFile;
  const readQueued = adapter.readQueuedUserMessages;
  if (!parseWindow || !locateFile || !readQueued) return null;
  const place = placeFromStored(facts.cliTarget ?? null);
  const filePath = await locateFile.call(adapter, facts.agentSessionId, facts.cwd, place, facts.transcriptPath ?? null);
  if (!filePath) return null;
  const start = Math.max(0, await fileSize(filePath) - OWNER_REPLIES_TAIL_BYTES);
  const read = await readWindows(adapter, parseWindow, locateFile, facts, place, start, fileSize, {
    tailBytes: OWNER_REPLIES_TAIL_BYTES,
    maxWindows: OWNER_REPLIES_MAX_WINDOWS,
  });
  if (!read.reachedEnd || read.reanchored) return null;
  const queued = await readQueued.call(adapter, facts.agentSessionId, facts.cwd, start, place, facts.transcriptPath ?? null);
  return queued === null ? null : { entries: read.entries, queued };
}

/**
 * Where an anchored final-reply read starts: the anchor, or the tail when the
 * turn began further back than the tail reaches (every entry in the tail is
 * then the turn's). Null when the file is gone, or when the anchor lies past
 * its end, which means the file was replaced since the turn began; that read
 * then falls back to the plain tail and logs one warning.
 */
async function anchoredStart(
  adapter: MessageTrailAdapter,
  locateFile: NonNullable<MessageTrailAdapter['locateSessionHistoryFile']>,
  facts: MessageTrailReadFacts,
  place: CliPlace | null,
  byteOffset: number,
  fileSize: (filePath: string) => Promise<number>,
): Promise<number | null> {
  const filePath = await locateFile.call(adapter, facts.agentSessionId, facts.cwd, place, facts.transcriptPath ?? null);
  if (!filePath) return null;
  const size = await fileSize(filePath);
  if (byteOffset > size) {
    console.warn(
      `[final-reply] The turn's anchor (byte ${byteOffset}) is past the end of ${facts.agentSessionId.slice(0, 8)}'s `
      + `transcript (${size} bytes), so the reply is read from the tail.`,
    );
    return null;
  }
  return Math.max(byteOffset, size - FINAL_REPLY_TAIL_BYTES);
}

function replyOf(entries: TranscriptEntry[]): AgentReply | null {
  return timeSyncWork('transcript:final-reply', () => finalAgentReply(entries));
}

function previewsOf(entries: TranscriptEntry[]): AssistantMessageTrailEntry[] {
  if (entries.length === 0) return [];
  return timeSyncWork('transcript:previews', () => (
    assistantMessagePreviews(entries, { count: MESSAGE_TRAIL_MAX_ENTRIES, maxChars: MESSAGE_TRAIL_ENTRY_MAX_CHARS })
  ));
}

async function readWindows(
  adapter: MessageTrailAdapter,
  parseWindow: NonNullable<MessageTrailAdapter['parseTranscriptWindow']>,
  locateFile: NonNullable<MessageTrailAdapter['locateSessionHistoryFile']>,
  facts: MessageTrailReadFacts,
  place: CliPlace | null,
  startCursor: number | null,
  fileSize: (filePath: string) => Promise<number>,
  bounds: { tailBytes: number; maxWindows: number },
): Promise<{ entries: TranscriptEntry[]; cursor: number | null; reachedEnd: boolean; reanchored: boolean }> {
  const { agentSessionId, cwd } = facts;
  const reportedPath = facts.transcriptPath ?? null;
  let cursor: number;
  if (startCursor === null) {
    const filePath = await locateFile.call(adapter, agentSessionId, cwd, place, reportedPath);
    if (!filePath) return { entries: [], cursor: null, reachedEnd: false, reanchored: false };
    const size = await fileSize(filePath);
    cursor = Math.max(0, size - bounds.tailBytes);
  } else {
    cursor = startCursor;
  }
  const collected: TranscriptEntry[] = [];
  let reachedEnd = false;
  let reanchored = false;
  for (let windowIndex = 0; windowIndex < bounds.maxWindows; windowIndex += 1) {
    const window = await parseWindow.call(adapter, agentSessionId, cwd, cursor, MESSAGE_TRAIL_WINDOW_BYTES, undefined, place, reportedPath);
    if (window.totalBytes < cursor) {
      // The file shrank under the cursor (a rotate, or a reused id): re-anchor at the new tail.
      cursor = Math.max(0, window.totalBytes - bounds.tailBytes);
      reanchored = true;
      continue;
    }
    collected.push(...window.entries);
    if (window.nextByteOffset >= window.totalBytes) {
      // `readJsonlWindow` hands back an offset ON the closing newline for a
      // mid-file window but PAST the end for the final one, and every
      // mid-file start drops through its first newline. Stepping back one
      // byte makes the next read's drop consume exactly the newline the
      // last record ended with, instead of the whole first appended record.
      cursor = Math.max(0, window.nextByteOffset - 1);
      reachedEnd = true;
      break;
    }
    if (window.nextByteOffset <= cursor) break;
    cursor = window.nextByteOffset;
  }
  return { entries: collected, cursor, reachedEnd, reanchored };
}
