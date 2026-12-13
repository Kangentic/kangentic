/**
 * Publish (#1370 [85]): the owner asks the Design agent to put one version of a
 * local artifact on the web, and the link it answers with becomes that
 * artifact's `published` record.
 *
 * The request is fixed English text (`buildPublishMessage`). It keeps no note as
 * a prompt and makes no version. It is pasted on the task's delivery queue, so it
 * reaches the agent after anything sent before it, and the queue is let go once
 * the paste is in: a publish can take minutes, and nothing waits behind it.
 *
 * Main holds each Publish until it ends, one per Design agent session, so a view
 * that closes or reloads asks `publishing` and still shows it. It is registered
 * before the paste, so a link that arrives first is still its own. It ends on:
 *
 * - a link from the session (its publish tool's result, or its own message), bound
 *   to the artifact and never added to the task's links (`isArtifactPublishLink`);
 * - a turn end with no link, after a grace for a link read from its message. Only a
 *   turn that began after the paste counts: a turn the agent was already in ends
 *   before it reads the request;
 * - its session ending, or no answer in `PUBLISH_DEADLINE_MS`.
 *
 * The outcome is pushed (`ArtifactPublishEndedEvent`) and carries no text of the
 * agent's: a failure is a fixed reason the view words itself.
 */

import { RefusalError } from '../../../shared/error-reporting/refusal';
import { artifactPlatformOf } from '../../../shared/artifacts/artifact-platforms';
import type { ArtifactPublishEndedEvent, ArtifactPublishFailure, ArtifactPublishing } from '../../../shared/types';
import { buildPublishMessage } from './artifact-messages';
import type { LocalArtifactStore } from './local-artifact-store';
import type { PublishToolOutcome } from './artifact-publish-report';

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
  /** The publish tool of the Design agent Settings names, or null when it has none or none is set. */
  publishTool: string | null;
  /** The Design agent's session, started when there is none; null when no Design agent is set. */
  designAgentSession: () => Promise<string | null>;
}

/** A link to write: the Publish it ends and the page. */
export interface BoundPublish {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: number;
  store: LocalArtifactStore;
  url: string;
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
  reportNoLink: (sessionId: string, failure: 'no-link' | 'timed-out', publishTool: PublishToolOutcome) => void;
}

interface PendingPublish {
  sessionId: string;
  projectId: string;
  taskId: string;
  artifactId: string;
  artifactName: string;
  version: number;
  store: LocalArtifactStore;
  previousUrl: string | null;
  submittedAt: number;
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
  onSessionGone: (sessionId: string) => void;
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
      if (!request.publishTool) throw new RefusalError(NO_PUBLISHING_AGENT);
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
        previousUrl: artifact.published?.url ?? null,
        submittedAt: deps.now(),
        confirmed: false,
        turnEndedEarly: false,
        publishTool: 'not_seen',
        graceTimer: null,
        deadlineTimer: null,
      };
      pending.set(sessionId, record);
      try {
        await deps.submit(sessionId, buildPublishMessage(artifact, request.version, request.publishTool, deps.briefFor(sessionId)));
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
      if (!record) return;
      const links = urls.filter(isPublishedPageLink);
      if (links.length === 0) {
        if (urls.length > 0) record.publishTool = 'unrecognised_link';
        return;
      }
      const url = record.previousUrl !== null && links.includes(record.previousUrl) ? record.previousUrl : links[0];
      if (!settle(record)) return;
      const sessionLinks = bound.get(sessionId) ?? new Set<string>();
      sessionLinks.add(url);
      bound.set(sessionId, sessionLinks);
      deps.bind({ ...fields(record), store: record.store, url, accountId: deps.accountOf(sessionId) }).then(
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
      if (turnStartedAt !== null && turnStartedAt < record.submittedAt) return;
      if (!record.confirmed) {
        record.turnEndedEarly = true;
        return;
      }
      awaitLink(record);
    },

    onSessionGone(sessionId) {
      const record = pending.get(sessionId);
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
