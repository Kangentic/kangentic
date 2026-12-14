import type {
  BitbucketAuthStatus,
  ExternalSource,
  ImportCheckCliResult,
  ImportFetchInput,
  ImportFetchResult,
} from '../../../../shared/types';
import { RefusalError, SignInRefusedError } from '../../../../shared/error-reporting/refusal';
import type { ParsedIssueLink } from '../../../../shared/issue-links/issue-reference';
import { englishText } from '../../../../shared/i18n/english';
import { translateText } from '../../../i18n/main-i18n';
import { notConnectedMessage, rejectedTokenMessage } from '../../shared/connect-messages';
import { isNoAnswerStatus, networkCode } from '../../shared/network-error';
import {
  type AdapterStatus,
  type BoardAdapter,
  type DownloadedAttachment,
  type IssueLookupResult,
  type PrerequisiteResult,
  DOWNLOAD_CONCURRENCY,
  downloadFile,
  extractInlineImageUrls,
  isSignInRenewalDue,
  mediaTypeFromFilename,
  prerequisiteToCheckCli,
  registerSourceUrlParser,
} from '../../shared';
import { BitbucketHttpError, isAuthRefusal } from './bitbucket-error';
import { BitbucketClient } from './client';
import { BITBUCKET_CLOUD_MAX_PAGE, BITBUCKET_CLOUD_SITE, BITBUCKET_DATA_CENTER_MAX_PAGE } from './constants';
import {
  credentialForUrl,
  loadBitbucketCredentials,
  saveBitbucketCredential,
  type BitbucketCredential,
} from './credential-store';
import { freshBitbucketCredential } from './fresh-credential';
import { probeBitbucketServer } from './instance';
import {
  bitbucketExternalId,
  mapBitbucketPullRequest,
  summarizeCloudPullRequest,
  summarizeDataCenterPullRequest,
  type BitbucketCloudPullRequestListRaw,
  type BitbucketDataCenterPullRequestListRaw,
  type BitbucketPullRequestSummary,
} from './mapper';
import {
  buildBitbucketLabel,
  decodeBitbucketRepository,
  hostOf,
  isBitbucketCloud,
  isBitbucketRepository,
  parseBitbucketUrl,
  repositoryRouteOf,
  repositoryWebUrlOf,
  serverLabel,
  type BitbucketSourceRef,
} from './url-parser';

registerSourceUrlParser('bitbucket', { parse: parseBitbucketUrl, buildLabel: buildBitbucketLabel });

/** The line every surface shows when Bitbucket refuses the saved sign-in and sends no text of its own. */
const BITBUCKET_REJECTED_SAVED_TOKEN = rejectedTokenMessage('Bitbucket');

export interface BitbucketAdapterDependencies {
  loadCredentials: () => Promise<Record<string, BitbucketCredential>>;
  saveCredential: (credential: BitbucketCredential) => Promise<void>;
  fetchImpl: typeof fetch;
}

/**
 * The refusal a Bitbucket error becomes on a surface that shows one line:
 * Bitbucket's own text when it sent one. A 401 is the saved sign-in being
 * refused, which the class tells Add Source so it can offer Connect again.
 */
function refusalFrom(error: unknown): unknown {
  if (!(error instanceof BitbucketHttpError)) return error;
  if (error.status === 401) return new SignInRefusedError(error.providerMessage ?? englishText(BITBUCKET_REJECTED_SAVED_TOKEN));
  return new RefusalError(error.providerMessage ?? error.message);
}

/**
 * Board adapter for Bitbucket Cloud and Bitbucket Data Center. A source is one
 * repository, and it lists that repository's open pull requests: Bitbucket has
 * no issue tracker left to import from. Sign-ins are per server
 * (`credential-store.ts`), and the pull request connector
 * (`pr/adapters/bitbucket/`) reads with the same ones. Import is one-shot and
 * read-only: nothing is ever written back to Bitbucket.
 */
export class BitbucketAdapter implements BoardAdapter {
  readonly id: ExternalSource = 'bitbucket';
  readonly displayName = 'Bitbucket';
  readonly icon = 'git-pull-request';
  readonly status: AdapterStatus = 'stable';
  readonly workItemTypeIsItemType = false;

  private readonly dependencies: BitbucketAdapterDependencies;

  constructor(dependencies?: Partial<BitbucketAdapterDependencies>) {
    this.dependencies = {
      loadCredentials: dependencies?.loadCredentials ?? loadBitbucketCredentials,
      saveCredential: dependencies?.saveCredential ?? saveBitbucketCredential,
      fetchImpl: dependencies?.fetchImpl ?? fetch,
    };
  }

  // --- Sign-in ---------------------------------------------------------------

  /**
   * Whether a sign-in is saved for the server `target` names (a pasted link or a
   * saved repository). A server Kangentic has no sign-in for is asked whether it
   * runs Bitbucket first: one that does not is refused here, with the line the
   * Add Source popover shows, rather than opening Connect for it. The pasted
   * link alone decides Cloud or Data Center.
   */
  async getAuthStatus(target?: string): Promise<BitbucketAuthStatus> {
    const credentials = await this.dependencies.loadCredentials();
    if (target === undefined || target.trim().length === 0) {
      return Object.keys(credentials).length > 0 ? { connected: true } : { connected: false, reason: 'none' };
    }

    const ref = decodeBitbucketRepository(isBitbucketRepository(target) ? target : parseBitbucketUrl(target).repository);
    const credential = credentialForUrl(credentials, repositoryWebUrlOf(ref));
    if (credential) {
      return {
        connected: true,
        site: credential.site,
        deployment: isBitbucketCloud(credential.site) ? 'cloud' : 'datacenter',
        account: credential.account,
        prefill: { site: serverLabel(credential.site), ...(credential.email ? { email: credential.email } : {}) },
      };
    }

    const probe = await probeBitbucketServer(ref.base, this.dependencies.fetchImpl);
    if (probe.kind === 'not-bitbucket') throw new RefusalError(`${hostOf(ref.base)} is not a Bitbucket server.`);
    if (probe.kind === 'unreachable') throw new RefusalError(`Couldn't reach ${hostOf(ref.base)}.`);
    return {
      connected: false,
      reason: 'none',
      site: probe.base,
      deployment: probe.kind === 'cloud' ? 'cloud' : 'datacenter',
      prefill: { site: serverLabel(probe.base) },
    };
  }

  async checkPrerequisites(repository?: string): Promise<PrerequisiteResult> {
    const credentials = await this.dependencies.loadCredentials();
    if (!repository) {
      return Object.keys(credentials).length > 0
        ? { cliOk: true, authOk: true }
        : { cliOk: true, authOk: false, message: translateText(notConnectedMessage('Bitbucket')) };
    }
    const ref = decodeBitbucketRepository(repository);
    const credential = credentialForUrl(credentials, repositoryWebUrlOf(ref));
    if (!credential) return { cliOk: true, authOk: false, message: translateText(notConnectedMessage(serverLabel(ref.base))) };
    try {
      await (await this.clientFor(credential)).currentUser();
      return { cliOk: true, authOk: true };
    } catch (error) { // report-ok: a refused sign-in is the answer the Import dialog shows; any other failure is left to the fetch that follows, which reports it
      if (isAuthRefusal(error)) {
        return { cliOk: true, authOk: false, message: error.providerMessage ?? translateText(BITBUCKET_REJECTED_SAVED_TOKEN) };
      }
      return { cliOk: true, authOk: true };
    }
  }

  async checkCli(repository?: string): Promise<ImportCheckCliResult> {
    return prerequisiteToCheckCli(await this.checkPrerequisites(repository));
  }

  /**
   * Renew every saved browser sign-in that is due, so one nobody imports from
   * does not go stale. A token and a recent sign-in are left alone. A renewal
   * Bitbucket refuses changes nothing here: the next Import shows it and offers
   * Connect. Every server is tried before a failure nobody expected is thrown.
   */
  async keepSignInAlive(now: number = Date.now()): Promise<void> {
    const credentials = await this.dependencies.loadCredentials();
    let unexpected: unknown;
    for (const credential of Object.values(credentials)) {
      if (credential.method !== 'oauth' || !isSignInRenewalDue(credential.savedAt, now)) continue;
      try {
        await freshBitbucketCredential(
          credential,
          { fetchImpl: this.dependencies.fetchImpl, save: this.dependencies.saveCredential, now: () => now },
          { force: true },
        );
      } catch (error) { // report-ok: a refused sign-in or an outage is the next Import's to show; anything else is thrown below, once every server was tried
        if (error instanceof BitbucketHttpError) continue;
        unexpected ??= error;
      }
    }
    if (unexpected !== undefined) throw unexpected;
  }

  private async clientFor(credential: BitbucketCredential): Promise<BitbucketClient> {
    const current = await freshBitbucketCredential(credential, { fetchImpl: this.dependencies.fetchImpl, save: this.dependencies.saveCredential });
    return new BitbucketClient(current, this.dependencies.fetchImpl);
  }

  private async credentialFor(ref: BitbucketSourceRef): Promise<BitbucketCredential> {
    const credentials = await this.dependencies.loadCredentials();
    const credential = credentials[ref.base] ?? credentialForUrl(credentials, repositoryWebUrlOf(ref));
    if (!credential) throw new RefusalError(englishText(notConnectedMessage(serverLabel(ref.base))));
    return credential;
  }

  // --- Sources ---------------------------------------------------------------

  /** Check a pasted repository against Bitbucket and name it. Each refusal is the popover's error line. */
  async prepareSource(repository: string): Promise<{ label: string; repository: string; host?: string }> {
    const ref = decodeBitbucketRepository(repository);
    const credential = await this.credentialFor(ref);
    try {
      // Inside the try: a renewal Bitbucket refuses is a refused sign-in too.
      const client = await this.clientFor(credential);
      await client.request<unknown>(repositoryRouteOf(ref));
    } catch (error) {
      if (error instanceof BitbucketHttpError && error.status === 404) {
        throw new RefusalError(`No repository ${ref.owner}/${ref.repo} that this account can open.`);
      }
      throw refusalFrom(error);
    }
    return {
      label: `${ref.owner}/${ref.repo}`,
      repository,
      host: isBitbucketCloud(ref.base) ? undefined : serverLabel(ref.base),
    };
  }

  // --- Fetching --------------------------------------------------------------

  /** One page of the repository's open pull requests, newest change first. */
  async fetch(
    input: ImportFetchInput,
    findAlreadyImported: (source: ExternalSource, externalIds: string[]) => Set<string>,
  ): Promise<ImportFetchResult> {
    const ref = decodeBitbucketRepository(input.repository);
    const credential = await this.credentialFor(ref);
    try {
      const client = await this.clientFor(credential);
      const page = await this.pullRequestsPage(client, ref, input.page, input.perPage);
      const alreadyImported = findAlreadyImported(
        'bitbucket',
        page.pullRequests.map((pullRequest) => bitbucketExternalId(ref.base, ref.owner, ref.repo, pullRequest.id)),
      );
      const issues = page.pullRequests.map((pullRequest) => mapBitbucketPullRequest(pullRequest, {
        base: ref.base, owner: ref.owner, repo: ref.repo, alreadyImported,
      }));
      return { issues, totalCount: issues.length, hasNextPage: page.hasNextPage };
    } catch (error) {
      throw refusalFrom(error);
    }
  }

  private async pullRequestsPage(
    client: BitbucketClient,
    ref: BitbucketSourceRef,
    page: number,
    perPage: number,
  ): Promise<{ pullRequests: BitbucketPullRequestSummary[]; hasNextPage: boolean }> {
    const route = repositoryRouteOf(ref);
    const webUrl = repositoryWebUrlOf(ref);
    if (client.flavor === 'cloud') {
      const pageLength = Math.min(Math.max(1, perPage), BITBUCKET_CLOUD_MAX_PAGE);
      const { data } = await client.request<{ values?: BitbucketCloudPullRequestListRaw[]; next?: string }>(`${route}/pullrequests`, {
        state: 'OPEN', sort: '-updated_on', pagelen: pageLength, page,
      });
      if (!data || !Array.isArray(data.values)) throw new RefusalError(`${client.hostLabel} did not answer like Bitbucket.`);
      return { pullRequests: data.values.map((raw) => summarizeCloudPullRequest(raw, webUrl)), hasNextPage: typeof data.next === 'string' };
    }
    // Data Center may serve fewer than `limit` per page (its own `page.max`
    // setting), so a page is filled by following `nextPageStart` until it holds
    // `limit` or the list ends. Page N then always starts at (N - 1) * limit, and
    // no pull request falls between two pages.
    const limit = Math.min(Math.max(1, perPage), BITBUCKET_DATA_CENTER_MAX_PAGE);
    const pullRequests: BitbucketPullRequestSummary[] = [];
    let start = (Math.max(1, page) - 1) * limit;
    let isLastPage = false;
    while (pullRequests.length < limit && !isLastPage) {
      const { data } = await client.request<{
        values?: BitbucketDataCenterPullRequestListRaw[];
        isLastPage?: boolean;
        nextPageStart?: number;
      }>(`${route}/pull-requests`, { state: 'OPEN', order: 'NEWEST', limit: limit - pullRequests.length, start });
      if (!data || !Array.isArray(data.values)) throw new RefusalError(`${client.hostLabel} did not answer like Bitbucket.`);
      pullRequests.push(...data.values.map((raw) => summarizeDataCenterPullRequest(raw, webUrl)));
      const nextStart = data.nextPageStart;
      isLastPage = data.isLastPage !== false || typeof nextStart !== 'number' || nextStart <= start || data.values.length === 0;
      if (!isLastPage && typeof nextStart === 'number') start = nextStart;
    }
    return { pullRequests, hasNextPage: !isLastPage };
  }

  // --- Issue links -----------------------------------------------------------

  /**
   * Reads the title of a pull request linked as an issue (#1369), with the
   * sign-in saved for bitbucket.org. The link parser reads Cloud links only, and
   * Bitbucket has no issues to read.
   */
  async getIssue(link: ParsedIssueLink): Promise<IssueLookupResult> {
    if (link.tracker !== 'bitbucket' || !link.pullRequest || !link.repository) return { status: 'unavailable' };
    const [owner, repo] = link.repository.split('/');
    if (!owner || !repo) return { status: 'unavailable' };
    const credential = credentialForUrl(await this.dependencies.loadCredentials(), link.url);
    if (!credential) return { status: 'unavailable' };
    const route = `${repositoryRouteOf({ base: BITBUCKET_CLOUD_SITE, owner, repo })}/pullrequests/${encodeURIComponent(link.issueId)}`;
    try {
      const client = await this.clientFor(credential);
      const { data } = await client.request<{ title?: unknown } | null>(route);
      const title = data?.title;
      return typeof title === 'string' && title.trim().length > 0 ? { status: 'found', title } : { status: 'unavailable' };
    } catch (error) {
      // A refused or lapsed sign-in, a rate limit, a server that is down or sent a
      // page that is not JSON, or no network: none says anything about the pull request.
      if (error instanceof BitbucketHttpError && error.status === 404) return { status: 'not-found' };
      if (error instanceof BitbucketHttpError && isNoAnswerStatus(error.status)) return { status: 'unavailable' };
      if (error instanceof RefusalError || networkCode(error) !== undefined) return { status: 'unavailable' };
      throw error;
    }
  }

  // --- Import ----------------------------------------------------------------

  /** Download the images in an imported pull request's description, as every provider does, with no sign-in. */
  async downloadImages(markdownBody: string): Promise<{ attachments: DownloadedAttachment[]; skippedCount: number }> {
    const refs = extractInlineImageUrls(markdownBody);
    const attachments: DownloadedAttachment[] = [];
    let skippedCount = 0;
    for (let batchStart = 0; batchStart < refs.length; batchStart += DOWNLOAD_CONCURRENCY) {
      const batch = refs.slice(batchStart, batchStart + DOWNLOAD_CONCURRENCY);
      const results = await Promise.all(batch.map((ref) => downloadFile(ref.url, ref.filename)));
      batch.forEach((ref, index) => {
        const downloaded = results[index];
        if (downloaded) attachments.push({ ...downloaded, mediaType: mediaTypeFromFilename(ref.filename) });
        else skippedCount++;
      });
    }
    return { attachments, skippedCount };
  }
}
