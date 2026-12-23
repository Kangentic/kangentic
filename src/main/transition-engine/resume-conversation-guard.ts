import fs from 'node:fs';
import path from 'node:path';
import type { AgentAdapter } from '../agent/agent-adapter';
import { fileStateOf, isConfirmedMissing, namesAFileHere } from '../agent/shared/confirmed-missing';
import { hostPathForTarget, isSameCliPlace, placeOfRecord, type CliPlace, type SshCliPlace } from '../agent/shared/cli-target';
import { isSamePath } from '../shared/paths';
import type { ConversationGoneAnswer, ConversationGoneRefusal, ResumedSessionEnd, ResumeEvidenceSummary, ResumeTranscriptFacts, SessionRecord, SessionUsage } from '../../shared/types';
import { sessionOutputPaths } from './session-paths';

/**
 * What a `--resume` would find, decided before the spawn.
 *
 * - `never-started`: the conversation never had a turn, so the agent never
 *   wrote it. Start fresh with the spawn's own prompt; there is nothing to lose
 *   and nothing to carry.
 * - `expired`: the conversation had turns and its file is proven gone (Claude
 *   deletes transcripts older than `cleanupPeriodDays`), or its CLI already
 *   said it does not exist and every recorded transcript is still missing, or it
 *   is in the home of a place the spawn's CLI no longer runs in. Start fresh with a recap of
 *   what the task holds.
 * - `unknown`: anything else. Resume exactly as before.
 */
export type ResumeConversationVerdict = 'never-started' | 'expired' | 'unknown';

/** Why a requested resume became a fresh spawn: every verdict but `unknown`. */
export type StartOverReason = Exclude<ResumeConversationVerdict, 'unknown'>;

/** The fields of a session record the verdict reads. */
export type ResumeLineageRecord = Pick<
  SessionRecord,
  'id' | 'transcript_path' | 'total_input_tokens' | 'total_output_tokens' | 'total_cost_usd'
> & Partial<Pick<SessionRecord, 'cli_target' | 'launch_failed_at' | 'prompt' | 'agent_session_id' | 'agent_never_ran_at' | 'conversation_missing_at' | 'started_at' | 'status' | 'suspended_by' | 'exit_code'>>;

/**
 * A transcript path an agent reported, as Kangentic can open it: a Linux path
 * from a CLI that ran in a WSL distro is read through the distro's share. Left
 * as it was otherwise, where a Linux path never confirms anything missing.
 */
function reportedPathOnHost(candidate: string | null | undefined, place: CliPlace | null): string | null | undefined {
  return candidate ? hostPathForTarget(candidate, place) : candidate;
}

/** A record known only by its id: the verdict reads its session folder and nothing else. */
export function folderOnlyRecord(id: string): ResumeLineageRecord {
  return { id, transcript_path: null, total_input_tokens: null, total_output_tokens: null, total_cost_usd: null };
}

/**
 * The records the check reads for one resume, shared by both spawn
 * chokepoints (transition-engine.ts, prepare-spawn.ts) so the board and
 * startup paths never disagree about a conversation's lineage.
 *
 * The lineage is the retiring record, then every other record of the task
 * that ran the same conversation, newest first. A record whose CLI died on a
 * failed resume wrote no status file, so the evidence can only be on an older
 * one. Keyed on the RECONCILED id: after a /clear fork, the older records with
 * the stored id belong to another conversation. The retiring record is read
 * by its folder alone when the task's list does not hold it: its status file
 * is still evidence.
 *
 * `lastActiveAt` is when the retiring record's conversation last ran, for an
 * `expired` notice; null when the list does not hold that record.
 */
export function resolveResumeLineage(params: {
  taskRecords: ReadonlyArray<SessionRecord>;
  retiringRecordId: string | null;
  resumedAgentSessionId: string;
}): { lineage: Array<ResumeLineageRecord | null>; lastActiveAt: string | null } {
  const { taskRecords, retiringRecordId, resumedAgentSessionId } = params;
  const retiringRecord = taskRecords.find((record) => record.id === retiringRecordId) ?? null;
  return {
    lineage: [
      retiringRecord ?? (retiringRecordId ? folderOnlyRecord(retiringRecordId) : null),
      ...taskRecords.filter((record) => record.id !== retiringRecordId && record.agent_session_id === resumedAgentSessionId),
    ],
    lastActiveAt: retiringRecord
      ? (retiringRecord.suspended_at ?? retiringRecord.exited_at ?? retiringRecord.started_at)
      : null,
  };
}

/**
 * Decide what a `--resume` of `agentSessionId` would find, so the spawn can
 * start fresh instead of handing the user a CLI that prints "No conversation
 * found" and exits.
 *
 * Two cases reach that dead end:
 *
 *  1. A conversation that ended before its first turn. Kangentic pre-specifies
 *     `--session-id` for Claude and persists that id at spawn time, but the
 *     CLI writes its transcript on the first turn. Drag a task out of Done
 *     (the recovery move spawns it command-free) and back before typing, and
 *     the record is resumable with nothing behind it.
 *  2. A conversation the agent deleted. Claude Code removes transcripts older
 *     than `cleanupPeriodDays` (30 by default), so any task idle that long hits
 *     it on its next resume.
 *
 * ## Why this is not the guard that was reverted in #255
 *
 * The `canResumeSession` guard (see docs/integrations/agents/session-history.md) gated
 * EVERY resume on a path Kangentic COMPUTED by slugifying the cwd, and a false
 * miss discarded a real conversation. This one differs on every count:
 *
 *  - The path is one the AGENT reported (its status line, its SessionStart
 *    hook, or the copy of it kept on the session record), never one derived
 *    here.
 *  - `expired` needs the adapter's proof that the file is gone from every
 *    place it could be (`proveConversationGone`), which only an adapter that
 *    knows its layout can give. `never-started` needs no turns and one of:
 *    the agent's own report that nothing happened, naming a transcript that
 *    fails with ENOENT; a launch check's mark (`launch_failed_at`), since that
 *    check saw no agent, no start and no turn; a mark on the record that
 *    minted the id (`agent_never_ran_at`), since Kangentic saw its launch end
 *    with no sign of the agent; or, when no report is left, the row's path
 *    failing with ENOENT AND the adapter's proof.
 *  - The two marks start from Kangentic's own launch observations, never from a
 *    file it failed to find alone. A launch whose typed line ran is marked
 *    `agent_never_ran_at` only when its agent never showed AND the adapter
 *    found no transcript of it. `agent_never_ran_at` is read only on
 *    the record that minted the id: a fresh `--session-id` launch that never
 *    ran leaves no conversation under that id, and no `--resume` can make one.
 *    A resume that never ran proves nothing, so it is never marked.
 *  - That last case is the restart case (Sentry DESKTOP-2M). A quit deletes
 *    the session folder (`detachAndDelete`), so a restored never-turned
 *    session has no report left, and it used to resume into "No conversation
 *    found". It stays clear of #255 for the same two reasons. The row's path
 *    is one the agent reported: `persistTranscriptPath` copies it from the
 *    status line, and `persistHookTranscriptPath` from the SessionStart hook
 *    for a session that line never reached. The proof is the adapter's, not a
 *    file check. Claude's searches every home the conversation could be in
 *    (`adapters/claude/conversation-gone.ts` has the steps), so a moved project
 *    still resumes.
 *  - The one `expired` with no adapter proof needs the CLI's own words. A
 *    resume it answered with "No conversation found", whose recorded transcripts
 *    all failed with ENOENT, marks its record (`conversation_missing_at`), and
 *    the next start reads that mark only while they are still missing. Without it
 *    a proof that cannot hold runs the same `--resume` forever (Sentry
 *    DESKTOP-7D). A transcript on disk never takes this path.
 *  - Absence of evidence is never evidence. A missing session folder with no
 *    path on any row, a malformed report, an adapter with no status pipeline,
 *    or no reported path all give `unknown`. Mocked E2E resumes hit that
 *    structurally, which is what broke the ten session-resume specs the first
 *    time around: mock-claude writes no status file, and the path its opt-in
 *    hook run names is not an `<id>.jsonl`, which Claude's proof refuses.
 *
 * A wrong `expired` costs a new conversation in place of the resume and
 * deletes nothing: the caller retires and keeps the old record.
 *
 * Call it AFTER the resume-time id reconcile and the cwd migration: the id is
 * the one actually being resumed, and a migrated file is where the locator and
 * the folder scan find it.
 *
 * This answers the verdict alone. Both spawn chokepoints call
 * `assessResumeConversationWithEvidence`, which decides it the same way.
 */
export async function assessResumeConversation(params: ResumeConversationParams): Promise<ResumeConversationVerdict> {
  return (await assessResumeConversationWithEvidence(params)).verdict;
}

/**
 * What the check read, beside its verdict, in fixed values a launch report can
 * send (Sentry DESKTOP-2M: a resume that found no conversation after an
 * `unknown`, with nothing to say which of the check's two paths it took). Null
 * when there was no project to read the lineage in.
 */
export interface ResumeConversationAssessment {
  verdict: ResumeConversationVerdict;
  evidence: ResumeEvidenceSummary | null;
  /**
   * Set on a `never-started` decided from a row's path and the adapter's proof,
   * or from the minting record's `agent_never_ran_at`. No record shows a turn,
   * so the fresh start replays the lineage's prompt
   * (`owedPromptOf`). That is where `markResumeMiss` and its retry ended before
   * this check could decide without the dead launch, on the same rows-only turn
   * evidence (`lineageHadTurns`). A `launch_failed_at` record owes its prompt
   * too. Callers read that mark on the record, which also covers a
   * place-mismatch `never-started` that returns before this check reads it.
   *
   * Two callers read this field. Startup recovery (`prepareAgentSpawn`) replays
   * the prompt itself. The Resume button (`resumeTaskSession`) passes
   * `SpawnOverrides.owedPromptOpening`, which the engine calls with the owed
   * prompt when this is set. A move into a column reads neither: it re-resolves
   * its column's prompt on any `never-started`. A Resume of a `launch_failed_at`
   * record replays the owed prompt too, which `resumeTaskSession` reads off the
   * record before the engine is asked.
   */
  promptOwed?: true;
}

/** `assessResumeConversation`, and what it saw. Both spawn chokepoints call this one. */
export async function assessResumeConversationWithEvidence(params: ResumeConversationParams): Promise<ResumeConversationAssessment> {
  const { adapter, agentSessionId, records, cwd, projectPath, place: spawnPlace } = params;
  if (!projectPath) return { verdict: 'unknown', evidence: null };

  const { hadTurns, firstAgentReport, firstAgentReportSource, reportedPaths, reportedHostPaths, newestPlace } = readLineageEvidence({ adapter, agentSessionId, records, projectPath });
  const checkedTranscript = firstAgentReport?.transcriptPath || reportedPaths[0] || null;
  const previousEnd = previousEndOf(records.find(Boolean));
  const summaryWith = (transcript: ResumeEvidenceSummary['transcript']): ResumeEvidenceSummary => ({
    turns: hadTurns ? 'yes' : 'no',
    agentReport: firstAgentReportSource ?? 'none',
    transcript: checkedTranscript ? transcript : 'not_reported',
    cwd: params.resumeFromCwd ? (isSamePath(params.resumeFromCwd, cwd) ? 'same' : 'moved') : 'unknown',
    ...(previousEnd ? { previousEnd } : {}),
  });

  // A record read by its folder alone keeps no `cli_target`, so it decides
  // nothing about where the conversation is. This branch always starts fresh,
  // so its transcript is not read: a distro's path would go through its share,
  // which can start a distro that is stopped.
  const placeRecord = records.find((record) => record?.cli_target !== undefined);
  if (spawnPlace !== undefined && placeRecord && !isSameCliPlace(placeRecord.cli_target, spawnPlace)) {
    return { verdict: hadTurns ? 'expired' : 'never-started', evidence: summaryWith('unknown') };
  }

  // Kangentic's own launch marks, with no turn on any record. Neither reads a file, so they decide on a
  // host too: a remote spawn is a bare login shell and the agent line is typed only after it starts,
  // so a queued or failed remote start never ran the CLI (Sentry DESKTOP-2M on a host).
  const neverStartedMark = hadTurns ? null : neverStartedByMarkOf(records, agentSessionId);

  // A conversation on a remote host (#913) is proven gone only by the host. Its transcript path is a
  // path on the host, so a test of this computer's disk would find nothing and read as proof, and the
  // resume would be replaced by a fresh conversation. Absence of evidence is never evidence, so this
  // computer's copy decides nothing here: only a mark above, or the host's own look through the
  // spawn's helper (`askHostWhetherConversationGone`), moves the verdict off `unknown`. Whether the CLI
  // ran on the same host (the identity check above) does not depend on any file and still decides.
  if (spawnPlace?.kind === 'ssh' || newestPlace?.kind === 'ssh') {
    const evidence = summaryWith('unknown');
    if (neverStartedMark) return { verdict: 'never-started', evidence, ...neverStartedMark };
    if (spawnPlace?.kind === 'ssh' && await askHostWhetherConversationGone(adapter, { agentSessionId, reportedHostPaths, place: spawnPlace })) {
      return hadTurns ? { verdict: 'expired', evidence } : { verdict: 'never-started', evidence, promptOwed: true };
    }
    return { verdict: 'unknown', evidence };
  }

  // The transcript the CLI would look for: the agent's own report first, else
  // the newest path any record kept. Read once, and the no-turns branch below
  // decides on this same read.
  const transcript = checkedTranscript ? await transcriptStateOf(checkedTranscript) : 'not_reported';
  const evidence: ResumeEvidenceSummary = {
    ...summaryWith(transcript),
    // Nothing below reads these two. They are for the report of a resume that fails anyway.
    ...(checkedTranscript && transcript === 'on_disk'
      ? await transcriptFactsOf(adapter, { transcriptPath: checkedTranscript, cwd, place: newestPlace ?? null })
      : {}),
  };
  const withEvidence = (verdict: ResumeConversationVerdict): ResumeConversationAssessment => ({ verdict, evidence });
  const withRefusal = (goneCheck: ConversationGoneRefusal | undefined): ResumeConversationAssessment => (
    { verdict: 'unknown', evidence: goneCheck ? { ...evidence, goneCheck } : evidence }
  );

  const proofArgs = { agentSessionId, reportedPaths, cwd, place: newestPlace ?? null };

  if (!hadTurns) {
    if (neverStartedMark) return { ...withEvidence('never-started'), ...neverStartedMark };
    // The agent's own report says nothing ever happened, and the transcript it
    // named is not on disk. `missing` is ENOENT and nothing else (`fileStateOf`).
    if (firstAgentReport && firstAgentReport.transcriptPath && transcript === 'missing') {
      return withEvidence('never-started');
    }
    // No report left to read: a quit deleted the session folder, so only the
    // path a row kept from the agent's status line is left (Sentry DESKTOP-2M).
    // That path is missing, and the adapter proves the conversation gone from
    // every place it could be, so a resume would print "No conversation found".
    if (!firstAgentReport && transcript === 'missing') {
      const proof = await proveConversationGone(adapter, proofArgs);
      if (proof.gone) return { ...withEvidence('never-started'), promptOwed: true };
      return withRefusal(proof.refusedBy);
    }
    return withEvidence('unknown');
  }

  // The CLI already said this conversation does not exist, and nothing has brought its file back.
  if (missingConversationMarkOf(records, agentSessionId) && await everyPathMissing(reportedPaths)) return withEvidence('expired');

  // With no reported path, only an adapter whose conversations live in one store it finds itself is asked.
  if (reportedPaths.length === 0 && !adapter.provesConversationGoneWithoutReportedPath) return withEvidence('unknown');
  const proof = await proveConversationGone(adapter, proofArgs);
  return proof.gone ? withEvidence('expired') : withRefusal(proof.refusedBy);
}

/**
 * Whether the retiring record is a resume of this conversation that its CLI answered with "no such
 * conversation" (`conversation_missing_at`). A record of another id, as after a /clear fork, says
 * nothing about this one.
 */
function missingConversationMarkOf(records: ReadonlyArray<ResumeLineageRecord | null | undefined>, agentSessionId: string): boolean {
  const retiring = records.find(Boolean);
  return Boolean(retiring?.conversation_missing_at) && retiring?.agent_session_id === agentSessionId;
}

/**
 * True when there is a recorded path and every one is confirmed missing (ENOENT and nothing else). A
 * relative path would be looked up in Kangentic's own working folder, so one proves nothing.
 */
async function everyPathMissing(reportedPaths: ReadonlyArray<string>): Promise<boolean> {
  if (reportedPaths.length === 0) return false;
  if (!reportedPaths.every((reportedPath) => path.isAbsolute(reportedPath) && namesAFileHere(reportedPath))) return false;
  return (await Promise.all(reportedPaths.map(isConfirmedMissing))).every(Boolean);
}

/**
 * A `never-started` Kangentic's own launch marks decide, for a lineage with no turns: the retiring
 * record's launch check mark (`launch_failed_at`), or the minting record's `agent_never_ran_at`, which
 * owes its prompt. Null when neither is set.
 */
function neverStartedByMarkOf(
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>,
  agentSessionId: string,
): { promptOwed?: true } | null {
  if (records.find(Boolean)?.launch_failed_at) return {};
  // The launch that minted this id ended with its CLI never run, by
  // Kangentic's own observation (Sentry DESKTOP-2M). No CLI ever ran
  // `--session-id` with it, so no conversation exists under it, and no later
  // `--resume` of it could have made one.
  if (mintingRecordOf(records, agentSessionId)?.agent_never_ran_at) return { promptOwed: true };
  return null;
}

/**
 * The host's own proof that a conversation is gone, through the spawn's helper. False when the adapter
 * has none, the place carries no helper (a place read back from a record), it fails, or no path was
 * reported to take the projects folder from: as on this computer, a conversation is never judged by a
 * default location.
 */
async function askHostWhetherConversationGone(
  adapter: AgentAdapter,
  args: { agentSessionId: string; reportedHostPaths: ReadonlyArray<string>; place: SshCliPlace },
): Promise<boolean> {
  if (!adapter.proveConversationGoneOnHost || !args.place.files) return false;
  if (args.reportedHostPaths.length === 0) return false;
  try {
    return await adapter.proveConversationGoneOnHost(args);
  } catch (error) {
    // report-ok: a failed host look is no proof, so the resume goes ahead as it always did (`unknown`).
    // The Claude proof catches its own host failures; this guards an adapter that throws.
    console.warn(`[SESSION_LIFECYCLE] Host conversation-gone probe failed for ${args.agentSessionId.slice(0, 8)}: ${error instanceof Error ? error.name : 'unknown'}`);
    return false;
  }
}

/**
 * The adapter's proof that a conversation is gone. Not gone when it has none, or when it fails, and
 * `refusedBy` says which step refused where the adapter tells.
 */
async function proveConversationGone(
  adapter: AgentAdapter,
  args: Parameters<NonNullable<AgentAdapter['proveConversationGone']>>[0],
): Promise<ConversationGoneAnswer | { gone: false; refusedBy?: undefined }> {
  if (!adapter.proveConversationGone) return { gone: false };
  try {
    const answer = await adapter.proveConversationGone(args);
    if (typeof answer !== 'boolean') return answer;
    return answer ? { gone: true } : { gone: false };
  } catch (error) {
    // report-ok: a failed proof is no proof, so the resume goes ahead. One that then fails sends
    // `resume_gone_check: error` with its launch report.
    console.warn(`[SESSION_LIFECYCLE] Conversation-gone probe failed for ${args.agentSessionId.slice(0, 8)}:`, error);
    return { gone: false, refusedBy: 'error' };
  }
}

/**
 * What the adapter says of a transcript on disk, for the launch report alone (Sentry DESKTOP-7D).
 * Nothing when it has no such method or it fails.
 */
async function transcriptFactsOf(
  adapter: AgentAdapter,
  params: Parameters<NonNullable<AgentAdapter['describeResumeTranscript']>>[0],
): Promise<Pick<ResumeEvidenceSummary, 'transcriptFolder' | 'transcriptMessages'>> {
  if (!adapter.describeResumeTranscript) return {};
  try {
    const facts: ResumeTranscriptFacts = await adapter.describeResumeTranscript(params);
    return { transcriptFolder: facts.folder, transcriptMessages: facts.messages };
  } catch {
    // report-ok: two facts missing from a report that may never be sent. The verdict never reads them.
    return {};
  }
}

/** Whether a reported transcript is on disk, by the one rule `isConfirmedMissing` holds. */
async function transcriptStateOf(transcriptPath: string): Promise<ResumeEvidenceSummary['transcript']> {
  const state = await fileStateOf(transcriptPath);
  return state === 'present' ? 'on_disk' : state;
}

interface ResumeConversationParams {
  adapter: AgentAdapter;
  /** The conversation being resumed, after the reconcile. */
  agentSessionId: string;
  /**
   * Every record that ran this conversation, NEWEST FIRST: the retiring record,
   * then the rest of its lineage (each id is its `.kangentic/sessions/` folder
   * name).
   *
   * A list rather than just the retiring record, because a failed resume is
   * self-perpetuating otherwise: the CLI dies before its status line runs, so
   * that record has no status file, and the next spawn retires IT and finds no
   * evidence either. The evidence stays on an older record of the lineage, so
   * an already-poisoned task heals on its next spawn.
   */
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>;
  /** The cwd the spawn runs in. */
  cwd: string;
  projectPath: string | null | undefined;
  /**
   * Where the spawn's CLI runs (its WSL distro, or null for this machine). A
   * conversation lives in the home of the place its CLI ran in, as the newest
   * record that kept a `cli_target` says, so a CLI moved into, out of, or
   * between distros since then cannot resume it. Omitted: not checked.
   */
  place?: CliPlace | null;
  /**
   * The cwd the conversation last ran in, for the evidence summary only: the
   * cwd migration has already run, so it decides nothing here. Omitted or null
   * when the caller does not know it.
   */
  resumeFromCwd?: string | null;
}

/** What every record of a lineage says about its conversation, read once. */
interface LineageEvidence {
  hadTurns: boolean;
  /** The first record whose folder holds the agent's own report decides `never-started`. */
  firstAgentReport: ConversationEvidence | null;
  /** Which of the agent's two reports `firstAgentReport` came from. */
  firstAgentReportSource: Exclude<ResumeEvidenceSummary['agentReport'], 'none'> | null;
  reportedPaths: string[];
  /**
   * The same paths as an SSH host's CLI wrote them, before any mapping, from records that ran on a
   * host: the host's own look takes its projects folder from one (`proveConversationGoneOnHost`).
   */
  reportedHostPaths: string[];
  /** Where the newest record's CLI ran, for the agent's own locator. */
  newestPlace: CliPlace | null | undefined;
}

function readLineageEvidence(params: {
  adapter: AgentAdapter;
  agentSessionId: string;
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>;
  projectPath: string;
}): LineageEvidence {
  const { adapter, agentSessionId, records, projectPath } = params;
  // Adapters with no status-file pipeline never report a transcript path.
  // Optional-chained because a partially-shaped adapter stub may lack `runtime`.
  const parseStatus = adapter.runtime?.statusFile?.parseStatus;

  let hadTurns = false;
  let firstAgentReport: ConversationEvidence | null = null;
  let firstAgentReportSource: LineageEvidence['firstAgentReportSource'] = null;
  const reportedPaths: string[] = [];
  const addReportedPath = (candidate: string | null | undefined): void => {
    if (candidate && !reportedPaths.includes(candidate)) reportedPaths.push(candidate);
  };
  const reportedHostPaths: string[] = [];
  const addReportedHostPath = (candidate: string | null | undefined, place: CliPlace | null): void => {
    if (place?.kind === 'ssh' && candidate && !reportedHostPaths.includes(candidate)) reportedHostPaths.push(candidate);
  };
  let newestPlace: CliPlace | null | undefined;

  for (const record of records) {
    if (!record) continue;
    // Each record's CLI ran where its own row says (a WSL distro, or here).
    const place = placeOfRecord(record);
    if (newestPlace === undefined) newestPlace = place;
    // Token totals on the row prove turns. Zero totals prove nothing: the
    // path is written on the first status tick, before any metrics capture.
    if (rowHadTurns(record)) hadTurns = true;
    addReportedPath(reportedPathOnHost(record.transcript_path, place));
    addReportedHostPath(record.transcript_path, place);
    if (!parseStatus) continue;
    try {
      const sessionDir = path.join(projectPath, '.kangentic', 'sessions', record.id);
      // Two independent reports, both agent-written. The status line is
      // preferred (richest usage), but it only runs once the TUI is up: a CLI
      // killed in its first second leaves none. The SessionStart hook fires
      // far earlier and carries the same `transcript_path`.
      const statusReport = readStatusEvidence(sessionDir, parseStatus, agentSessionId);
      const reported = statusReport ?? readSessionStartEvidence(sessionDir);
      if (!reported) continue;
      const evidence = { ...reported, transcriptPath: reportedPathOnHost(reported.transcriptPath, place) ?? '' };
      if (evidence.hadTurns) hadTurns = true;
      addReportedPath(evidence.transcriptPath);
      addReportedHostPath(reported.transcriptPath, place);
      if (!firstAgentReport) {
        firstAgentReport = evidence;
        firstAgentReportSource = statusReport ? 'status' : 'session_start';
      }
    } catch (error) {
      console.warn(`[SESSION_LIFECYCLE] Resume conversation probe failed for record ${record.id.slice(0, 8)}:`, error);
    }
  }
  return { hadTurns, firstAgentReport, firstAgentReportSource, reportedPaths, reportedHostPaths, newestPlace };
}

/**
 * Whether any record of a lineage shows a turn, for a caller about to mark a
 * resume failed. A mark replays the lineage's prompt in a fresh start, which is
 * right only for a conversation that never ran: a moved project prints the same
 * "No conversation found", and its conversation must never be dropped.
 */
export function lineageHadTurns(params: {
  adapter: AgentAdapter;
  agentSessionId: string;
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>;
  projectPath: string;
}): boolean {
  return readLineageEvidence(params).hadTurns;
}

/**
 * Whether every transcript the agent reported for a lineage is confirmed missing, for a caller about
 * to mark a conversation its CLI said does not exist (`conversation_missing_at`). The check asks the
 * same of the same paths before it reads that mark. False for a lineage that reported none.
 */
export function lineageTranscriptsMissing(params: {
  adapter: AgentAdapter;
  agentSessionId: string;
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>;
  projectPath: string;
}): Promise<boolean> {
  return everyPathMissing(readLineageEvidence(params).reportedPaths);
}

/**
 * The prompt a lineage that never ran still owes: its oldest record's, the fresh
 * launch. `lineage` is newest first, as `resolveResumeLineage` builds it. A later
 * record is a resume, which carries none of its own, or only the messages it was
 * holding. Those stay out: a failed resume puts its held messages back on hold
 * (`settleLaunchRide`), and the next start claims them again. A queued resume
 * that never ran is the exception: its prompt is the column's message, and it is
 * replayed from that record alone (`owedQueuedPromptOf`), never through here.
 *
 * Every record here shares one agent session id. A fresh retry gets a new id, so it
 * heads a lineage of its own, and what it carried is not read past.
 */
export function owedPromptOf(lineage: ReadonlyArray<ResumeLineageRecord | null | undefined>): string | null {
  return lineage.filter((record) => record !== null && record !== undefined).at(-1)?.prompt ?? null;
}

/**
 * The record that minted `agentSessionId`, which is the oldest record of the
 * lineage that holds it. Only that record's `agent_never_ran_at` says anything
 * about the conversation, since a resume that never ran leaves an earlier
 * launch's conversation where it was.
 *
 * The oldest is read from `started_at`, because the lineage puts the retiring
 * record first wherever it sits in time (`resolveResumeLineage`). A record with
 * no start time falls back to the lineage order, where a later record is older.
 */
function mintingRecordOf(
  records: ReadonlyArray<ResumeLineageRecord | null | undefined>,
  agentSessionId: string,
): ResumeLineageRecord | null {
  let minting: ResumeLineageRecord | null = null;
  for (const record of records) {
    if (record?.agent_session_id !== agentSessionId) continue;
    const startedNoLater = !record.started_at || !minting?.started_at || record.started_at <= minting.started_at;
    if (minting === null || startedNoLater) minting = record;
  }
  return minting;
}

/** Who paused a record, as a word. A value the column should not hold reads as a pause that names nobody. */
const PAUSED_BY_WORDS: ReadonlyMap<string, ResumedSessionEnd> = new Map([
  ['user', 'paused_user'],
  ['system', 'paused_system'],
  ['auto', 'paused_auto'],
  ['low_memory', 'paused_low_memory'],
]);

/**
 * How the session being resumed ended, off its own record, which both spawn chokepoints read before
 * they retire it. For the report of a resume that fails: it decides nothing. A record known only by
 * its folder says nothing, and a status that is not one of ours is never passed on.
 */
function previousEndOf(record: ResumeLineageRecord | null | undefined): ResumedSessionEnd | undefined {
  switch (record?.status) {
    case 'suspended':
      return PAUSED_BY_WORDS.get(record.suspended_by ?? '') ?? 'paused';
    case 'exited':
      if (typeof record.exit_code !== 'number') return 'exited';
      return record.exit_code === 0 ? 'exited_ok' : 'exited_error';
    case 'orphaned':
    case 'running':
    case 'queued':
      return record.status;
    default:
      return undefined;
  }
}

function rowHadTurns(record: ResumeLineageRecord): boolean {
  return (record.total_input_tokens ?? 0) > 0
    || (record.total_output_tokens ?? 0) > 0
    || (record.total_cost_usd ?? 0) > 0;
}

/** What one record's on-disk reports say about its conversation. */
interface ConversationEvidence {
  /** The transcript path the AGENT reported, never one Kangentic derived. Empty when unknown. */
  transcriptPath: string;
  /** Whether anything beyond starting and stopping ever happened. */
  hadTurns: boolean;
}

/**
 * The status line's report. Null when absent, malformed, pathless, or about
 * another conversation.
 *
 * Every process started with the record's --settings writes this one file, so
 * its last write can be a sibling's: Claude Code's background daemon runs an
 * empty spare (no turns, no transcript on disk) beside the conversation it
 * moved. A report that names another id says nothing about the conversation
 * being resumed, and read as its evidence it would claim that nothing ever
 * happened. A report with no id is kept, as before.
 */
function readStatusEvidence(
  sessionDir: string,
  // The adapter's own signature, not a re-declared subset: a local structural
  // copy typechecks against today's SessionUsage and then silently stops
  // tracking it.
  parseStatus: (raw: string) => SessionUsage | null,
  agentSessionId: string,
): ConversationEvidence | null {
  const { statusOutputPath } = sessionOutputPaths(sessionDir);
  let raw: string;
  try {
    raw = fs.readFileSync(statusOutputPath, 'utf8');
  } catch {
    return null;
  }
  const usage = parseStatus(raw);
  const transcriptPath = usage?.transcriptPath;
  if (!usage || typeof transcriptPath !== 'string' || transcriptPath.length === 0) return null;
  if (usage.sessionId !== undefined && usage.sessionId !== agentSessionId) return null;
  return {
    transcriptPath,
    hadTurns: usage.contextWindow.usedTokens > 0
      || usage.contextWindow.totalInputTokens > 0
      || usage.contextWindow.totalOutputTokens > 0
      || usage.cost.totalCostUsd > 0,
  };
}

/**
 * The SessionStart hook's report, from Kangentic's own events file.
 *
 * The hook payload is stored as a JSON STRING under `hookContext`, and carries
 * the same `transcript_path` the status line would have. Turn detection is by
 * elimination: a conversation that ran has prompt / tool / idle events, so
 * anything beyond the two lifecycle markers counts as a turn. Erring that way
 * is the safe direction for `never-started`, and a turn alone never makes a
 * conversation `expired`: that still needs the adapter's proof.
 *
 * Mocked CLIs stay structurally clear of this: `mock-claude` writes an events
 * file only under an opt-in env flag, and even then writes activity events with
 * no `session_start` hook payload, so this returns null for them exactly as the
 * status-file reader does, or a turn with no path, which proves nothing.
 */
function readSessionStartEvidence(sessionDir: string): ConversationEvidence | null {
  const { eventsOutputPath } = sessionOutputPaths(sessionDir);
  let raw: string;
  try {
    raw = fs.readFileSync(eventsOutputPath, 'utf8');
  } catch {
    return null;
  }

  const LIFECYCLE_ONLY = new Set(['session_start', 'session_end']);
  let transcriptPath: string | null = null;
  let hadTurns = false;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: { type?: unknown; hookContext?: unknown };
    try {
      event = JSON.parse(trimmed) as { type?: unknown; hookContext?: unknown };
    } catch {
      // A torn final line is normal for an append-only file being written.
      continue;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (!LIFECYCLE_ONLY.has(type)) {
      hadTurns = true;
      // The path comes before any turn: the hook fires at session start.
      break;
    }
    if (type === 'session_start' && typeof event.hookContext === 'string' && !transcriptPath) {
      try {
        const context = JSON.parse(event.hookContext) as { transcript_path?: unknown };
        if (typeof context.transcript_path === 'string' && context.transcript_path.length > 0) {
          transcriptPath = context.transcript_path;
        }
      } catch {
        // Not the payload shape we know: no evidence, not a turn.
      }
    }
  }

  if (hadTurns) return { transcriptPath: transcriptPath ?? '', hadTurns: true };
  if (!transcriptPath) return null;
  return { transcriptPath, hadTurns: false };
}
