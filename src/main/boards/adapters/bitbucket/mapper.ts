import type { ExternalIssue } from '../../../../shared/types';
import { extractInlineImageUrls } from '../../shared/mapping';
import { serverLabel } from './url-parser';

/**
 * Pull requests as the import lists them, Cloud's and Data Center's fields
 * alike. Bitbucket has no issue tracker left (Cloud removed its issues in
 * August 2026, and Data Center never had one), so a Bitbucket source lists the
 * repository's open pull requests. Each becomes a backlog item whose link is
 * the pull request, and a task promoted from it is linked to that pull request.
 */

/** One Cloud pull request, as `/repositories/<ws>/<repo>/pullrequests` lists it. */
export interface BitbucketCloudPullRequestListRaw {
  id: number;
  title: string;
  description?: string | null;
  state: string;
  draft?: boolean;
  author?: { display_name?: string; nickname?: string } | null;
  source?: { branch?: { name?: string } | null } | null;
  destination?: { branch?: { name?: string } | null } | null;
  links?: { html?: { href?: string } | null } | null;
  created_on: string;
  updated_on: string;
}

/** One Data Center pull request, as `/projects/<KEY>/repos/<repo>/pull-requests` lists it. */
export interface BitbucketDataCenterPullRequestListRaw {
  id: number;
  title: string;
  description?: string | null;
  state: string;
  draft?: boolean;
  author?: { user?: { displayName?: string; name?: string } | null } | null;
  fromRef?: { displayId?: string } | null;
  toRef?: { displayId?: string } | null;
  links?: { self?: Array<{ href?: string }> | null } | null;
  /** Epoch milliseconds. */
  createdDate: number;
  updatedDate: number;
}

/** One pull request in the shape the mapper reads, whichever host it came from. */
export interface BitbucketPullRequestSummary {
  id: number;
  title: string;
  description: string;
  draft: boolean;
  author: string | null;
  sourceBranch: string;
  destinationBranch: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export function summarizeCloudPullRequest(raw: BitbucketCloudPullRequestListRaw, repositoryWebUrl: string): BitbucketPullRequestSummary {
  return {
    id: raw.id,
    title: raw.title,
    description: raw.description ?? '',
    draft: raw.draft === true,
    author: raw.author?.display_name ?? raw.author?.nickname ?? null,
    sourceBranch: raw.source?.branch?.name ?? '',
    destinationBranch: raw.destination?.branch?.name ?? '',
    url: raw.links?.html?.href ?? `${repositoryWebUrl}/pull-requests/${raw.id}`,
    createdAt: raw.created_on,
    updatedAt: raw.updated_on,
  };
}

export function summarizeDataCenterPullRequest(raw: BitbucketDataCenterPullRequestListRaw, repositoryWebUrl: string): BitbucketPullRequestSummary {
  return {
    id: raw.id,
    title: raw.title,
    description: raw.description ?? '',
    draft: raw.draft === true,
    author: raw.author?.user?.displayName ?? raw.author?.user?.name ?? null,
    sourceBranch: raw.fromRef?.displayId ?? '',
    destinationBranch: raw.toRef?.displayId ?? '',
    url: raw.links?.self?.[0]?.href ?? `${repositoryWebUrl}/pull-requests/${raw.id}`,
    createdAt: new Date(raw.createdDate).toISOString(),
    updatedAt: new Date(raw.updatedDate).toISOString(),
  };
}

/**
 * The id a pull request is stored under: the server, the repository and the
 * pull request's number, which is unique only within its repository.
 */
export function bitbucketExternalId(base: string, owner: string, repo: string, id: number): string {
  return `${serverLabel(base)}:${owner}/${repo}#${id}`;
}

/** The section of Bitbucket fields with no Kangentic home, after the body. */
export function bitbucketSection(pullRequest: BitbucketPullRequestSummary): string {
  const lines: string[] = [];
  if (pullRequest.sourceBranch && pullRequest.destinationBranch) {
    lines.push(`- **Branch**: ${pullRequest.sourceBranch} into ${pullRequest.destinationBranch}`);
  }
  if (pullRequest.author) lines.push(`- **Author**: ${pullRequest.author}`);
  if (pullRequest.draft) lines.push('- **Draft**: yes');
  return lines.length > 0 ? `## Bitbucket\n\n${lines.join('\n')}` : '';
}

export interface BitbucketMapContext {
  base: string;
  owner: string;
  repo: string;
  alreadyImported: Set<string>;
}

export function mapBitbucketPullRequest(pullRequest: BitbucketPullRequestSummary, context: BitbucketMapContext): ExternalIssue {
  const externalId = bitbucketExternalId(context.base, context.owner, context.repo, pullRequest.id);
  const body = [pullRequest.description.trim(), bitbucketSection(pullRequest)].filter((part) => part.length > 0).join('\n\n');
  return {
    externalId,
    externalSource: 'bitbucket',
    externalUrl: pullRequest.url,
    title: pullRequest.title,
    body,
    labels: [],
    assignee: pullRequest.author,
    state: pullRequest.draft ? 'Draft' : 'Open',
    stateCategory: 'open',
    workItemType: 'Pull request',
    displayId: `#${pullRequest.id}`,
    createdAt: pullRequest.createdAt,
    updatedAt: pullRequest.updatedAt,
    alreadyImported: context.alreadyImported.has(externalId),
    attachmentCount: extractInlineImageUrls(body).length,
  };
}
