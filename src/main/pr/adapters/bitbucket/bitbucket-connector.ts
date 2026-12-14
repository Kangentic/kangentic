/**
 * Bitbucket pull request connector, on Bitbucket Cloud (bitbucket.org) and
 * Bitbucket Data Center. It talks REST through the Bitbucket board client
 * (`boards/adapters/bitbucket/client.ts`) with the sign-in made in Backlog >
 * Import Tasks: one connection per server serves the pull request import and
 * the links alike, and nothing for connecting appears in the board view.
 *
 * Cloud and Data Center are two APIs with one name. Each read here asks the
 * client which one it holds and reads that one's fields; both are folded into
 * the shared `PullRequestView` before anything generic sees them.
 *
 * Detects `https://bitbucket.org/<workspace>/<repo>/pull-requests/<id>` and
 * `https://<server>/projects/<KEY>/repos/<repo>/pull-requests/<id>`.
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
import { forkRepositoryOf } from '../../shared/pr-connector';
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
import { BitbucketClient } from '../../../boards/adapters/bitbucket/client';
import {
  cachedBitbucketCredentials,
  connectedBitbucketSites,
  credentialForUrl,
  hostNameOf,
  saveBitbucketCredential,
  type BitbucketCredential,
} from '../../../boards/adapters/bitbucket/credential-store';
import { freshBitbucketCredential } from '../../../boards/adapters/bitbucket/fresh-credential';
import { BitbucketHttpError } from '../../../boards/adapters/bitbucket/bitbucket-error';
import { networkCode } from '../../../boards/shared/network-error';
import { reportUnclassifiedDefect } from '../../../boards/shared/unclassified-defect';
import {
  bitbucketRepositoryKey,
  bitbucketRepositoryRoute,
  bitbucketRepositoryWebUrl,
  buildBitbucketCommitWebUrl,
  firstBitbucketRemote,
  parseBitbucketPullRequestUrl,
  parseBitbucketRemote,
  type BitbucketRemote,
} from './bitbucket-remote';

const PROVIDER_NAME = 'Bitbucket';

/** The line every refusal of a sign-in's rights ends with. */
const RECONNECT = 'Reconnect Bitbucket in Backlog > Import Tasks.';

/** Global cap on concurrent Bitbucket requests across all tasks, as GitHub's and GitLab's. */
const BITBUCKET_CONCURRENCY = 3;
const bitbucketQueue = new PQueue({ concurrency: BITBUCKET_CONCURRENCY });

/** How long a repository read that succeeded stands in for "this sign-in can see it". */
const REPOSITORY_SEEN_TTL_MS = 5 * 60 * 1000;
const repositorySeenAt = new Map<string, number>();
const repositoryReads = new Map<string, Promise<void>>();

/** Forget which repositories were seen. For tests. */
export function clearBitbucketRepositoriesSeen(): void {
  repositorySeenAt.clear();
  repositoryReads.clear();
}

// ---------------------------------------------------------------------------
// Raw shapes: only the fields read here.
// ---------------------------------------------------------------------------

interface CloudRef {
  branch?: { name?: string } | null;
  commit?: { hash?: string } | null;
  repository?: { full_name?: string } | null;
}

/** A pull request as Bitbucket Cloud answers it. */
interface CloudPullRequestRaw {
  id: number;
  state: string;
  draft?: boolean;
  source?: CloudRef | null;
  destination?: CloudRef | null;
  merge_commit?: { hash?: string } | null;
  links?: { html?: { href?: string } | null } | null;
  updated_on?: string;
}

interface DataCenterRef {
  id?: string;
  displayId?: string;
  latestCommit?: string;
  repository?: { slug?: string; project?: { key?: string } | null } | null;
}

/** A pull request as Bitbucket Data Center answers it. */
interface DataCenterPullRequestRaw {
  id: number;
  state: string;
  draft?: boolean;
  fromRef?: DataCenterRef | null;
  toRef?: DataCenterRef | null;
  links?: { self?: Array<{ href?: string }> | null } | null;
  /** Epoch milliseconds. */
  updatedDate?: number;
  properties?: { mergeCommit?: { id?: string } | null } | null;
}

/** One Cloud mergeability check (`/mergeability/checks`). */
export interface CloudMergeCheckRaw {
  type?: string;
  status?: string;
  blocking?: boolean;
}

/** One Cloud commit status on a pull request (`/statuses`). */
export interface CloudStatusRaw {
  key?: string;
  name?: string | null;
  state?: string;
  url?: string | null;
  updated_on?: string;
}

/** Data Center's merge test (`/pull-requests/<id>/merge`). */
export interface DataCenterMergeRaw {
  canMerge?: boolean;
  conflicted?: boolean;
  vetoes?: unknown[];
}

/** Data Center's build counts for one commit (`/rest/build-status/1.0/commits/stats/<sha>`). */
export interface DataCenterBuildStatsRaw {
  successful?: number;
  failed?: number;
  inProgress?: number;
  cancelled?: number;
}

/** One Data Center build status (`/rest/build-status/1.0/commits/<sha>`). */
interface DataCenterBuildRaw {
  key?: string;
  name?: string | null;
  state?: string;
  url?: string | null;
}

// ---------------------------------------------------------------------------
// The view both hosts fold into.
// ---------------------------------------------------------------------------

interface PullRequestView {
  number: number;
  /** Bitbucket's own state word, upper case. */
  rawState: string;
  draft: boolean;
  headRefName: string;
  baseRefName: string;
  /** The source branch's tip, when the answer named it (Cloud's is often cut to 12 characters). */
  headSha?: string;
  /** The merge commit, once merged and when the answer named it. */
  mergeSha?: string;
  isCrossRepository: boolean;
  /** A fork's `owner/slug` (Cloud's workspace, Data Center's project key), when the answer named it. */
  headRepository?: string;
  url: string;
  updatedAt?: string;
}

function branchOf(ref: DataCenterRef | null | undefined): string {
  if (!ref) return '';
  if (typeof ref.displayId === 'string' && ref.displayId.length > 0) return ref.displayId;
  return typeof ref.id === 'string' ? ref.id.replace(/^refs\/heads\//, '') : '';
}

function sameRepository(first: DataCenterRef | null | undefined, second: DataCenterRef | null | undefined): boolean {
  const firstKey = `${first?.repository?.project?.key ?? ''}/${first?.repository?.slug ?? ''}`.toLowerCase();
  const secondKey = `${second?.repository?.project?.key ?? ''}/${second?.repository?.slug ?? ''}`.toLowerCase();
  return firstKey === secondKey;
}

function pullRequestWebUrl(remote: BitbucketRemote, number: number): string {
  return `${bitbucketRepositoryWebUrl(remote)}/pull-requests/${number}`;
}

function viewOfCloud(raw: CloudPullRequestRaw, remote: BitbucketRemote): PullRequestView {
  const sourceRepository = raw.source?.repository?.full_name?.toLowerCase();
  const destinationRepository = raw.destination?.repository?.full_name?.toLowerCase();
  const sourceFullName = raw.source?.repository?.full_name;
  return {
    ...(sourceFullName && sourceFullName.toLowerCase() !== destinationRepository ? { headRepository: sourceFullName } : {}),
    number: raw.id,
    rawState: String(raw.state ?? '').toUpperCase(),
    draft: raw.draft === true,
    headRefName: raw.source?.branch?.name ?? '',
    baseRefName: raw.destination?.branch?.name ?? '',
    headSha: raw.source?.commit?.hash ?? undefined,
    mergeSha: raw.merge_commit?.hash ?? undefined,
    // A source repository the answer does not name (a deleted fork) is never this one.
    isCrossRepository: destinationRepository !== undefined && sourceRepository !== destinationRepository,
    url: raw.links?.html?.href ?? pullRequestWebUrl(remote, raw.id),
    updatedAt: raw.updated_on,
  };
}

function viewOfDataCenter(raw: DataCenterPullRequestRaw, remote: BitbucketRemote): PullRequestView {
  const sourceKey = raw.fromRef?.repository?.project?.key;
  const sourceSlug = raw.fromRef?.repository?.slug;
  const isFork = Boolean(raw.toRef?.repository) && !sameRepository(raw.fromRef, raw.toRef);
  return {
    ...(isFork && sourceKey && sourceSlug ? { headRepository: `${sourceKey}/${sourceSlug}` } : {}),
    number: raw.id,
    rawState: String(raw.state ?? '').toUpperCase(),
    draft: raw.draft === true,
    headRefName: branchOf(raw.fromRef),
    baseRefName: branchOf(raw.toRef),
    headSha: raw.fromRef?.latestCommit,
    mergeSha: raw.properties?.mergeCommit?.id ?? undefined,
    // A source repository the answer does not name (a deleted fork) is never this one.
    isCrossRepository: Boolean(raw.toRef?.repository) && !sameRepository(raw.fromRef, raw.toRef),
    url: raw.links?.self?.[0]?.href ?? pullRequestWebUrl(remote, raw.id),
    updatedAt: typeof raw.updatedDate === 'number' ? new Date(raw.updatedDate).toISOString() : undefined,
  };
}

/** Map Bitbucket's state and draft flag to the normalized PRState. */
function mapBitbucketState(rawState: string, draft: boolean): PRState {
  switch (rawState.toUpperCase()) {
    case 'MERGED': return 'merged';
    case 'DECLINED':
    case 'SUPERSEDED': return 'closed';
    default: return draft ? 'draft' : 'open';
  }
}

function isOpenView(view: PullRequestView): boolean {
  return view.rawState === 'OPEN';
}

// ---------------------------------------------------------------------------
// Merge readiness.
// ---------------------------------------------------------------------------

const FAILED_STATUS_STATES: ReadonlySet<string> = new Set(['FAILED', 'STOPPED']);

function checkStatusOf(check: CloudMergeCheckRaw): string {
  return String(check.status ?? '').toUpperCase();
}

/**
 * Fold Bitbucket Cloud's mergeability checks and the pull request's build
 * statuses into the normalized verdict. A check stops the merge when it has
 * not passed and Bitbucket says it blocks. A stopping check whose status is
 * `UNKNOWN` is one Bitbucket could not evaluate (a Git evaluation that timed
 * out), which says nothing either way. First match wins:
 *   - a stopping `git_mergeability_check` Bitbucket evaluated is `conflicting`;
 *   - a failed or stopped build is `failing`, unless the pull request is a
 *     draft, where a red build is not news;
 *   - checks Bitbucket could not compute (`checks` null, its 500) are `unknown`;
 *   - nothing stopping is `ready`, or `blocked` for a draft;
 *   - only `UNKNOWN` checks stopping is `unknown`;
 *   - something stopping while a build runs is `running`;
 *   - a stopping `merge_queue_check`, or a stopping branch restriction before
 *     any build reported, is `queued`;
 *   - anything else stopping (approvals, tasks, permission, the draft state) is `blocked`.
 */
export function foldCloudMergeReadiness(input: {
  draft: boolean;
  checks: readonly CloudMergeCheckRaw[] | null;
  statuses: readonly CloudStatusRaw[];
}): PRMergeReadiness {
  const stopping = (input.checks ?? []).filter((check) => checkStatusOf(check) !== 'PASSED' && check.blocking !== false);
  const evaluated = stopping.filter((check) => checkStatusOf(check) !== 'UNKNOWN');
  if (evaluated.some((check) => check.type === 'git_mergeability_check')) return 'conflicting';
  const states = input.statuses.map((status) => String(status.state ?? '').toUpperCase());
  if (!input.draft && states.some((state) => FAILED_STATUS_STATES.has(state))) return 'failing';
  if (input.checks === null) return 'unknown';
  if (stopping.length === 0) return input.draft ? 'blocked' : 'ready';
  if (evaluated.length === 0) return 'unknown';
  if (states.includes('INPROGRESS')) return 'running';
  if (evaluated.some((check) => check.type === 'merge_queue_check')) return 'queued';
  if (states.length === 0 && evaluated.some((check) => check.type === 'standard_merge_check')) return 'queued';
  return 'blocked';
}

/**
 * Fold Bitbucket Data Center's merge test and the source commit's build counts
 * into the normalized verdict. The vetoes are never parsed: their text is a
 * merge check's own words. First match wins: a conflict is `conflicting`; a
 * failed or cancelled build is `failing` (not on a draft), as the Checks list
 * reads a cancelled build; no merge test is `unknown`; a merge Bitbucket would
 * take is `ready` (`blocked` for a draft); a build in progress is `running`;
 * anything else stops on a veto and is `blocked`.
 */
export function foldDataCenterMergeReadiness(input: {
  draft: boolean;
  merge: DataCenterMergeRaw | null;
  stats: DataCenterBuildStatsRaw | null;
}): PRMergeReadiness {
  if (input.merge?.conflicted === true) return 'conflicting';
  if (!input.draft && (input.stats?.failed ?? 0) + (input.stats?.cancelled ?? 0) > 0) return 'failing';
  if (input.merge === null) return 'unknown';
  if (input.merge.canMerge === true) return input.draft ? 'blocked' : 'ready';
  if ((input.stats?.inProgress ?? 0) > 0) return 'running';
  return 'blocked';
}

// ---------------------------------------------------------------------------
// Sessions and errors.
// ---------------------------------------------------------------------------

interface BitbucketSession {
  client: BitbucketClient;
  remote: BitbucketRemote;
  /** The repository's REST route, relative to the API root. */
  repositoryRoute: string;
  /** The server as the refusal lines name it (`bitbucket.org`). */
  host: string;
  /** When the sign-in this session reads with was saved, so a new sign-in sees the repository afresh. */
  signInSavedAt: string;
}

/**
 * The saved sign-ins Bitbucket last answered 401 for. `signInMissingFor` reads
 * it, so a revoked token shows the same Connect line on the PR pill as in the
 * Changes panel.
 */
const refusedSignIns = new RefusedSignIns();

function hostLabel(remote: BitbucketRemote): string {
  return new URL(remote.webBase).host;
}

/**
 * The saved sign-in for a remote's server: the one whose base URL the
 * repository's web address starts with (a server under a context path), else
 * the one on the same host (an ssh remote names no context path).
 */
function credentialForRemote(
  credentials: Record<string, BitbucketCredential>,
  remote: BitbucketRemote,
): BitbucketCredential | undefined {
  return credentialForUrl(credentials, bitbucketRepositoryWebUrl(remote))
    ?? Object.values(credentials).find((credential) => hostNameOf(credential.site) === remote.hostName);
}

async function remoteFor(repoCwd: string): Promise<BitbucketRemote | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  return remoteUrls ? firstBitbucketRemote(remoteUrls, connectedBitbucketSites()) : null;
}

/** The primary remote alone, for the calls that act where the branch was pushed. */
async function primaryRemoteFor(repoCwd: string): Promise<BitbucketRemote | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  return remoteUrls ? firstBitbucketRemote(remoteUrls.slice(0, 1), connectedBitbucketSites()) : null;
}

async function sessionFor(remote: BitbucketRemote, attempt: { credential?: BitbucketCredential }): Promise<BitbucketSession> {
  const host = hostLabel(remote);
  const credential = credentialForRemote(await cachedBitbucketCredentials(), remote);
  if (!credential) throw new PRSignInRequiredError(host);
  attempt.credential = credential;
  const current = await freshBitbucketCredential(credential, { fetchImpl: fetch, save: saveBitbucketCredential });
  attempt.credential = current;
  return {
    client: new BitbucketClient(current),
    remote,
    repositoryRoute: bitbucketRepositoryRoute(remote),
    host,
    signInSavedAt: current.savedAt,
  };
}

/**
 * Read the repository once per `REPOSITORY_SEEN_TTL_MS` and sign-in, so a 404
 * on a pull request below it is a clean miss. Bitbucket answers 404 for a
 * private repository the sign-in cannot see too, which must never read as "no
 * PR", so a sign-in saved since (another account) reads it again.
 */
async function ensureRepositoryVisible(session: BitbucketSession): Promise<void> {
  const key = `${session.client.site}\u0000${session.repositoryRoute}\u0000${session.signInSavedAt}`;
  const seenAt = repositorySeenAt.get(key);
  if (seenAt !== undefined && Date.now() - seenAt < REPOSITORY_SEEN_TTL_MS) return;
  const pending = repositoryReads.get(key);
  if (pending) return pending;
  const reading = readRepository(session, key).finally(() => {
    repositoryReads.delete(key);
  });
  repositoryReads.set(key, reading);
  return reading;
}

async function readRepository(session: BitbucketSession, key: string): Promise<void> {
  try {
    await session.client.request<unknown>(session.repositoryRoute);
  } catch (error) {
    if (isNotFound(error)) {
      const repository = `${session.remote.owner}/${session.remote.repo}`;
      throw new PRResolverUnavailableError(`No repository ${repository} on ${session.host} that this Bitbucket sign-in can open. ${RECONNECT}`);
    }
    throw error;
  }
  repositorySeenAt.set(key, Date.now());
}

function isNotFound(error: unknown): boolean {
  return error instanceof BitbucketHttpError && error.status === 404;
}

/**
 * Run one Bitbucket read or create through the limiter, translating what
 * Bitbucket and the network say into the platform-agnostic errors, so the
 * generic layer never imports a Bitbucket error type.
 */
async function viaBitbucket<T>(remote: BitbucketRemote, stage: string, operation: (session: BitbucketSession) => Promise<T>, caller?: PRLookupCaller): Promise<T> {
  return bitbucketQueue.add(async () => {
    const host = hostLabel(remote);
    const attempt: { credential?: BitbucketCredential } = {};
    try {
      const result = await operation(await sessionFor(remote, attempt));
      if (attempt.credential) refusedSignIns.noteAnswer(attempt.credential, null);
      return result;
    } catch (error) {
      if (attempt.credential && error instanceof BitbucketHttpError) refusedSignIns.noteAnswer(attempt.credential, error.status);
      if (
        error instanceof PRResolverUnavailableError
        || error instanceof PRResolverTransientError
        || error instanceof PRCreateError
      ) throw error;
      // Node's fetch rejects an unreachable host with a TypeError carrying the
      // errno on its cause, so the network is read before the defect check.
      const code = networkCode(error);
      if (code) throw new PRResolverTransientError(`Couldn't reach ${host} (${code}).`);
      // A defect in this code is never Bitbucket's answer: report it, and keep
      // the link by reading it as "could not check".
      if (reportUnclassifiedDefect(error, 'bitbucket', stage, undefined, { caller })) {
        throw new PRResolverTransientError('Bitbucket answered in a shape Kangentic could not read.');
      }
      if (error instanceof BitbucketHttpError) {
        // A refused or lapsed sign-in, including a browser sign-in Bitbucket would not renew.
        if (error.status === 401) throw new PRSignInRequiredError(host);
        if (error.status === 403) {
          throw new PRResolverUnavailableError(`${error.providerMessage ?? 'Bitbucket refused this sign-in.'} ${RECONNECT}`);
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

// ---------------------------------------------------------------------------
// Reads.
// ---------------------------------------------------------------------------

function pullRequestRoute(session: BitbucketSession, number: number): string {
  return session.client.flavor === 'cloud'
    ? `${session.repositoryRoute}/pullrequests/${number}`
    : `${session.repositoryRoute}/pull-requests/${number}`;
}

function viewOf(session: BitbucketSession, raw: CloudPullRequestRaw | DataCenterPullRequestRaw): PullRequestView {
  return session.client.flavor === 'cloud'
    ? viewOfCloud(raw as CloudPullRequestRaw, session.remote)
    : viewOfDataCenter(raw as DataCenterPullRequestRaw, session.remote);
}

/** One pull request by number, or null on a 404. */
async function pullRequest(session: BitbucketSession, number: number): Promise<PullRequestView | null> {
  try {
    const { data } = await session.client.request<CloudPullRequestRaw | DataCenterPullRequestRaw>(pullRequestRoute(session, number));
    if (!data || typeof data !== 'object' || typeof data.id !== 'number') {
      throw new RefusalError(`${session.host} did not answer like Bitbucket.`);
    }
    return viewOf(session, data);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function cloudStatuses(session: BitbucketSession, number: number): Promise<CloudStatusRaw[]> {
  return session.client.paginate<CloudStatusRaw>(`${pullRequestRoute(session, number)}/statuses`);
}

/** The newest status per key: a re-run reports under the same key, and only its latest result counts. */
function latestCloudStatuses(statuses: readonly CloudStatusRaw[]): CloudStatusRaw[] {
  const byKey = new Map<string, CloudStatusRaw>();
  for (const status of statuses) {
    const key = status.key ?? status.name ?? '';
    const known = byKey.get(key);
    if (!known || (status.updated_on ?? '') > (known.updated_on ?? '')) byKey.set(key, status);
  }
  return [...byKey.values()];
}

async function cloudReadiness(session: BitbucketSession, view: PullRequestView): Promise<PRMergeReadiness> {
  let checks: CloudMergeCheckRaw[] | null;
  try {
    checks = await session.client.paginate<CloudMergeCheckRaw>(`${pullRequestRoute(session, view.number)}/mergeability/checks`);
  } catch (error) {
    // A 500 here is Bitbucket saying a custom merge check's result is not
    // readable yet, which the merge itself would hit too: no verdict.
    if (error instanceof BitbucketHttpError && error.status >= 500) checks = null;
    else throw error;
  }
  const statuses = latestCloudStatuses(await cloudStatuses(session, view.number));
  return foldCloudMergeReadiness({ draft: view.draft, checks, statuses });
}

async function dataCenterBuildStats(session: BitbucketSession, sha: string | undefined): Promise<DataCenterBuildStatsRaw | null> {
  if (!sha) return null;
  try {
    return (await session.client.requestOnSite<DataCenterBuildStatsRaw>(`/rest/build-status/1.0/commits/stats/${encodeURIComponent(sha)}`)).data;
  } catch (error) {
    // A server without the build status plugin's REST reports no builds.
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function dataCenterReadiness(session: BitbucketSession, view: PullRequestView): Promise<PRMergeReadiness> {
  let merge: DataCenterMergeRaw | null;
  try {
    merge = (await session.client.request<DataCenterMergeRaw>(`${pullRequestRoute(session, view.number)}/merge`)).data;
  } catch (error) {
    // 409: Bitbucket cannot test the merge in the pull request's current state.
    if (error instanceof BitbucketHttpError && error.status === 409) merge = null;
    else throw error;
  }
  const stats = await dataCenterBuildStats(session, view.headSha);
  return foldDataCenterMergeReadiness({ draft: view.draft, merge, stats });
}

/** The pull request as the linker reads it, with a verdict when it is open. */
async function resolved(session: BitbucketSession, view: PullRequestView): Promise<ResolvedPR> {
  const mergeReadiness = isOpenView(view)
    ? (session.client.flavor === 'cloud' ? await cloudReadiness(session, view) : await dataCenterReadiness(session, view))
    : undefined;
  return toResolvedPR(view, mergeReadiness);
}

/**
 * The pull request's head, or undefined when the answer carries no head sha.
 * `forkRepositoryOf` covers a fork the answer does not name (a deleted one).
 * Bitbucket does not say who may push to a fork, so `maintainerCanPush` is null
 * and a refused push reads like any other. Cloud cuts the sha to 12
 * characters; git resolves it.
 */
function headOfView(view: PullRequestView): PRHead | undefined {
  if (!view.headSha) return undefined;
  return {
    sha: view.headSha,
    branch: view.headRefName || null,
    repository: forkRepositoryOf(view.isCrossRepository, view.headRepository),
    maintainerCanPush: null,
  };
}

function toResolvedPR(view: PullRequestView, mergeReadiness: PRMergeReadiness | undefined): ResolvedPR {
  const head = headOfView(view);
  return {
    url: view.url,
    number: view.number,
    state: mapBitbucketState(view.rawState, view.draft),
    ...(view.baseRefName ? { baseRefName: view.baseRefName } : {}),
    ...(view.updatedAt ? { updatedAt: view.updatedAt } : {}),
    // Conditional spread so "cannot judge" stays an absent key.
    ...(mergeReadiness === undefined ? {} : { mergeReadiness }),
    ...(head === undefined ? {} : { head }),
  };
}


/** Cloud's filter language quotes a value in double quotes, escaping `"` and `\`. */
function cloudQueryString(value: string): string {
  return `"${value.replace(/["\\]/g, (character) => `\\${character}`)}"`;
}

const BRANCH_CANDIDATE_LIMIT = 100;

async function pullRequestsForBranch(session: BitbucketSession, branchName: string): Promise<PullRequestView[]> {
  if (session.client.flavor === 'cloud') {
    const raws = await session.client.paginate<CloudPullRequestRaw>(`${session.repositoryRoute}/pullrequests`, {
      q: `source.branch.name = ${cloudQueryString(branchName)}`,
      state: ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'],
      sort: '-updated_on',
    }, BRANCH_CANDIDATE_LIMIT);
    return raws.map((raw) => viewOfCloud(raw, session.remote));
  }
  const raws = await session.client.paginate<DataCenterPullRequestRaw>(`${session.repositoryRoute}/pull-requests`, {
    at: `refs/heads/${branchName}`,
    direction: 'OUTGOING',
    state: 'ALL',
    order: 'NEWEST',
  }, BRANCH_CANDIDATE_LIMIT);
  return raws.map((raw) => viewOfDataCenter(raw, session.remote));
}

/**
 * Two commit ids name the same commit. Cloud cuts the hashes it embeds in a
 * pull request to 12 characters, so a prefix of at least 7 matches.
 */
function sameCommit(first: string | undefined, second: string | undefined): boolean {
  if (!first || !second) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  return shorter.length >= 7 && longer.toLowerCase().startsWith(shorter.toLowerCase());
}

async function pullRequestsForCommit(session: BitbucketSession, commitSha: string): Promise<PullRequestView[] | null> {
  try {
    if (session.client.flavor === 'cloud') {
      const { data, status } = await session.client.request<{ values?: CloudPullRequestRaw[] }>(
        `${session.repositoryRoute}/commit/${encodeURIComponent(commitSha)}/pullrequests`,
        { pagelen: 50 },
      );
      // 202: Bitbucket is still indexing this repository's commits.
      if (status === 202) throw new PRResolverTransientError(`${session.host} is still indexing this repository's commits.`);
      if (!data || !Array.isArray(data.values)) throw new RefusalError(`${session.host} did not answer like Bitbucket.`);
      return data.values.map((raw) => viewOfCloud(raw, session.remote));
    }
    const raws = await session.client.paginate<DataCenterPullRequestRaw>(
      `${session.repositoryRoute}/commits/${encodeURIComponent(commitSha)}/pull-requests`, {}, BRANCH_CANDIDATE_LIMIT,
    );
    return raws.map((raw) => viewOfDataCenter(raw, session.remote));
  } catch (error) {
    // A commit the server does not have (never pushed) is in no pull request.
    if (isNotFound(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------

/** A Cloud status's state, or a Data Center build's, in the Checks list's four words. Anything else is still running. */
function bitbucketCheckStatus(state: string | undefined): PRCheck['status'] {
  switch (String(state ?? '').toUpperCase()) {
    case 'SUCCESSFUL': return 'passed';
    case 'FAILED':
    case 'STOPPED':
    case 'CANCELLED': return 'failed';
    default: return 'pending';
  }
}

const PIPELINE_ID_PREFIX = 'pipeline-';
const STATUS_ID_PREFIX = 'status-';

/**
 * A Bitbucket Pipelines result page, in either of the shapes bitbucket.org
 * links: `/<workspace>/<repo>/pipelines/results/<build number>` and the older
 * `/<workspace>/<repo>/addon/pipelines/home#!/results/<build number>`.
 */
const PIPELINE_RESULT_URL = /^https:\/\/bitbucket\.org\/([^/?#]+)\/([^/?#]+)\/(?:pipelines\/results|addon\/pipelines\/home#!\/results)\/(\d+)(?:[/?#]|$)/i;

/**
 * The build number of a status a Pipelines run in this repository reported, or
 * null. A status can link any URL, and a fork's or another repository's
 * pipeline must never be read as one of this repository's builds.
 */
function pipelineBuildNumberOf(url: string, remote: BitbucketRemote): string | null {
  const match = PIPELINE_RESULT_URL.exec(url);
  if (!match) return null;
  const sameRepository = match[1].toLowerCase() === remote.owner.toLowerCase()
    && match[2].toLowerCase() === remote.repo.toLowerCase();
  return sameRepository ? match[3] : null;
}

function cloudCheck(status: CloudStatusRaw, fallbackUrl: string, remote: BitbucketRemote): PRCheck {
  const url = status.url ?? fallbackUrl;
  const buildNumber = pipelineBuildNumberOf(url, remote);
  return {
    id: buildNumber !== null ? `${PIPELINE_ID_PREFIX}${buildNumber}` : `${STATUS_ID_PREFIX}${status.key ?? status.name ?? ''}`,
    name: status.name || status.key || 'Build',
    group: null,
    url,
    status: bitbucketCheckStatus(status.state),
    // A Pipelines step's log is readable through the API; another CI's is not.
    hasLog: buildNumber !== null,
  };
}

function dataCenterCheck(build: DataCenterBuildRaw, fallbackUrl: string): PRCheck {
  return {
    id: `${STATUS_ID_PREFIX}${build.key ?? build.name ?? ''}`,
    name: build.name || build.key || 'Build',
    group: null,
    url: build.url ?? fallbackUrl,
    status: bitbucketCheckStatus(build.state),
    // Data Center keeps no build logs of its own: they live on the CI server.
    hasLog: false,
  };
}

interface PipelineStepRaw {
  uuid?: string;
  state?: { name?: string; result?: { name?: string } | null } | null;
}

/** The step results whose log says why a run went red, as the Checks list reads a stopped build. */
const FAILED_STEP_RESULTS: ReadonlySet<string> = new Set(['FAILED', 'ERROR', 'STOPPED']);

// ---------------------------------------------------------------------------
// Detection.
// ---------------------------------------------------------------------------

/**
 * `https://<host>[/context]/<path to repository>/pull-requests/<id>`, Cloud's
 * `/<workspace>/<repo>/` and Data Center's `/projects/<KEY>/repos/<repo>/`
 * alike. The id must follow the segment, so `pull-requests/new` never matches.
 */
const BITBUCKET_PR_URL_PATTERN = /https?:\/\/[^\s/]+(?:\/[^\s/]+)+?\/pull-requests\/(\d+)(?![\w-])/g;

/** Maximum bytes to scan from the end of scrollback for performance. */
const SCAN_WINDOW = 4096;

/**
 * Why Create pull request is off on this repository, or null when it is not:
 * no sign-in for the server, or one Bitbucket last refused. Reads the saved
 * sign-ins (cached) and never waits on the network. Kangentic asks for write
 * access to pull requests on every sign-in, so a sign-in that cannot create one
 * is Bitbucket's refusal at Create.
 */
async function createBlockedReasonFor(repoCwd: string): Promise<PRCreateBlock | null> {
  const remote = await primaryRemoteFor(repoCwd);
  if (!remote) return null;
  const credential = credentialForRemote(await cachedBitbucketCredentials(), remote);
  return credential && !wasRefused(credential) ? null : { kind: 'sign-in-missing', provider: PROVIDER_NAME };
}

function wasRefused(credential: BitbucketCredential): boolean {
  return refusedSignIns.wasRefused(credential);
}

/**
 * The provider's name when no saved sign-in covers the server a pull request
 * lives on (one whose base URL the link starts with, else one on its host), or
 * when Bitbucket last answered 401 for the one that does.
 */
async function signInMissingForUrl(prUrl: string): Promise<string | null> {
  const credentials = await cachedBitbucketCredentials();
  const linkHost = hostNameOf(prUrl);
  const credential = credentialForUrl(credentials, prUrl)
    ?? Object.values(credentials).find((candidate) => linkHost !== null && hostNameOf(candidate.site) === linkHost);
  return credential && !wasRefused(credential) ? null : PROVIDER_NAME;
}

/** Test-only: forget every refused sign-in. */
export function resetRefusedBitbucketSignIns(): void {
  refusedSignIns.clear();
}

export const bitbucketPRConnector: PRConnector = {
  name: PROVIDER_NAME,
  // Bitbucket's commit lookup returns every pull request whose commits include
  // the commit, which is also any branch that inherited it, and a merged one
  // whose merge commit it is. So ownership is earned client-side, as on GitHub
  // and GitLab: the merge-product filter, the fast-forward filter and
  // `dropCandidatesSharingBaseHistory` in `resolveByCommit` below.
  verifiesCommitOwnership: true,

  matchesRemote(remoteUrls: readonly string[]): boolean {
    return firstBitbucketRemote(remoteUrls, connectedBitbucketSites()) !== null;
  },

  commitWebUrl(remoteUrls: readonly string[], sha: string): string | null {
    const remote = firstBitbucketRemote(remoteUrls, connectedBitbucketSites());
    return remote ? buildBitbucketCommitWebUrl(remote, sha) : null;
  },

  matchesCommand(commandDetail: string): boolean {
    // Bitbucket has no official CLI, so a pull request is made or read through
    // its REST API: Cloud's `/2.0/repositories/.../pullrequests` and Data
    // Center's `/rest/api/<version>/projects/.../pull-requests`.
    return /\/2\.0\/repositories\/\S+\/pullrequests/.test(commandDetail)
      || /\/rest\/api\/(?:1\.0|latest)\/(?:projects|users)\/\S+\/pull-requests/.test(commandDetail);
  },

  extract(scrollback: string): DetectedPR | null {
    if (!scrollback) return null;
    const tail = scrollback.length > SCAN_WINDOW ? scrollback.slice(-SCAN_WINDOW) : scrollback;
    // `stripAnsiControlCodes`, not `stripAnsiEscapes`, which joins lines and can
    // fuse a URL to its neighbour.
    const clean = stripAnsiControlCodes(tail);
    let lastMatch: DetectedPR | null = null;
    let match: RegExpExecArray | null;
    BITBUCKET_PR_URL_PATTERN.lastIndex = 0;
    while ((match = BITBUCKET_PR_URL_PATTERN.exec(clean)) !== null) {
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
    return viaBitbucket(remote, 'pr_branch', async (session) => {
      await ensureRepositoryVisible(session);
      const views = await pullRequestsForBranch(session, branchName);
      // A view is the shared disambiguation's candidate as it is.
      const best = disambiguatePRCandidates(views, { isOpen: isOpenView, baseBranch, branchHint: branchName });
      if (!best) return null;
      // A list carries no verdict, which needs the checks: read them for the
      // one chosen pull request in the same queue slot.
      return resolved(session, best);
    }, options?.lookupCaller);
  },

  async resolveByNumber(repoCwd: string, prNumber: number, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const remote = await remoteFor(repoCwd);
    if (!remote) return null;
    return viaBitbucket(remote, 'pr_number', async (session) => {
      await ensureRepositoryVisible(session);
      // An explicit id is unambiguous within the repository, so no fork guard.
      const view = await pullRequest(session, prNumber);
      return view ? resolved(session, view) : null;
    }, options?.lookupCaller);
  },

  pullRequestRepository(url: string): string | null {
    const parsed = parseBitbucketPullRequestUrl(url, connectedBitbucketSites());
    return parsed ? bitbucketRepositoryKey(parsed.remote) : null;
  },

  remoteRepository(remoteUrl: string): string | null {
    const remote = parseBitbucketRemote(remoteUrl, connectedBitbucketSites());
    return remote ? bitbucketRepositoryKey(remote) : null;
  },

  // Every remote form ends in `<workspace or project key>/<slug>`.
  headRepositoryUrl(originUrl: string, repository: string): string | null {
    if (!parseBitbucketRemote(originUrl, connectedBitbucketSites())) return null;
    return remoteUrlWithRepository(originUrl, 2, repository);
  },

  // The URL names the repository and its server, so the sign-in is the one for
  // that server, whatever the checkout's remote is.
  async resolveByUrl(url: string, _repoCwd: string, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const parsed = parseBitbucketPullRequestUrl(url, connectedBitbucketSites());
    if (!parsed) return null;
    return viaBitbucket(parsed.remote, 'pr_url', async (session) => {
      await ensureRepositoryVisible(session);
      const view = await pullRequest(session, parsed.number);
      return view ? resolved(session, view) : null;
    }, options?.lookupCaller);
  },

  async resolveByCommit(repoCwd: string, commitSha: string, branchHint?: string, options?: PRResolveOptions): Promise<ResolvedPR | null> {
    const remote = await remoteFor(repoCwd);
    if (!remote) return null;
    return viaBitbucket(remote, 'pr_commit', async (session) => {
      await ensureRepositoryVisible(session);
      const views = await pullRequestsForCommit(session, commitSha);
      if (!views) return null;
      const owned = views.filter((view) => {
        // The commit IS this pull request's merge product: shared base history
        // for a task cut from the target's tip, never its own work.
        if (sameCommit(view.mergeSha, commitSha)) return false;
        // A fast-forward merge leaves no merge product: the target's tip is the
        // pull request's own head. Keep it only for the task on its branch.
        if (view.rawState === 'MERGED' && sameCommit(view.headSha, commitSha) && view.headRefName !== branchHint) return false;
        return true;
      });
      const survivors = await dropCandidatesSharingBaseHistory(repoCwd, commitSha, owned, {
        isMerged: (view) => view.rawState === 'MERGED',
        baseRefOf: (view) => view.baseRefName || undefined,
      });
      const best = disambiguatePRCandidates(survivors, { isOpen: isOpenView, branchHint });
      // The commit tier gives no verdict, as on every host.
      return best ? toResolvedPR(best, undefined) : null;
    }, options?.lookupCaller);
  },

  async listChecks(repoCwd: string, prNumber: number): Promise<PRChecks | null> {
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote) return null;
    return viaBitbucket(remote, 'pr_checks', async (session) => {
      await ensureRepositoryVisible(session);
      const view = await pullRequest(session, prNumber);
      if (!view) return null;
      const checksPageUrl = view.url;
      if (session.client.flavor === 'cloud') {
        const statuses = latestCloudStatuses(await cloudStatuses(session, prNumber));
        return { checks: statuses.map((status) => cloudCheck(status, checksPageUrl, session.remote)), checksPageUrl };
      }
      if (!view.headSha) return { checks: [], checksPageUrl };
      let builds: DataCenterBuildRaw[];
      try {
        const { data } = await session.client.requestOnSite<{ values?: DataCenterBuildRaw[] }>(
          `/rest/build-status/1.0/commits/${encodeURIComponent(view.headSha)}`, { limit: 100 },
        );
        builds = Array.isArray(data?.values) ? data.values : [];
      } catch (error) {
        if (!isNotFound(error)) throw error;
        builds = [];
      }
      return { checks: builds.map((build) => dataCenterCheck(build, checksPageUrl)), checksPageUrl };
    });
  },

  async fetchCheckLog(repoCwd: string, _prNumber: number, check: PRCheck, maxChars: number): Promise<string | null> {
    if (!check.id.startsWith(PIPELINE_ID_PREFIX)) return null;
    const buildNumber = Number(check.id.slice(PIPELINE_ID_PREFIX.length));
    // `Number('')` is 0, so an id with no digits is refused here too.
    if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0) return null;
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote || remote.flavor !== 'cloud') return null;
    return viaBitbucket(remote, 'pr_log', async (session) => {
      await ensureRepositoryVisible(session);
      // A pipeline answers to its build number as well as its uuid.
      let pipelineUuid: string;
      try {
        const { data } = await session.client.request<{ uuid?: unknown }>(`${session.repositoryRoute}/pipelines/${buildNumber}`);
        if (typeof data?.uuid !== 'string') return null;
        pipelineUuid = data.uuid;
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const pipelineRoute = `${session.repositoryRoute}/pipelines/${encodeURIComponent(pipelineUuid)}`;
      const steps = await session.client.paginate<PipelineStepRaw>(`${pipelineRoute}/steps`);
      const failed = steps.filter((step) => FAILED_STEP_RESULTS.has(String(step.state?.result?.name ?? '').toUpperCase()));
      const step = failed[failed.length - 1] ?? steps[steps.length - 1];
      if (!step?.uuid) return null;
      // The whole log is read and then cut to its tail, as GitLab's is: a log is
      // read only when an agent asks.
      const raw = await session.client.requestText(`${pipelineRoute}/steps/${encodeURIComponent(step.uuid)}/log`);
      if (raw === null) return null;
      return tailRawLog(raw, stripLogTimestamp, maxChars);
    });
  },

  async createPullRequest(repoCwd: string, input: PRCreateInput): Promise<PRCreated> {
    const remote = await primaryRemoteFor(repoCwd);
    if (!remote) throw new PRResolverUnavailableError('This repository has no Bitbucket remote.');
    return viaBitbucket(remote, 'pr_create', async (session) => {
      let created: { id?: unknown; links?: { html?: { href?: unknown }; self?: Array<{ href?: unknown }> } };
      try {
        if (session.client.flavor === 'cloud') {
          created = await session.client.send(`${session.repositoryRoute}/pullrequests`, {
            title: input.title,
            description: input.body,
            source: { branch: { name: input.head } },
            destination: { branch: { name: input.base } },
            draft: input.draft,
          });
        } else {
          const repository = { slug: remote.repo, project: { key: remote.owner } };
          created = await session.client.send(`${session.repositoryRoute}/pull-requests`, {
            title: input.title,
            description: input.body,
            fromRef: { id: `refs/heads/${input.head}`, repository },
            toRef: { id: `refs/heads/${input.base}`, repository },
            draft: input.draft,
          });
        }
      } catch (error) {
        // Bitbucket refused this pull request (one is open already, no commits
        // between the branches, a bad target): its text goes to the agent.
        if (error instanceof BitbucketHttpError && (error.status === 400 || error.status === 409 || error.status === 422)) {
          throw new PRCreateError(error.providerMessage ?? error.message);
        }
        throw error;
      }
      if (typeof created.id !== 'number') {
        throw new PRResolverTransientError(`${session.host} created the pull request but did not say which.`);
      }
      const href = session.client.flavor === 'cloud' ? created.links?.html?.href : created.links?.self?.[0]?.href;
      return { number: created.id, url: typeof href === 'string' ? href : pullRequestWebUrl(remote, created.id) };
    });
  },

  createBlockedReason: createBlockedReasonFor,
  signInMissingFor: signInMissingForUrl,
};
