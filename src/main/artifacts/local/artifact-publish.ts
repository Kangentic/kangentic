/**
 * Publish (#1370 [85]): the owner asks the Design agent to put one version of a
 * local artifact on the web, and the link it answers with becomes that
 * artifact's `published` record.
 *
 * The request is fixed English text (`buildPublishMessage`). It keeps no note as
 * a prompt and makes no version. The files are written first, then it is pasted on
 * the task's delivery queue, so it reaches the agent after anything sent before it.
 * Only the paste holds the queue: a publish can take minutes, and nothing waits behind it.
 *
 * Main holds each Publish until it ends, one per Design agent session, so a view
 * that closes or reloads asks `publishing` and still shows it. It is registered
 * before the paste, so a link that arrives first is still its own. It ends on:
 *
 * - enough of the publish tool's results naming one link, bound to the artifact and
 *   never added to the task's links (`isArtifactPublishLink`). A publish can take
 *   several uploads, so the first link can be a page still missing files: the adapter
 *   says how many results a whole one takes (`PublishCalls`);
 * - a turn end short of that, after a grace for a late read. Only a turn that began
 *   after the paste counts: a turn the agent was already in ends before it reads the
 *   request. A page left half filled is kept for the next try to fill;
 * - its session ending, or no answer in `PUBLISH_DEADLINE_MS`.
 *
 * The outcome is pushed (`ArtifactPublishEndedEvent`) and carries no text of the
 * agent's: a failure is a fixed reason the view words itself.
 */

import { RefusalError } from '../../../shared/error-reporting/refusal';
import { artifactPlatformOf } from '../../../shared/artifacts/artifact-platforms';
import type { ArtifactPublishEndedEvent, ArtifactPublishFailure, ArtifactPublishing, LocalArtifact, LocalArtifactPublishedForm } from '../../../shared/types';
import { buildPublishMessage } from './artifact-messages';
import type { LocalArtifactStore } from './local-artifact-store';
import type { PublishBuild } from './publish-build';
import type { PublishToolOutcome, PublishWithoutLinkReport } from './artifact-publish-report';

/** No link and no turn end by then: the agent is stuck, or answered somewhere we cannot read. */
export const PUBLISH_DEADLINE_MS = 10 * 60_000;
/**
 * After the turn ends. The publish tool's hook lands in the events file ahead of the turn's own
 * end, so the link is normally there first; this covers a late read of the file.
 */
export const PUBLISH_LINK_GRACE_MS = 5_000;

export const NO_PUBLISHING_AGENT = 'Publishing needs a Design agent that can publish. Choose one in Settings > Artifacts.';
export const ALREADY_PUBLISHING = 'This artifact is already publishing.';
export const AGENT_BUSY_PUBLISHING = 'The Design agent is publishing another artifact. Try again once it is done.';

export interface PublishRequest {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: number;
  store: LocalArtifactStore;
  /** Write the files for the Design agent to upload, or null when the one Settings names cannot publish or none is set. */
  build: ((artifact: LocalArtifact, unfinished: UnfinishedPage | null) => Promise<PublishBuild>) | null;
  /** The Design agent's session, started when there is none; null when no Design agent is set. */
  designAgentSession: () => Promise<string | null>;
  /** Run the paste after everything sent to the agent before it. Writing the files stays outside, so no note waits for them. */
  inTurn: (paste: () => Promise<void>) => Promise<void>;
}

/** A page a Publish made and did not finish filling. */
export interface UnfinishedPage {
  url: string;
  form: LocalArtifactPublishedForm;
  /** What it was to hold: some of it may be there. */
  files: string[];
}

/** A link to write: the Publish it ends and the page. */
export interface BoundPublish {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: number;
  store: LocalArtifactStore;
  url: string;
  form: LocalArtifactPublishedForm;
  files: string[];
  accountId: string | null;
}

export interface ArtifactPublisherDeps {
  now: () => number;
  setTimer: (run: () => void, delayMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Paste the request into the session. Rejects with a `RefusalError` the view can show. */
  submit: (sessionId: string, payload: string) => Promise<void>;
  /** What the message says about the agent's job, and the note that it was said. */
  briefFor: (sessionId: string) => string;
  briefed: (sessionId: string) => void;
  /** The account the session runs on, by id. */
  accountOf: (sessionId: string) => string | null;
  /** The task's title, for the toast that names it, or null when the task is gone. */
  taskTitleOf: (projectId: string, taskId: string) => string | null;
  /** Whether a window the person can see shows the Publish button for this version, so the end needs no toast. */
  buttonShown: (projectId: string, taskId: string, artifactId: string, version: number) => boolean;
  /** Write the link to the artifact's record and announce it. */
  bind: (publish: BoundPublish) => Promise<void>;
  ended: (event: ArtifactPublishEndedEvent) => void;
  report: (error: unknown, stage: string) => void;
  /** A Publish that waited on the publish tool ended with no link: say what the tool did. */
  reportNoLink: (sessionId: string, failure: PublishWithoutLinkReport['failure'], publishTool: PublishToolOutcome) => void;
}

interface PendingPublish {
  sessionId: string;
  projectId: string;
  taskId: string;
  artifactId: string;
  artifactName: string;
  version: number;
  store: LocalArtifactStore;
  /** What was written for the agent to upload, and when it was asked to. Null until then. */
  build: PublishBuild | null;
  submittedAt: number | null;
  /** How many results named each link so far. */
  results: Map<string, number>;
  confirmed: boolean;
  /** A turn that began after the paste ended before the paste was confirmed. */
  turnEndedEarly: boolean;
  /** What the session's publish tool did since the paste, for the report a failure sends. */
  publishTool: PublishToolOutcome;
  graceTimer: unknown;
  deadlineTimer: unknown;
}

/** A page a publish tool made: a link to a platform Kangentic recognises, never a tracker's. */
export function isPublishedPageLink(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const platform = artifactPlatformOf(url);
  return platform !== null && platform.detection !== 'manual';
}

export interface ArtifactPublisher {
  publish: (request: PublishRequest) => Promise<void>;
  publishing: (projectId: string, taskId: string) => ArtifactPublishing[];
  /** True for a link the session made for a Publish: it is the artifact's, not a new task link. */
  isPublishLink: (sessionId: string, url: string) => boolean;
  onLinks: (sessionId: string, urls: readonly string[]) => void;
  /** The session's publish tool ran a publish and answered with no link. */
  onPublishWithoutLink: (sessionId: string) => void;
  onTurnEnded: (sessionId: string, turnStartedAt: number | null) => void;
  /** `agentDied`: the agent ended with nobody asking it to, which is a failure to report and not a stop. */
  onSessionGone: (sessionId: string, agentDied?: boolean) => void;
}

export function createArtifactPublisher(deps: ArtifactPublisherDeps): ArtifactPublisher {
  const pending = new Map<string, PendingPublish>();
  /** Links each session bound, kept while it lives, so its message quoting one adds no task link. */
  const bound = new Map<string, Set<string>>();
  /**
   * Sessions whose Publish timed out while the agent still worked on it, until that turn ends. Its
   * link can still come, and a new Publish then would take it for another artifact.
   */
  const finishingTimedOut = new Set<string>();
  /** The page each artifact's last Publish left unfinished, so the next one fills it and leaves no stray behind. */
  const unfinished = new Map<string, UnfinishedPage>();
  const artifactKey = (record: { projectId: string; taskId: string; artifactId: string }): string => `${record.projectId}:${record.taskId}:${record.artifactId}`;

  const settle = (record: PendingPublish): boolean => {
    if (pending.get(record.sessionId) !== record) return false;
    pending.delete(record.sessionId);
    if (record.graceTimer !== null) deps.clearTimer(record.graceTimer);
    if (record.deadlineTimer !== null) deps.clearTimer(record.deadlineTimer);
    return true;
  };

  const fields = (record: PendingPublish) => ({
    projectId: record.projectId,
    taskId: record.taskId,
    artifactId: record.artifactId,
    version: record.version,
    artifactName: record.artifactName,
    taskTitle: deps.taskTitleOf(record.projectId, record.taskId),
    buttonShown: deps.buttonShown(record.projectId, record.taskId, record.artifactId, record.version),
  });

  const fail = (record: PendingPublish, failure: ArtifactPublishFailure): void => {
    if (!settle(record)) return;
    if (failure === 'timed-out') finishingTimedOut.add(record.sessionId);
    const [url] = record.results.keys();
    if (url !== undefined && record.build && url !== record.build.previousUrl) unfinished.set(artifactKey(record), { url, form: record.build.form, files: record.build.files });
    if (failure === 'no-link' || failure === 'timed-out') deps.reportNoLink(record.sessionId, failure, record.publishTool);
    deps.ended({ ...fields(record), outcome: 'failed', failure });
  };

  const awaitLink = (record: PendingPublish): void => {
    if (record.graceTimer !== null) return;
    record.graceTimer = deps.setTimer(() => fail(record, 'no-link'), PUBLISH_LINK_GRACE_MS);
  };

  const inFlight = (projectId: string, taskId: string, artifactId: string): boolean =>
    [...pending.values()].some((record) => record.projectId === projectId && record.taskId === taskId && record.artifactId === artifactId);

  return {
    async publish(request) {
      if (!request.build) throw new RefusalError(NO_PUBLISHING_AGENT);
      if (inFlight(request.projectId, request.taskId, request.artifactId)) throw new RefusalError(ALREADY_PUBLISHING);
      const artifact = await request.store.get(request.taskId, request.artifactId);
      if (!artifact) throw new RefusalError('That artifact is gone.');
      if (!artifact.versions.some((entry) => entry.number === request.version)) throw new RefusalError('That version is gone.');
      const sessionId = await request.designAgentSession();
      if (!sessionId) throw new RefusalError(NO_PUBLISHING_AGENT);
      if (pending.has(sessionId) || finishingTimedOut.has(sessionId)) throw new RefusalError(AGENT_BUSY_PUBLISHING);
      // The waits above let another press of Publish in.
      if (inFlight(request.projectId, request.taskId, request.artifactId)) throw new RefusalError(ALREADY_PUBLISHING);

      const record: PendingPublish = {
        sessionId,
        projectId: request.projectId,
        taskId: request.taskId,
        artifactId: request.artifactId,
        artifactName: artifact.name,
        version: request.version,
        store: request.store,
        build: null,
        submittedAt: null,
        results: new Map(),
        confirmed: false,
        turnEndedEarly: false,
        publishTool: 'not_seen',
        graceTimer: null,
        deadlineTimer: null,
      };
      pending.set(sessionId, record);
      try {
        const build = await request.build(artifact, unfinished.get(artifactKey(record)) ?? null);
        record.build = build;
        await request.inTurn(async () => {
          // Its agent exited while the files were written or the request waited, which its end already said.
          if (pending.get(sessionId) !== record) return;
          // Only now: a note sent while the files were written has its own turn, whose end is not this one's.
          record.submittedAt = deps.now();
          await deps.submit(sessionId, buildPublishMessage(artifact, request.version, build.calls.lines, deps.briefFor(sessionId)));
        });
        if (record.submittedAt === null) return;
      } catch (caught) {
        settle(record);
        throw caught;
      }
      deps.briefed(sessionId);
      // Its link may have come before the paste was confirmed.
      if (pending.get(sessionId) !== record) return;
      record.confirmed = true;
      record.deadlineTimer = deps.setTimer(() => fail(record, 'timed-out'), PUBLISH_DEADLINE_MS);
      if (record.turnEndedEarly) awaitLink(record);
    },

    publishing(projectId, taskId) {
      return [...pending.values()]
        .filter((record) => record.projectId === projectId && record.taskId === taskId)
        .map((record) => ({ artifactId: record.artifactId, version: record.version }));
    },

    isPublishLink(sessionId, url) {
      // While a Publish runs only a published page is its link; a tracker link the agent names stays the task's.
      return (pending.has(sessionId) && isPublishedPageLink(url)) || (bound.get(sessionId)?.has(url) ?? false);
    },

    onLinks(sessionId, urls) {
      const record = pending.get(sessionId);
      // A link before the request went in is of something else the agent published.
      if (!record?.build || record.submittedAt === null) return;
      const { previousUrl, calls, form, files } = record.build;
      const links = urls.filter(isPublishedPageLink);
      if (links.length === 0) {
        if (urls.length > 0) record.publishTool = 'unrecognised_link';
        return;
      }
      const url = previousUrl !== null && links.includes(previousUrl) ? previousUrl : links[0];
      const results = (record.results.get(url) ?? 0) + 1;
      record.results.set(url, results);
      if (results < (url === previousUrl ? calls.resultsToUpdate : calls.resultsToCreate)) {
        record.publishTool = 'unfinished';
        return;
      }
      if (!settle(record)) return;
      unfinished.delete(artifactKey(record));
      const sessionLinks = bound.get(sessionId) ?? new Set<string>();
      sessionLinks.add(url);
      bound.set(sessionId, sessionLinks);
      deps.bind({ ...fields(record), store: record.store, url, form, files, accountId: deps.accountOf(sessionId) }).then(
        () => deps.ended({ ...fields(record), outcome: 'published', url }),
        (error: unknown) => { // report-ok: deps.report is artifactPublishReporter, a chokepoint reporter bound in artifact-publish-wiring.ts
          deps.report(error, 'bind');
          deps.ended({ ...fields(record), outcome: 'failed', failure: 'not-saved' });
        },
      );
    },

    onPublishWithoutLink(sessionId) {
      const record = pending.get(sessionId);
      if (record) record.publishTool = 'no_link';
    },

    onTurnEnded(sessionId, turnStartedAt) {
      finishingTimedOut.delete(sessionId);
      const record = pending.get(sessionId);
      if (!record) return;
      // The turn the agent was in when the request arrived: it has not read it yet.
      if (record.submittedAt === null || (turnStartedAt !== null && turnStartedAt < record.submittedAt)) return;
      if (!record.confirmed) {
        record.turnEndedEarly = true;
        return;
      }
      awaitLink(record);
    },

    onSessionGone(sessionId, agentDied = false) {
      const record = pending.get(sessionId);
      if (record && agentDied) deps.reportNoLink(sessionId, 'agent-exited', record.publishTool);
      if (record) fail(record, 'agent-exited');
      bound.delete(sessionId);
      finishingTimedOut.delete(sessionId);
    },
  };
}

/** The publisher main runs, once `registerArtifactPublishing` has wired it. */
let activePublisher: ArtifactPublisher | null = null;

export function setActiveArtifactPublisher(publisher: ArtifactPublisher | null): void {
  activePublisher = publisher;
}

export function activeArtifactPublisher(): ArtifactPublisher {
  if (!activePublisher) throw new Error('The artifact publisher is not registered');
  return activePublisher;
}

/** For the task-link writer: a link a Publish made is its artifact's, never a new task link. */
export function isArtifactPublishLink(sessionId: string, url: string): boolean {
  return activePublisher?.isPublishLink(sessionId, url) ?? false;
}
