/**
 * GitLab merge request connector, on gitlab.com and self-managed GitLab. It
 * talks REST through the GitLab board client (`boards/adapters/gitlab/client.ts`)
 * with the sign-in made in Backlog > Import Tasks, never `glab`: one connection
 * per server serves the issue import and the merge requests alike, and nothing
 * for connecting appears in the board view.
 *
 * A merge request is a pull request everywhere in Kangentic: the generic layer
 * says "pull request" and shows `#<iid>`, and only this file knows the word.
 *
 * Detects `https://<host>/<group>/<project>/-/merge_requests/<iid>`.
 *
 * Every call names the project by its URL-encoded full path, so it needs no
 * project id and a remote project's stand-in folder needs nothing extra.
 */

import PQueue from 'p-queue';
import type {
  PRConnector,
  DetectedPR,
  ResolvedPR,
  PRState,
  PRMergeReadiness,
  PRLookupCaller,
  PRResolveOptions,
  PRCheck,
  PRChecks,
  PRCreateInput,
  PRCreated,
  PRHead,
} from '../../shared/pr-connector';
import { UNNAMED_FORK_REPOSITORY } from '../../shared/pr-connector';
import { remoteUrlWithRepository } from '../../shared/remote-url-path';
import {
  PRCreateError,
  PRResolverTransientError,
  PRResolverUnavailableError,
  PRSignInRequiredError,
} from '../../shared/pr-errors';
import type { PRCreateBlock } from '../../../../shared/types';
import { stripLogTimestamp, tailRawLog } from '../../shared/ci-log-tail';
import { disambiguatePRCandidates } from '../../shared/pr-disambiguate';
import { RefusedSignIns } from '../../shared/refused-sign-ins';
import { dropCandidatesSharingBaseHistory } from '../../shared/pr-base-history';
import { readRemoteUrls } from '../../../git/git-remotes';
import { stripAnsiControlCodes } from '../../../../shared/terminal/ansi-strip';
import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { GitLabClient } from '../../../boards/adapters/gitlab/client';
import {
  cachedGitLabCredentials,
  connectedGitLabHosts,
  connectedGitLabSites,
  credentialForUrl,
  hostNameOf,
  isReadOnlyGitLabCredential,
  loadGitLabCredentials,
  saveGitLabCredential,
  type GitLabCredential,
} from '../../../boards/adapters/gitlab/credential-store';
import { withKnownScopes } from '../../../boards/adapters/gitlab/credential-scopes';
import { freshCredential } from '../../../boards/adapters/gitlab/fresh-credential';
import { GitLabHttpError } from '../../../boards/adapters/gitlab/gitlab-error';
import { networkCode } from '../../../boards/shared/network-error';
import { reportUnclassifiedDefect } from '../../../boards/shared/unclassified-defect';
import {
  firstGitLabRemote, buildGitLabCommitWebUrl, gitLabProjectWebUrl, gitLabRepositoryKey, parseGitLabMergeRequestUrl,
  parseGitLabRemote, type GitLabRemote,
} from './gitlab-remote';

const PROVIDER_NAME = 'GitLab';

/** The line every refusal of a sign-in's rights ends with. */
const RECONNECT = 'Reconnect GitLab in Backlog > Import Tasks.';

/**
 * Global cap on concurrent GitLab requests across all tasks. A REST call has no
 * cold start, unlike `az`, so this matches the GitHub connector's 3.
 */
const GITLAB_CONCURRENCY = 3;
const gitLabQueue = new PQueue({ concurrency: GITLAB_CONCURRENCY });

/** How long a project read that succeeded stands in for "this sign-in can see it". */
const PROJECT_SEEN_TTL_MS = 5 * 60 * 1000;
const projectSeenAt = new Map<string, number>();

/** The project read in flight for each project, so concurrent calls share one request. */
const projectReads = new Map<string, Promise<void>>();

/** Forget which projects were seen. For tests. */
export function clearGitLabProjectsSeen(): void {
  projectSeenAt.clear();
  projectReads.clear();
}

/** One merge request as GitLab's REST API answers it; only the fields read here. */
interface GitLabMergeRequestRaw {
  iid: number;
  state: string;
  draft?: boolean;
  work_in_progress?: boolean;
  source_branch: string;
  target_branch: string;
  source_project_id?: number;
  target_project_id?: number;
  web_url: string;
  updated_at?: string;
  sha?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  merged_commit_sha?: string | null;
  allow_collaboration?: boolean;
  detailed_merge_status?: string | null;
  has_conflicts?: boolean;
  head_pipeline?: { id: number; status?: string | null; web_url?: string } | null;
}

interface GitLabJobRaw {
  id: number;
  name: string;
  stage?: string | null;
  status: string;
  web_url?: string | null;
  allow_failure?: boolean;
}

/** A merge request as the shared disambiguation reads it. */
interface Candidate {
  raw: GitLabMergeRequestRaw;
  isCrossRepository: boolean;
  headRefName: string;
  baseRefName: string;
  updatedAt?: string;
}

function toCandidate(raw: GitLabMergeRequestRaw): Candidate {
  return {
    raw,
    isCrossRepository: raw.source_project_id !== undefined && raw.target_project_id !== undefined
      && raw.source_project_id !== raw.target_project_id,
    headRefName: raw.source_branch,
    baseRefName: raw.target_branch,
    updatedAt: raw.updated_at,
  };
}

/** The repository behind a checkout, signed in: where to send requests and as whom. */
interface GitLabSession {
  client: GitLabClient;
  /** The project's full path on its server, relative to the sign-in's base URL. */
  projectPath: string;
  /** `/projects/<encoded path>`, the prefix of every project call. */
  projectRoute: string;
  /** The server as the refusal lines name it (`gitlab.com`). */
  host: string;
}

/** The host and port of a remote's web origin, as people read it. */
function hostLabel(remote: GitLabRemote): string {
  return new URL(remote.origin).host;
}

/**
 * The saved sign-in for a remote's server: the one whose base URL the project's
 * web address starts with (an instance under a path prefix), else the one on the
 * same host (an ssh remote names no path prefix).
 */
function credentialForRemote(
  credentials: Record<string, GitLabCredential>,
  remote: GitLabRemote,
): GitLabCredential | undefined {
  return credentialForUrl(credentials, gitLabProjectWebUrl(remote))
    ?? Object.values(credentials).find((credential) => hostNameOf(credential.site) === remote.hostName);
}

function projectPathFor(credential: GitLabCredential, remote: GitLabRemote): string {
  const projectUrl = gitLabProjectWebUrl(remote);
  const base = credential.site;
  return projectUrl.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? projectUrl.slice(base.length + 1) : remote.path;
}

/** This checkout's GitLab remote (any remote, `origin` first), or null when it has none. */
async function remoteFor(repoCwd: string): Promise<GitLabRemote | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  return remoteUrls ? firstGitLabRemote(remoteUrls, connectedGitLabHosts()) : null;
}

/** The primary remote alone, for the calls that act where the branch was pushed. */
async function primaryRemoteFor(repoCwd: string): Promise<GitLabRemote | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  return remoteUrls ? firstGitLabRemote(remoteUrls.slice(0, 1), connectedGitLabHosts()) : null;
}

/**
 * The saved sign-ins GitLab last answered 401 for. `signInMissingFor` reads it,
 * so a revoked token shows the same Connect line on the PR pill as in the
 * Changes panel.
 */
const refusedSignIns = new RefusedSignIns();

async function sessionFor(remote: GitLabRemote, attempt: { credential?: GitLabCredential }): Promise<GitLabSession> {
  const host = hostLabel(remote);
  const credential = credentialForRemote(await cachedGitLabCredentials(), remote);
  if (!credential) throw new PRSignInRequiredError(host);
  attempt.credential = credential;
  const current = await freshCredential(credential, { fetchImpl: fetch, save: saveGitLabCredential });
  attempt.credential = current;
  const projectPath = projectPathFor(credential, remote);
  return {
    client: new GitLabClient(current),
    projectPath,
    projectRoute: `/projects/${encodeURIComponent(projectPath)}`,
    host,
  };
}

/**
 * Read the project once per `PROJECT_SEEN_TTL_MS`, so a 404 on a merge request,
 * pipeline or job below it is a clean miss. GitLab answers 404 for a private
 * project the sign-in cannot see too, which must never read as "no PR": a 404 on
 * the project itself throws as unavailable, through `viaGitLab`.
 */
async function ensureProjectVisible(session: GitLabSession): Promise<void> {
  const key = `${session.client.base}\u0000${session.projectPath}`;
  const seenAt = projectSeenAt.get(key);
  if (seenAt !== undefined && Date.now() - seenAt < PROJECT_SEEN_TTL_MS) return;
  const pending = projectReads.get(key);
  if (pending) return pending;
  const reading = readProject(session, key).finally(() => {
    projectReads.delete(key);
  });
  projectReads.set(key, reading);
  return reading;
}

async function readProject(session: GitLabSession, key: string): Promise<void> {
  try {
    await session.client.request<{ id: number }>(session.projectRoute);
  } catch (error) {
    if (error instanceof GitLabHttpError && error.status === 404) {
      throw new PRResolverUnavailableError(`No project ${session.projectPath} on ${session.host} that this GitLab sign-in can open. ${RECONNECT}`);
    }
    throw error;
  }
  projectSeenAt.set(key, Date.now());
}

/** True for a 404, which below a project that was read is a clean miss. */
function isNotFound(error: unknown): boolean {
  return error instanceof GitLabHttpError && error.status === 404;
}

/** A fork merge request's source project, as much of it as the head needs. */
interface GitLabSourceProjectRaw {
  path_with_namespace?: string;
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  } | null;
}

/** GitLab's Developer role, the lowest that can push to an unprotected branch. */
const DEVELOPER_ACCESS = 30;

interface SourceProject {
  path: string;
  /** The viewer is a Developer or above on the fork; null when GitLab did not say. */
  viewerCanPush: boolean | null;
}

/** Source projects read, by server and id, so a refresh sweep asks once per `PROJECT_SEEN_TTL_MS`. */
const sourceProjects = new Map<string, { readAt: number; project: SourceProject | null }>();

/** Forget the source projects read. For tests. */
export function clearGitLabSourceProjects(): void {
  sourceProjects.clear();
}

/** A fork's path and the viewer's push right on it, or null when the fork is gone or hidden. */
async function sourceProject(session: GitLabSession, projectId: number): Promise<SourceProject | null> {
  const key = `${session.client.base}\u0000${projectId}`;
  const cached = sourceProjects.get(key);
  if (cached && Date.now() - cached.readAt < PROJECT_SEEN_TTL_MS) return cached.project;
  let raw: GitLabSourceProjectRaw;
  try {
    raw = (await session.client.request<GitLabSourceProjectRaw>(`/projects/${projectId}`)).data;
  } catch (error) {
    // A deleted fork or one this sign-in cannot open (404, or 403 on an instance that says so):
    // the head has no home to name. The merge request itself was read, so this never fails its link.
    if (!isNotFound(error) && !(error instanceof GitLabHttpError && error.status === 403)) throw error;
    sourceProjects.set(key, { readAt: Date.now(), project: null });
    return null;
  }
  const path = typeof raw?.path_with_namespace === 'string' && raw.path_with_namespace ? raw.path_with_namespace : null;
  const permissions = raw?.permissions;
  const levels = [permissions?.project_access?.access_level, permissions?.group_access?.access_level]
    .filter((level): level is number => typeof level === 'number');
  const viewerCanPush = permissions ? levels.some((level) => level >= DEVELOPER_ACCESS) : null;
  const project = path ? { path, viewerCanPush } : null;
  sourceProjects.set(key, { readAt: Date.now(), project });
  return project;
}

/**
 * The merge request's head, or undefined when it carries no head sha. A fork
 * whose path GitLab would not give (deleted, or one this sign-in cannot open) is
 * `UNNAMED_FORK_REPOSITORY`, never null, which would read the fork as the
 * project's own branch and offer it for publishing. `allow_collaboration` on
 * lets every member who can merge push; with it off, the viewer still can as a
 * Developer on the fork.
 */
async function headFor(session: GitLabSession, raw: GitLabMergeRequestRaw): Promise<PRHead | undefined> {
  if (!raw.sha) return undefined;
  const branch = raw.source_branch || null;
  if (raw.source_project_id === undefined || raw.target_project_id === undefined
    || raw.source_project_id === raw.target_project_id) {
    return { sha: raw.sha, branch, repository: null, maintainerCanPush: null };
  }
  const project = await sourceProject(session, raw.source_project_id);
  if (!project) return { sha: raw.sha, branch, repository: UNNAMED_FORK_REPOSITORY, maintainerCanPush: null };
  return { sha: raw.sha, branch, repository: project.path, maintainerCanPush: forkPushRight(raw.allow_collaboration, project.viewerCanPush) };
}

/** True when either grant lets the viewer push, false only when GitLab said no to both, else null. */
function forkPushRight(allowCollaboration: boolean | undefined, viewerCanPush: boolean | null): boolean | null {
  if (allowCollaboration === true || viewerCanPush === true) return true;
  if (allowCollaboration === false && viewerCanPush === false) return false;
  return null;
}

/**
 * Run one GitLab read or create through the limiter, translating what GitLab and
 * the network say into the platform-agnostic errors, so the generic layer
 * (`pr-linking.ts`) never imports a GitLab error type.
 */
async function viaGitLab<T>(remote: GitLabRemote, stage: string, operation: (session: GitLabSession) => Promise<T>, caller?: PRLookupCaller): Promise<T> {
  return gitLabQueue.add(async () => {
    const host = hostLabel(remote);
    const attempt: { credential?: GitLabCredential } = {};
    try {
      const result = await operation(await sessionFor(remote, attempt));
      if (attempt.credential) refusedSignIns.noteAnswer(attempt.credential, null);
      return result;
    } catch (error) {
      if (attempt.credential && error instanceof GitLabHttpError) refusedSignIns.noteAnswer(attempt.credential, error.status);
      if (
        error instanceof PRResolverUnavailableError
        || error instanceof PRResolverTransientError
        || error instanceof PRCreateError
      ) throw error;
      // Node's fetch rejects an unreachable host with a TypeError carrying the
      // errno on its cause, so the network is read before the defect check.
      const code = networkCode(error);
      if (code) throw new PRResolverTransientError(`Couldn't reach ${host} (${code}).`);
      // A defect in this code is never GitLab's answer: report it, and keep the
      // link by reading it as "could not check".
      if (reportUnclassifiedDefect(error, 'gitlab', stage, undefined, { caller })) {
        throw new PRResolverTransientError('GitLab answered in a shape Kangentic could not read.');
      }
      if (error instanceof GitLabHttpError) {
        // A refused or lapsed sign-in, including a browser sign-in GitLab would not renew.
        if (error.status === 401) throw new PRSignInRequiredError(host);
        if (error.status === 403) {
          throw new PRResolverUnavailableError(`${error.providerMessage ?? 'GitLab refused this sign-in.'} ${RECONNECT}`);
        }
        if (error.status === 408 || error.status === 429 || error.status >= 500) {
          throw new PRResolverTransientError(error.message);
        }
        throw new PRResolverUnavailableError(error.message);
      }
      // A 2xx that is not JSON: a proxy's or captive portal's page, which passes.
      if (error instanceof RefusalError) throw new PRResolverTransientError(error.message);
      throw error;
    }
  }) as Promise<T>;
}

/** Map GitLab's state and draft flag to the normalized PRState. */
function mapState(raw: GitLabMergeRequestRaw): PRState {
  if (raw.state === 'merged') return 'merged';
  if (raw.state === 'closed' || raw.state === 'locked') return 'closed';
  return raw.draft || raw.work_in_progress ? 'draft' : 'open';
}

/** Pipeline statuses that mean it has not started running yet. */
const PIPELINE_QUEUED: ReadonlySet<string> = new Set([
  'created', 'waiting_for_resource', 'preparing', 'pending', 'scheduled', 'waiting_for_callback',
]);

/** The `detailed_merge_status` of a draft: `blocked`, and never `failing` or a CI state. */
const DRAFT_STATUS = 'draft_status';

/**
 * `detailed_merge_status` values that wait on a person or a setting rather than
 * on a runner: approvals, threads, a rebase, a blocking merge request, a
 * policy, a lock. They read `blocked`, and track a running pipeline while it
 * runs. A draft also reads `blocked` but is `DRAFT_STATUS`, not one of these.
 */
const WAITS_ON_PERSON_STATUSES: ReadonlySet<string> = new Set([
  'not_approved',
  'requested_changes',
  'discussions_not_resolved',
  'need_rebase',
  'blocked_status',
  'external_status_checks',
  'jira_association_missing',
  'merge_request_blocked',
  'merge_time',
  'security_policy_violations',
  'security_policy_pipeline_check',
  'locked_paths',
  'locked_lfs_files',
  'title_regex',
  'commits_status',
]);

/**
 * Fold GitLab's merge verdict into the normalized one. First match wins:
 *   - a conflict is `conflicting`;
 *   - a failed or canceled head pipeline is `failing`, unless the merge request
 *     is a draft or not open, where a red pipeline is not news;
 *   - a pipeline still in flight while GitLab waits on CI (`ci_still_running`,
 *     `ci_must_pass`) or on a person is `running` when it runs and `queued`
 *     before that, so the chip tracks CI while it runs, as Azure's fold does;
 *     `ci_must_pass` and `ci_still_running` with no pipeline yet are `queued`,
 *     and with a pipeline that is neither running nor queued (a passed or
 *     manual one GitLab has not caught up with) are `blocked`;
 *   - `mergeable` is `ready`;
 *   - a draft, or a status that waits on a person or a setting, is `blocked`;
 *   - `checking`, `unchecked`, `preparing`, `approvals_syncing`, `not_open`, no
 *     status, and anything newer than this list are `unknown`: GitLab was asked,
 *     and the answer is not one this code can vouch for.
 * Undefined when the payload carries no verdict at all (the commit tier's list).
 * `bypassCountsAsReady` is not read: GitLab has no per-viewer merge bypass to probe.
 */
export function foldGitLabMergeReadiness(raw: GitLabMergeRequestRaw): PRMergeReadiness | undefined {
  if (raw.detailed_merge_status === undefined && raw.head_pipeline === undefined) return undefined;
  const status = raw.detailed_merge_status ?? null;
  const pipeline = raw.head_pipeline?.status ?? null;
  if (raw.has_conflicts === true || status === 'conflict') return 'conflicting';
  if ((pipeline === 'failed' || pipeline === 'canceled') && status !== DRAFT_STATUS && status !== 'not_open') return 'failing';
  const pipelineRunning = pipeline === 'running';
  const pipelineQueued = pipeline !== null && PIPELINE_QUEUED.has(pipeline);
  const waitsOnCi = status === 'ci_still_running' || status === 'ci_must_pass';
  const waitsOnPerson = status !== null && WAITS_ON_PERSON_STATUSES.has(status);
  if (waitsOnCi || waitsOnPerson) {
    if (pipelineRunning) return 'running';
    if (pipelineQueued) return 'queued';
  }
  if (waitsOnCi) return pipeline === null ? 'queued' : 'blocked';
  if (status === 'mergeable') return 'ready';
  if (waitsOnPerson || status === DRAFT_STATUS) return 'blocked';
  return 'unknown';
}

function toResolvedPR(raw: GitLabMergeRequestRaw, head?: PRHead): ResolvedPR {
  const mergeReadiness = foldGitLabMergeReadiness(raw);
  return {
    url: raw.web_url,
    number: raw.iid,
    state: mapState(raw),
    baseRefName: raw.target_branch,
    ...(raw.updated_at ? { updatedAt: raw.updated_at } : {}),
    // Conditional spread so the commit tier's "cannot judge" stays an absent key.
    ...(mergeReadiness === undefined ? {} : { mergeReadiness }),
    ...(head === undefined ? {} : { head }),
  };
}

/** {@link toResolvedPR} with the head read in the same queue slot. */
async function resolvedWithHead(session: GitLabSession, raw: GitLabMergeRequestRaw): Promise<ResolvedPR> {
  return toResolvedPR(raw, await headFor(session, raw));
}

/** One merge request by iid, with `head_pipeline` (a list never carries it). Null on a 404. */
async function mergeRequest(session: GitLabSession, iid: number): Promise<GitLabMergeRequestRaw | null> {
  try {
    return (await session.client.request<GitLabMergeRequestRaw>(`${session.projectRoute}/merge_requests/${iid}`)).data;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** A job's status in the Checks list's four words. A failure GitLab allowed is skipped. */
export function gitLabCheckStatus(job: Pick<GitLabJobRaw, 'status' | 'allow_failure'>): PRCheck['status'] {
  switch (job.status) {
    case 'success': return 'passed';
    case 'failed': return job.allow_failure ? 'skipped' : 'failed';
    case 'canceled': return 'failed';
    case 'skipped':
    case 'manual': return 'skipped';
    default: return 'pending';
  }
}

const JOB_ID_PREFIX = 'job-';
const BRIDGE_ID_PREFIX = 'bridge-';

function toCheck(job: GitLabJobRaw, kind: 'job' | 'bridge', fallbackUrl: string): PRCheck {
  return {
    id: `${kind === 'job' ? JOB_ID_PREFIX : BRIDGE_ID_PREFIX}${job.id}`,
    name: job.name,
    group: job.stage ?? null,
    url: job.web_url ?? fallbackUrl,
    status: gitLabCheckStatus(job),
    // A bridge triggers a downstream pipeline and has no log of its own.
    hasLog: kind === 'job',
  };
}

/**
 * A runner that timestamps its log (gitlab.com's do) starts every line with
 * `<timestamp> <stream><O|E><space|+>`: two hex digits naming the stream, O for
 * stdout or E for stderr, and `+` when the line continues the one before it.
 * Measured on a gitlab.com job log, 2026-12-06.
 */
const RUNNER_LINE_PREFIX = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z [0-9a-f]{2}[OE][ +]/;

/**
 * One GitLab job log line as the runner meant it to read. The runner's own
 * prefix goes first. GitLab folds a log into sections with
 * `section_start:<time>:<name>` and `section_end:...` markers that end in a
 * carriage return, and a runner redraws a line by returning to its start, so
 * only the text after a line's last carriage return was ever shown. A runner
 * that does not timestamp its lines starts them with the text itself.
 */
export function stripGitLabLogLine(line: string): string {
  // A carriage return that ends the line (a `\r\r\n` ending, or a last line cut
  // after its `\r`) redraws nothing, so it is dropped before finding the redraw.
  const content = line.replace(RUNNER_LINE_PREFIX, '').replace(/\r+$/, '');
  const shown = content.slice(content.lastIndexOf('\r') + 1);
  return stripLogTimestamp(shown.replace(/section_(?:start|end):\d+:[^\s]*/g, ''));
}

/** `[https://host[/prefix]]/group/project/-/merge_requests/<iid>`, any depth of groups. */
const GITLAB_MR_URL_PATTERN = /https?:\/\/[^\s/]+(?:\/[^\s/]+)+?\/-\/merge_requests\/(\d+)/g;

/** Maximum bytes to scan from the end of scrollback for performance. */
const SCAN_WINDOW = 4096;

/**
 * Why Create pull request is off on this repository, or null when it is not:
 * no sign-in for the server, or a sign-in GitLab granted only reading. Reads the
 * saved sign-ins (cached) and never waits on the network: a sign-in whose
 * scopes are not known yet is asked in the background, and the next read of the
 * git state picks the answer up from the saved sign-in.
 */
async function createBlockedReasonFor(repoCwd: string): Promise<PRCreateBlock | null> {
  const remote = await primaryRemoteFor(repoCwd);
  if (!remote) return null;
  const credential = credentialForRemote(await cachedGitLabCredentials(), remote);
  if (!credential || wasRefused(credential)) return { kind: 'sign-in-missing', provider: PROVIDER_NAME };
  if (credential.scopes === undefined) {
    void withKnownScopes(credential, { fetchImpl: fetch, load: loadGitLabCredentials, save: saveGitLabCredential })
      .catch((error: unknown) => {
        // `withKnownScopes` turns GitLab's refusals, a page that is not
        // GitLab's and a network failure into unknown scopes, and rethrows
        // anything else, so what reaches here is a defect. It is reported, and
        // the scopes stay unknown, which Create's own refusal covers.
        reportUnclassifiedDefect(error, 'gitlab', 'mr_scopes');
      });
    return null;
  }
  return isReadOnlyGitLabCredential(credential) ? { kind: 'sign-in-read-only', provider: PROVIDER_NAME } : null;
}

/**
 * The provider's name when no saved sign-in covers the server a merge request
 * lives on (one whose base URL the link starts with, else one on its host), or
 * when GitLab last answered 401 for the one that does.
 */
async function signInMissingForUrl(prUrl: string): Promise<string | null> {
  const credentials = await cachedGitLabCredentials();
  const linkHost = hostNameOf(prUrl);
  const credential = credentialForUrl(credentials, prUrl)
    ?? Object.values(credentials).find((candidate) => linkHost !== null && hostNameOf(candidate.site) === linkHost);
  return credential && !wasRefused(credential) ? null : PROVIDER_NAME;
}

function wasRefused(credential: GitLabCredential): boolean {
  return refusedSignIns.wasRefused(credential);
}

/** Test-only: forget every refused sign-in. */
export function resetRefusedGitLabSignIns(): void {
  refusedSignIns.clear();
}

export const gitLabMRConnector: PRConnector = {
  name: PROVIDER_NAME,
  // GitLab's commit lookup (`by_related_commit_sha`) also returns a merge request
  // whose merge, squash or fast-forward product is the commit, and any open one
  // whose source branch inherited it. So ownership is earned client-side, as on
  // GitHub: the merge-product filter, the fast-forward filter and
  // `dropCandidatesSharingBaseHistory` in `resolveByCommit` below.
  verifiesCommitOwnership: true,

  matchesRemote(remoteUrls: readonly string[]): boolean {
    return firstGitLabRemote(remoteUrls, connectedGitLabHosts()) !== null;
  },

  commitWebUrl(remoteUrls: readonly string[], sha: string): string | null {
    const remote = firstGitLabRemote(remoteUrls, connectedGitLabHosts());
    return remote ? buildGitLabCommitWebUrl(remote, sha) : null;
  },

  matchesCommand(commandDetail: string): boolean {
    // `glab mr list` is left out for the reason `gh pr list` is: a survey is not
    // an act on one merge request. A raw API call that creates or reads one counts.
    return /^glab\s+mr\s+(create|view|merge|update)/.test(commandDetail)
      || /\/api\/v4\/projects\/\S+\/merge_requests/.test(commandDetail);
  },

  extract(scrollback: string): DetectedPR | null {
    if (!scrollback) return null;
    const tail = scrollback.length > SCAN_WINDOW ? scrollback.slice(-SCAN_WINDOW) : scrollback;
    // `stripAnsiControlCodes`, not `stripAnsiEscapes`, which joins lines and can
    // fuse a URL to its neighbour.
    const clean = stripAnsiControlCodes(tail);
    let lastMatch: DetectedPR | null = null;
    let match: RegExpExecArray | null;
    GITLAB_MR_URL_PATTERN.lastIndex = 0;
    while ((match = GITLAB_MR_URL_PATTERN.exec(clean)) !== null) {
      lastMatch = { url: match[0], number: parseInt(match[1], 10) };
    }
    return lastMatch;
  },

  async resolveForBranch(
    repoCwd: string,
    branchName: string,
    baseBranch?: string,
    options?: PRResolveOptions,
  ): Promise<ResolvedPR | null> {
    const remote = await remoteFor(repoCwd);
    if (!remote) return null;
    return viaGitLab(remote, 'mr_branch', async (session) => {
      await ensureProjectVisible(session);
      const { data } = await session.client.request<GitLabMergeRequestRaw[]>(`${session.projectRoute}/merge_requests`, {
        source_branch: branchName,
        state: 'all',
        per_page: 100,
      });
      if (!Array.isArray(data)) throw new RefusalError(`${session.host} did not answer like GitLab.`);
      const best = disambiguatePRCandidates(data.map(toCandidate), {
        isOpen: (candidate) => candidate.raw.state === 'opened',
        baseBranch,
        branchHint: branchName,
      });
      if (!best) return null;
      // The list has no `head_pipeline`, which the verdict needs: read the one
      // chosen merge request in the same queue slot.
      const full = await mergeRequest(session, best.raw.iid);
      return resolvedWithHead(session, full ?? best.raw);
    }, options?.lookupCaller);
  },

  async resolveByNumber(repoCwd: string, prNumber: number, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const remote = await remoteFor(repoCwd);
    if (!remote) return null;
    return viaGitLab(remote, 'mr_number', async (session) => {
      await ensureProjectVisible(session);
      // An explicit iid is unambiguous within the project, so no fork guard.
      const raw = await mergeRequest(session, prNumber);
      return raw ? resolvedWithHead(session, raw) : null;
    }, options?.lookupCaller);
  },

  pullRequestRepository(url: string): string | null {
    const parsed = parseGitLabMergeRequestUrl(url, connectedGitLabHosts());
    return parsed ? gitLabRepositoryKey(parsed.remote, connectedGitLabSites()) : null;
  },

  remoteRepository(remoteUrl: string): string | null {
    const remote = parseGitLabRemote(remoteUrl, connectedGitLabHosts());
    return remote ? gitLabRepositoryKey(remote, connectedGitLabSites()) : null;
  },

  // A project path is any depth, so the remote's whole path is swapped. KNOWN
  // GAP: an https remote to a server under a path prefix names the prefix too,
  // and `path_with_namespace` does not, so the URL loses it. An ssh remote has
  // no prefix.
  headRepositoryUrl(originUrl: string, repository: string): string | null {
    const remote = parseGitLabRemote(originUrl, connectedGitLabHosts());
    if (!remote) return null;
    return remoteUrlWithRepository(originUrl, remote.path.split('/').length, repository);
  },

  // The URL names the project and its server, so the sign-in is the one for
  // that server, whatever the checkout's remote is.
  async resolveByUrl(url: string, _repoCwd: string, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const parsed = parseGitLabMergeRequestUrl(url, connectedGitLabHosts());
    if (!parsed) return null;
    return viaGitLab(parsed.remote, 'mr_url', async (session) => {
      await ensureProjectVisible(session);
      const raw = await mergeRequest(session, parsed.iid);
      return raw ? resolvedWithHead(session, raw) : null;
    }, options?.lookupCaller);
  },

  async resolveByCommit(repoCwd: string, commitSha: string, branchHint?: string, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const remote = await remoteFor(repoCwd);
    if (!remote) return null;
    return viaGitLab(remote, 'mr_commit', async (session) => {
      await ensureProjectVisible(session);
      let items: GitLabMergeRequestRaw[];
      try {
        items = (await session.client.request<GitLabMergeRequestRaw[]>(
          `${session.projectRoute}/repository/commits/${encodeURIComponent(commitSha)}/merge_requests`,
        )).data;
      } catch (error) {
        // A commit the server does not have (never pushed) is no merge request.
        if (isNotFound(error)) return null;
        throw error;
      }
      if (!Array.isArray(items)) throw new RefusalError(`${session.host} did not answer like GitLab.`);
      const owned = items.filter((item) => {
        // The commit IS this merge request's merge or squash product: shared
        // base history for a task cut from the target's tip, never its own work.
        if (item.merge_commit_sha === commitSha || item.squash_commit_sha === commitSha || item.merged_commit_sha === commitSha) {
          return false;
        }
        // A fast-forward merge leaves no merge product: the target's tip is the
        // merge request's own head. Keep it only for the task on its branch.
        if (item.state === 'merged' && item.sha === commitSha && item.source_branch !== branchHint) return false;
        return true;
      });
      const survivors = await dropCandidatesSharingBaseHistory(repoCwd, commitSha, owned.map(toCandidate), {
        isMerged: (candidate) => candidate.raw.state === 'merged',
        baseRefOf: (candidate) => candidate.baseRefName,
      });
      const best = disambiguatePRCandidates(survivors, {
        isOpen: (candidate) => candidate.raw.state === 'opened',
        branchHint,
      });
      if (!best) return null;
      // The commit tier gives no verdict, as on every host: drop the fields it
      // would be folded from, which leaves `mergeReadiness` absent.
      return toResolvedPR({ ...best.raw, detailed_merge_status: undefined, head_pipeline: undefined });
    }, options?.lookupCaller);
  },

  async listChecks(repoCwd: string, prNumber: number): Promise<PRChecks | null> {
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote) return null;
    return viaGitLab(remote, 'mr_checks', async (session) => {
      await ensureProjectVisible(session);
      const raw = await mergeRequest(session, prNumber);
      if (!raw) return null;
      const checksPageUrl = `${raw.web_url}/pipelines`;
      const pipelineId = raw.head_pipeline?.id;
      if (pipelineId === undefined) return { checks: [], checksPageUrl };
      const pipelineRoute = `${session.projectRoute}/pipelines/${pipelineId}`;
      const jobs = await session.client.paginate<GitLabJobRaw>(`${pipelineRoute}/jobs`);
      const bridges = await session.client.paginate<GitLabJobRaw>(`${pipelineRoute}/bridges`);
      const fallbackUrl = raw.head_pipeline?.web_url ?? checksPageUrl;
      return {
        checks: [
          ...jobs.map((job) => toCheck(job, 'job', fallbackUrl)),
          ...bridges.map((bridge) => toCheck(bridge, 'bridge', fallbackUrl)),
        ],
        checksPageUrl,
      };
    });
  },

  async fetchCheckLog(repoCwd: string, _prNumber: number, check: PRCheck, maxChars: number): Promise<string | null> {
    if (!check.id.startsWith(JOB_ID_PREFIX)) return null;
    const jobId = Number(check.id.slice(JOB_ID_PREFIX.length));
    // `Number('')` is 0, so an id with no digits is refused here too.
    if (!Number.isSafeInteger(jobId) || jobId <= 0) return null;
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote) return null;
    return viaGitLab(remote, 'mr_log', async (session) => {
      await ensureProjectVisible(session);
      // The whole trace is read and then cut to its tail: GitLab documents no
      // range read on this endpoint, and a log is read only when an agent asks.
      const raw = await session.client.requestText(`${session.projectRoute}/jobs/${jobId}/trace`);
      if (raw === null) return null;
      return tailRawLog(raw, stripGitLabLogLine, maxChars);
    });
  },

  async createPullRequest(repoCwd: string, input: PRCreateInput): Promise<PRCreated> {
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote) throw new PRResolverUnavailableError('This repository has no GitLab remote.');
    return viaGitLab(remote, 'mr_create', async (session) => {
      let created: { iid?: unknown; web_url?: unknown };
      try {
        created = await session.client.send<{ iid?: unknown; web_url?: unknown }>(`${session.projectRoute}/merge_requests`, {
          source_branch: input.head,
          target_branch: input.base,
          // The API has no draft flag: GitLab reads a `Draft:` title as one.
          title: input.draft ? `Draft: ${input.title}` : input.title,
          description: input.body,
        });
      } catch (error) {
        // GitLab refused this merge request (one is open already, no commits
        // between the branches, a bad target): its text goes to the agent.
        if (error instanceof GitLabHttpError && (error.status === 400 || error.status === 409 || error.status === 422)) {
          throw new PRCreateError(error.providerMessage ?? error.message);
        }
        throw error;
      }
      if (typeof created.iid !== 'number' || typeof created.web_url !== 'string') {
        throw new PRResolverTransientError(`${session.host} created the merge request but did not say which.`);
      }
      return { number: created.iid, url: created.web_url };
    });
  },

  createBlockedReason: createBlockedReasonFor,
  signInMissingFor: signInMissingForUrl,
};
