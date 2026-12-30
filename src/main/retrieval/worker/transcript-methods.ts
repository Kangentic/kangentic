/**
 * The retrieval worker's transcript reads: the Conversation window, the
 * phone's read-stream, `kangentic_get_transcript`'s structured format, the
 * board cards' message trail, and the token and tool counts read when a run
 * ends. Every agent transcript parse and stitch runs here, never on main: a
 * 16 MB tail parse cost main 47 ms on a 448 MB transcript, the phone re-read
 * a task on every hook event, and a run's end streamed its whole transcript.
 *
 * The task read answers with JSON main hands on without parsing, and sends a
 * caller holding an earlier revision only the entries that changed.
 */
import type { TranscriptEventPayload } from '@kangentic/protocol';
import { agentRegistry } from '../../agent/agent-registry';
import {
  entriesAtRevision,
  entryJson,
  readSavedConversation,
  resolveTaskTranscript,
  sameEntry,
  type ResolvedTaskTranscript,
} from '../../agent/transcript-service';
import { resolveCommandTerminalTranscript, type PhoneTranscript } from '../../agent/command-terminal-transcript';
import { formatConversationTail } from '../../agent/shared/conversation-tail';
import { renderStructuredTranscript, type StructuredTranscriptRequest } from '../../agent/commands/structured-transcript';
import { readFinalReply, readLatestTurnMessages, readOwnerReplies, readTrail, readTurnUserMessages } from '../../agent/message-trail-read';
import type { AgentReply, OwnerReply, TurnUserMessages } from '../../agent/shared/agent-reply';
import type { TranscriptAnchor } from '../../agent/shared/transcript-anchor';
import type { MessageTrailReadFacts, MessageTrailSessionFacts, TrailRead } from '../../agent/message-trail-tracker';
import type { CommandResponse } from '../../agent/commands/types';
import { lastAssistantPreview } from '../../agent/shared/message-preview';
import { sliceTranscriptWindow, TranscriptSync, type TranscriptWindowSlice } from '../../mobile-bridge/handlers/transcript-sync';
import { adoptRemoteTargets, type RemoteTargets } from '../remote-targets';
import { locateHistoryTurn, readHistoryPage, readHistoryTimeline } from '../../agent/transcript-history';
import { historyReadQueue } from './history-read-queue';
import { placeFromStored } from '../../agent/shared/cli-target';
import type {
  StoredCliTarget,
  TranscriptLocateRequest,
  TranscriptLocateResponse,
  TranscriptPageRequest,
  TranscriptPageResponse,
  TranscriptTimelineRequest,
  TranscriptTimelineResponse,
  TranscriptToolCounts,
  TranscriptUsage,
} from '../../../shared/types';
import type { WorkerContext } from './methods';

/** Who wrote a transcript, for the token and tool counts read at a run's end. */
export interface RunTranscriptRef {
  agentName: string;
  transcriptPath: string | null;
  agentSessionId: string | null;
  cwd: string | null;
  /** Where the run's CLI ran when it was not this machine (a WSL distro): its transcript is there. */
  cliTarget?: StoredCliTarget | null;
}

export interface TranscriptMethods {
  /**
   * A task's whole conversation for the viewer, as the JSON of a
   * `TranscriptGetResponse`, a `TranscriptUnchangedResponse` (the caller's
   * revision is current) or a `TranscriptDeltaResponse` (only what changed
   * since the caller's revision). Main relays the string as is.
   *
   * `taskId` on this and the two phone reads is the task main's session
   * registry holds the id under, for an id with no session record (a paused
   * task's placeholder after a restart, GitHub #822). See `resolveTaskTranscript`.
   */
  'transcript.task': {
    params: { projectId: string; sessionId: string; taskId?: string; knownRevision?: number; remoteTargets: RemoteTargets };
    result: string;
  };
  /**
   * One page of a conversation's history for the Conversation viewer, as the
   * JSON of a `TranscriptPageResponse`. Read one at a time (`historyReadQueue`);
   * only the viewer calls it, so no other reader's read changes.
   */
  'transcript.page': {
    params: { projectId: string; request: Omit<TranscriptPageRequest, 'projectId'>; remoteTargets: RemoteTargets };
    result: string;
  };
  /** The page holding one turn, as the JSON of a `TranscriptLocateResponse`. */
  'transcript.locate': {
    params: { projectId: string; request: Omit<TranscriptLocateRequest, 'projectId'>; remoteTargets: RemoteTargets };
    result: string;
  };
  /** A coarse position-to-time map of one conversation, for the scrollbar's drag label. */
  'transcript.timeline': {
    params: { projectId: string; request: Omit<TranscriptTimelineRequest, 'projectId'>; remoteTargets: RemoteTargets };
    result: TranscriptTimelineResponse;
  };
  /**
   * The phone's page of a session's conversation: the newest entries before an
   * index. `commandTerminal`, on this and the sync below, is a live Command
   * Terminal's conversation as main's registry has it now, since no session
   * record names one (`resolveCommandTerminalTranscript`).
   */
  'transcript.window': {
    params: { projectId: string; sessionId: string; taskId?: string; commandTerminal?: MessageTrailSessionFacts; beforeIndex?: number; limit?: number; remoteTargets: RemoteTargets };
    result: TranscriptWindowSlice;
  };
  /**
   * One phone subscription's transcript sync: `seed` marks what the phone
   * will fetch by window as known, `diff` returns the deltas since. The
   * per-subscription state lives here (`syncId`); a sync this worker does not
   * know (it restarted) answers `diff` with a reset.
   */
  'transcript.mobileSync': {
    params: { syncId: string; projectId: string; sessionId: string; taskId?: string; commandTerminal?: MessageTrailSessionFacts; mode: 'seed' | 'diff'; remoteTargets: RemoteTargets };
    result: { payloads: TranscriptEventPayload[]; preview: string | null };
  };
  /** Forget a phone subscription's sync state. */
  'transcript.mobileRelease': {
    params: { syncId: string };
    result: void;
  };
  /**
   * `kangentic_get_transcript`'s structured format, rendered. With
   * `projectId`, a conversation whose file the agent deleted is read from the
   * project's archive, else its index.
   */
  'transcript.structured': {
    params: { request: StructuredTranscriptRequest; projectId?: string; remoteTargets: RemoteTargets };
    result: CommandResponse;
  };
  /** One message-trail read: the newest assistant previews since `cursor`. */
  'transcript.trailRead': {
    params: { facts: MessageTrailReadFacts; cursor: number | null; remoteTargets: RemoteTargets };
    result: TrailRead;
  };
  /**
   * A session's final reply for `{{agentReply}}`: the newest assistant message
   * of its last turn, whole, with its line breaks (`finalAgentReply`). With
   * `since`, never a reply from before the turn that began there.
   */
  'transcript.finalReply': {
    params: { facts: MessageTrailReadFacts; since?: TranscriptAnchor | null; remoteTargets: RemoteTargets };
    result: AgentReply | null;
  };
  /**
   * The user's messages in the turn that began at `since`, oldest first, for a
   * Text match on the user's message (`readTurnUserMessages`). Null when the
   * turn cannot be read exactly: the caller treats that as unreadable and
   * the row does not run. Kangentic's own typed text is still in it; main
   * drops it against its typed-message record. `interruptedAfter` places the
   * owner's last stop (Esc) among the messages.
   */
  'transcript.turnUserMessages': {
    params: { facts: MessageTrailReadFacts; since: TranscriptAnchor | null; remoteTargets: RemoteTargets };
    result: TurnUserMessages | null;
  };
  /**
   * What the person said after a tool result the agent got held `marker`
   * (`readOwnerReplies`): their messages, question box answers and stops, for
   * an approval read out of the conversation. Null when the marker is not in the
   * transcript's tail, or the tail cannot be read to its end. Kangentic's own
   * typed text is still in it; main drops it.
   */
  'transcript.ownerReplies': {
    params: { facts: MessageTrailReadFacts; marker: string; remoteTargets: RemoteTargets };
    result: OwnerReply[] | null;
  };
  /**
   * The user's messages in a conversation's newest turn, oldest first
   * (`readLatestTurnMessages`), for a Command Terminal, whose turns have no
   * recorded start. Null when it cannot be read. Kangentic's own typed text is
   * still in it; main drops it.
   */
  'transcript.latestTurnMessages': {
    params: { facts: MessageTrailReadFacts; remoteTargets: RemoteTargets };
    result: string[] | null;
  };
  /**
   * The newest turns of a conversation whose file the agent deleted, as plain
   * text, for the recap of the session started in its place
   * (`buildExpiredConversationRecap`). At most `maxChars`, newest kept. Null
   * when nothing holds the conversation.
   */
  'transcript.recapTail': {
    params: { projectId: string; agentSessionId: string; maxChars: number };
    result: string | null;
  };
  /** Lifetime tokens from a finished run's transcript (`transcriptUsage`). */
  'transcript.usage': {
    params: RunTranscriptRef;
    result: TranscriptUsage | null;
  };
  /** Tool-call counts from a finished run's transcript (`transcriptToolCounts`). */
  'transcript.toolCounts': {
    params: RunTranscriptRef & { sinceMs?: number | null; untilMs?: number | null };
    result: TranscriptToolCounts | null;
  };
  /**
   * Per-tool result-token estimates for one run's window
   * (`transcriptToolResultTokens`): open-ended for the live run, closed at the
   * next run's start for an earlier one.
   */
  'transcript.toolResultTokens': {
    params: RunTranscriptRef & { sinceMs: number | null; untilMs?: number | null };
    result: Record<string, number> | null;
  };
  /**
   * Whether the transcript holds the result of every tool call in the message that made
   * `toolUseId` (`transcriptToolResultsWritten`): a session moved to another account mid-turn
   * restarts only then. Null when the agent cannot tell, or the transcript does not hold the call.
   */
  'transcript.toolResultsWritten': {
    params: RunTranscriptRef & { toolUseId: string };
    result: boolean | null;
  };
}

type TranscriptHandlers = {
  [Method in keyof TranscriptMethods]: (
    params: TranscriptMethods[Method]['params'],
    context: WorkerContext,
  ) => TranscriptMethods[Method]['result'] | Promise<TranscriptMethods[Method]['result']>;
};

/** Phone subscriptions' sync state, by subscription. */
const mobileSyncs = new Map<string, TranscriptSync>();
/** Reads of a subscription still awaiting its transcript, by subscription. */
const mobileReadsInFlight = new Map<string, number>();
/** Subscriptions released while one of their reads was awaiting: that read
 *  must not create their state again, since a sync id is never reused and no
 *  later release would remove it. Bounded by the reads in flight. */
const releasedMidRead = new Set<string>();

/** A delta is sent only while it is smaller than this share of the whole. */
const DELTA_MAX_SHARE = 0.5;

/**
 * What the project kept of a conversation whose file is gone, or null. A
 * project whose database cannot be opened (closed for deletion) holds nothing,
 * so `kangentic_get_transcript` answers "not found" instead of failing.
 */
async function readSavedConversationOf(
  context: WorkerContext,
  projectId: string,
  agentSessionId: string,
): ReturnType<typeof readSavedConversation> {
  let db: ReturnType<WorkerContext['getDb']>;
  try {
    db = context.getDb(projectId);
  } catch {
    return null;
  }
  return readSavedConversation(db, agentSessionId);
}

/** The project's database, or null when it cannot be opened (closed for deletion). */
function projectDbOf(context: WorkerContext, projectId: string): ReturnType<WorkerContext['getDb']> | null {
  try {
    return context.getDb(projectId);
  } catch {
    return null;
  }
}

/** The response fields other than the entries, as JSON members. */
function metaJson(resolved: ResolvedTaskTranscript): string {
  const meta = {
    sessionId: resolved.record.id,
    taskId: resolved.record.task_id ?? null,
    taskTitle: resolved.taskTitle,
    agentName: resolved.agentName,
    startedAt: resolved.record.started_at,
    sessionStatus: resolved.record.status,
    source: resolved.source,
    sourcePath: resolved.sourcePath,
    degraded: resolved.degraded,
    ...(resolved.unavailableReason ? { unavailableReason: resolved.unavailableReason } : {}),
    sessions: resolved.sessions,
    revision: resolved.revision,
    archivedAgentName: resolved.archivedAgentName,
    conversations: resolved.conversations,
  };
  // Without its braces, to be joined with the entries.
  return JSON.stringify(meta).slice(1, -1);
}

/**
 * The viewer's response for `resolved`, as JSON, built from each entry's
 * JSON made once per entry object: an unchanged entry is never serialized
 * twice. Against a revision the caller still holds, only changed or added
 * entries go, by index.
 */
export function taskTranscriptJson(resolved: ResolvedTaskTranscript, knownRevision: number | undefined): string {
  if (knownRevision !== undefined && knownRevision === resolved.revision) {
    return JSON.stringify({ unchanged: true, revision: resolved.revision });
  }
  const entries = resolved.entries;
  const base = knownRevision !== undefined && resolved.record.task_id
    ? entriesAtRevision(resolved.record.task_id, knownRevision)
    : null;
  if (base) {
    const upserts: string[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      if (index < base.length && sameEntry(base[index], entries[index])) continue;
      upserts.push(`[${index},${entryJson(entries[index])}]`);
      if (upserts.length > entries.length * DELTA_MAX_SHARE) break;
    }
    if (upserts.length <= entries.length * DELTA_MAX_SHARE) {
      return `{${metaJson(resolved)},"delta":true,"baseRevision":${knownRevision},"length":${entries.length},"upserts":[${upserts.join(',')}]}`;
    }
  }
  return `{${metaJson(resolved)},"entries":[${entries.map(entryJson).join(',')}]}`;
}

function emptyTaskJson(sessionId: string): string {
  return JSON.stringify({
    sessionId,
    taskId: null,
    taskTitle: '(unknown task)',
    agentName: '',
    startedAt: '',
    sessionStatus: null,
    source: 'none',
    sourcePath: null,
    entries: [],
    degraded: false,
    unavailableReason: 'file_missing',
    sessions: [],
    revision: 0,
  });
}

/** The conversation behind one phone read: a Command Terminal's own, else the task's. */
async function resolveForPhone(
  { projectId, sessionId, taskId, commandTerminal }: { projectId: string; sessionId: string; taskId?: string; commandTerminal?: MessageTrailSessionFacts },
  context: WorkerContext,
): Promise<PhoneTranscript | null> {
  if (commandTerminal) return resolveCommandTerminalTranscript(sessionId, commandTerminal);
  return resolveTaskTranscript(context.getDb(projectId), sessionId, taskId);
}

export const transcriptHandlers: TranscriptHandlers = {
  'transcript.task': async ({ projectId, sessionId, taskId, knownRevision, remoteTargets }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const resolved = await resolveTaskTranscript(context.getDb(projectId), sessionId, taskId);
    return resolved ? taskTranscriptJson(resolved, knownRevision) : emptyTaskJson(sessionId);
  },

  'transcript.page': async ({ projectId, request, remoteTargets }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const db = projectDbOf(context, projectId);
    if (!db) return JSON.stringify({ status: 'unavailable', reason: 'not_found' } satisfies TranscriptPageResponse);
    const outcome = await historyReadQueue.run(request.requestKey, () => readHistoryPage(db, request));
    const response: TranscriptPageResponse = outcome.ran ? outcome.value : { status: outcome.reason };
    return JSON.stringify(response);
  },

  'transcript.locate': async ({ projectId, request, remoteTargets }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const db = projectDbOf(context, projectId);
    if (!db) return JSON.stringify({ status: 'not_found' } satisfies TranscriptLocateResponse);
    const outcome = await historyReadQueue.run(request.requestKey, () => locateHistoryTurn(db, request));
    const response: TranscriptLocateResponse = outcome.ran ? outcome.value : { status: outcome.reason };
    return JSON.stringify(response);
  },

  'transcript.timeline': async ({ projectId, request, remoteTargets }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const db = projectDbOf(context, projectId);
    if (!db) return { status: 'unavailable', reason: 'not_found' };
    const outcome = await historyReadQueue.run(request.requestKey, () => readHistoryTimeline(db, request.conversationId));
    return outcome.ran ? outcome.value : { status: outcome.reason };
  },

  'transcript.window': async ({ beforeIndex, limit, remoteTargets, ...read }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const resolved = await resolveForPhone(read, context);
    return resolved
      ? sliceTranscriptWindow(resolved, beforeIndex, limit)
      : { revision: 0, totalEntries: 0, startIndex: 0, entries: [] };
  },

  'transcript.mobileSync': async ({ syncId, mode, remoteTargets, ...read }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    mobileReadsInFlight.set(syncId, (mobileReadsInFlight.get(syncId) ?? 0) + 1);
    let resolved: PhoneTranscript | null;
    let releasedDuringRead: boolean;
    try {
      resolved = await resolveForPhone(read, context);
    } finally {
      const remaining = (mobileReadsInFlight.get(syncId) ?? 1) - 1;
      releasedDuringRead = releasedMidRead.has(syncId);
      if (remaining > 0) {
        mobileReadsInFlight.set(syncId, remaining);
      } else {
        mobileReadsInFlight.delete(syncId);
        releasedMidRead.delete(syncId);
      }
    }
    if (releasedDuringRead || !resolved) return { payloads: [], preview: null };
    let sync = mobileSyncs.get(syncId);
    const known = sync !== undefined;
    if (!sync) {
      sync = new TranscriptSync();
      mobileSyncs.set(syncId, sync);
    }
    const preview = lastAssistantPreview(resolved.entries);
    if (mode === 'seed') {
      sync.seed(resolved);
      return { payloads: [], preview };
    }
    if (!known) {
      // This worker never saw the subscription (it restarted): the phone
      // re-fetches its window.
      sync.seed(resolved);
      return { payloads: [{ mode: 'reset', revision: resolved.revision, totalEntries: resolved.entries.length }], preview };
    }
    return { payloads: sync.diff(resolved), preview };
  },

  'transcript.mobileRelease': ({ syncId }) => {
    mobileSyncs.delete(syncId);
    if (mobileReadsInFlight.has(syncId)) releasedMidRead.add(syncId);
  },

  'transcript.structured': ({ request, projectId, remoteTargets }, context) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    return renderStructuredTranscript(
      request,
      projectId ? (agentSessionId) => readSavedConversationOf(context, projectId, agentSessionId) : undefined,
    );
  },

  'transcript.trailRead': async ({ facts, cursor, remoteTargets }) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const adapter = agentRegistry.getBySessionType(facts.sessionType);
    if (!adapter) return { previews: [], cursor, usedFallback: false };
    return readTrail(adapter, facts, cursor);
  },

  'transcript.finalReply': async ({ facts, since, remoteTargets }) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const adapter = agentRegistry.getBySessionType(facts.sessionType);
    if (!adapter) return null;
    return readFinalReply(adapter, facts, since ?? null);
  },

  'transcript.turnUserMessages': async ({ facts, since, remoteTargets }) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const adapter = agentRegistry.getBySessionType(facts.sessionType);
    if (!adapter) return null;
    try {
      return await readTurnUserMessages(adapter, facts, since ?? null);
    } catch {
      return null;
    }
  },

  'transcript.ownerReplies': async ({ facts, marker, remoteTargets }) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const adapter = agentRegistry.getBySessionType(facts.sessionType);
    return adapter ? readOwnerReplies(adapter, facts, marker) : null;
  },

  'transcript.latestTurnMessages': async ({ facts, remoteTargets }) => {
    adoptRemoteTargets(agentRegistry, remoteTargets);
    const adapter = agentRegistry.getBySessionType(facts.sessionType);
    return adapter ? readLatestTurnMessages(adapter, facts) : null;
  },

  'transcript.recapTail': async ({ projectId, agentSessionId, maxChars }, context) => {
    const saved = await readSavedConversationOf(context, projectId, agentSessionId);
    return formatConversationTail(saved?.entries ?? [], maxChars);
  },

  'transcript.usage': async ({ agentName, transcriptPath, agentSessionId, cwd, cliTarget }) => {
    const adapter = agentRegistry.get(agentName);
    if (!adapter?.transcriptUsage) return null;
    return adapter.transcriptUsage({ transcriptPath, agentSessionId, cwd, place: placeFromStored(cliTarget ?? null) });
  },

  'transcript.toolCounts': async ({ agentName, transcriptPath, agentSessionId, cwd, cliTarget, sinceMs, untilMs }) => {
    const adapter = agentRegistry.get(agentName);
    if (!adapter?.transcriptToolCounts) return null;
    return adapter.transcriptToolCounts({ transcriptPath, agentSessionId, cwd, sinceMs, untilMs, place: placeFromStored(cliTarget ?? null) });
  },

  'transcript.toolResultTokens': async ({ agentName, transcriptPath, agentSessionId, cwd, cliTarget, sinceMs, untilMs }) => {
    const adapter = agentRegistry.get(agentName);
    if (!adapter?.transcriptToolResultTokens) return null;
    return adapter.transcriptToolResultTokens({ transcriptPath, agentSessionId, cwd, sinceMs, untilMs, place: placeFromStored(cliTarget ?? null) });
  },

  'transcript.toolResultsWritten': async ({ agentName, transcriptPath, agentSessionId, cwd, cliTarget, toolUseId }) => {
    const adapter = agentRegistry.get(agentName);
    if (!adapter?.transcriptToolResultsWritten) return null;
    return adapter.transcriptToolResultsWritten({ transcriptPath, agentSessionId, cwd, toolUseId, place: placeFromStored(cliTarget ?? null) });
  },
};
