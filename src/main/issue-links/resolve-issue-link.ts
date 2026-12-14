import {
  azureWorkItemFromRemote,
  githubIssueFromRemote,
  isSamePullRequest,
  ISSUE_REFERENCE_REFUSALS,
  parseIssueLink,
  parseIssueReference,
  toTaskIssueLink,
  type IssueLinkServers,
  type IssueTracker,
  type ParsedIssueLink,
} from '../../shared/issue-links/issue-reference';
import { readyIssueLinkServers } from './issue-link-servers';
import type { ExternalSource, IssueLinkRefusal, ResolveIssueLinkResult, TaskIssueLink } from '../../shared/types';
import type { BoardAdapter, IssueLookupResult } from '../boards/shared';
import { boardRegistry } from '../boards/board-registry';
import { readRemoteUrls } from '../git/git-remotes';
import { parseGitHubRemote } from '../pr/adapters/github/github-remote';
import { parseAzureRemote } from '../pr/adapters/azure-devops/azure-remote';
import { createChokepointReporter } from '../analytics/handled-report';

const issueLinkReporter = createChokepointReporter('issue_link');

/** The board adapter that reads each tracker's issues. */
const TRACKER_ADAPTER: Record<IssueTracker, ExternalSource> = {
  github: 'github_issues',
  azuredevops: 'azure_devops',
  jira: 'jira',
  linear: 'linear',
  gitlab: 'gitlab',
  trello: 'trello',
  bitbucket: 'bitbucket',
};

/** The English line for each refusal, the one an agent reads. */
export const ISSUE_LINK_REFUSAL_MESSAGES: Record<IssueLinkRefusal, string> = {
  ...ISSUE_REFERENCE_REFUSALS,
  'own-pull-request': 'That is this task\'s own pull request. It is on the card already; kangentic_link_pr refreshes it.',
  'no-remote': 'This project has no GitHub or Azure DevOps remote to resolve #number against. Paste the issue link instead.',
  'not-found': 'No such issue. Check the number or paste the issue link.',
};

/** The longest title a link stores: an issue title is one line, and a card shows less. */
export const ISSUE_LINK_TITLE_MAX_LENGTH = 500;

/**
 * Links as stored: each re-read from its own url, so the tracker, ids and
 * repository are the ones that url names. A url Kangentic cannot parse, or an
 * entry that is not a link at all, is dropped. The title is kept as sent, cut
 * to `ISSUE_LINK_TITLE_MAX_LENGTH`, since only a lookup could check it.
 * `servers` are the connected self-managed servers (`issueLinkServers`).
 */
export function canonicalIssueLinks(links: readonly unknown[], servers: IssueLinkServers): TaskIssueLink[] {
  const canonical: TaskIssueLink[] = [];
  for (const candidate of links) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const link = candidate as { url?: unknown; title?: unknown };
    if (typeof link.url !== 'string') continue;
    const parsed = parseIssueLink(link.url, servers, { pullRequests: true });
    if (!parsed) continue;
    const title = typeof link.title === 'string' && link.title.trim() !== '' ? link.title.slice(0, ISSUE_LINK_TITLE_MAX_LENGTH) : null;
    canonical.push(toTaskIssueLink(parsed, title));
  }
  return canonical;
}

/** The urls a remove names, keeping only strings: the list comes from the renderer. */
export function issueLinkRemovals(urls: unknown): string[] {
  return Array.isArray(urls) ? urls.filter((url): url is string => typeof url === 'string') : [];
}

function refused(refusal: IssueLinkRefusal): ResolveIssueLinkResult {
  return { ok: false, refusal, message: ISSUE_LINK_REFUSAL_MESSAGES[refusal] };
}

/** `#n` against the project's primary remote: a GitHub issue, or an Azure DevOps work item. */
async function shortReferenceLink(projectPath: string | null, issueNumber: string): Promise<ParsedIssueLink | null> {
  if (!projectPath) return null;
  const remoteUrls = await readRemoteUrls(projectPath);
  const primary = remoteUrls?.[0];
  if (!primary) return null;
  const github = parseGitHubRemote(primary);
  if (github) return githubIssueFromRemote(github, issueNumber);
  const azure = parseAzureRemote(primary);
  if (azure) return azureWorkItemFromRemote(azure, issueNumber);
  return null;
}

/** Looks one issue up. Anything that is not an answer about the issue counts as unavailable. */
export async function lookUpIssue(
  link: ParsedIssueLink,
  adapterFor: (source: ExternalSource) => BoardAdapter | undefined = (source) => boardRegistry.get(source),
): Promise<IssueLookupResult> {
  const adapter = adapterFor(TRACKER_ADAPTER[link.tracker]);
  if (!adapter?.getIssue) return { status: 'unavailable' };
  try {
    return await adapter.getIssue(link);
  } catch (error) {
    // The link is still kept, without a title; the report is for the read that failed in a way nobody classified.
    issueLinkReporter.report(error, { tags: { stage: 'lookup', tracker: link.tracker } });
    return { status: 'unavailable' };
  }
}

export interface ResolveIssueLinkDependencies {
  readRemoteLink?: (projectPath: string | null, issueNumber: string) => Promise<ParsedIssueLink | null>;
  lookUp?: (link: ParsedIssueLink) => Promise<IssueLookupResult>;
  /** The connected self-managed servers. Default: those with a saved sign-in, once the sign-ins are read. */
  servers?: IssueLinkServers;
}

export interface ResolveIssueLinkTask {
  /** The task's own pull request (`pr_url`): pasting it as a link is refused, since the card shows it already. */
  ownPullRequestUrl?: string | null;
}

/**
 * Turns what a person pasted, or an agent sent, into an issue link (#1317):
 * parse it, resolve `#n` against the project's remote, then look the issue up
 * for its title. A tracker that cannot be asked still links, with no title;
 * only a tracker that says the issue does not exist refuses. A pull request
 * links the same way (#1369), unless it is the task's own.
 */
export async function resolveIssueLink(
  text: string,
  projectPath: string | null,
  dependencies: ResolveIssueLinkDependencies = {},
  task: ResolveIssueLinkTask = {},
): Promise<ResolveIssueLinkResult> {
  const servers = dependencies.servers ?? await readyIssueLinkServers();
  const reference = parseIssueReference(text, servers);
  if (reference.kind === 'refused') return refused(reference.reason);
  if (reference.kind === 'url' && reference.pullRequest && isSamePullRequest(reference.url, task.ownPullRequestUrl, servers)) {
    return refused('own-pull-request');
  }

  let parsed: ParsedIssueLink;
  if (reference.kind === 'short') {
    const fromRemote = await (dependencies.readRemoteLink ?? shortReferenceLink)(projectPath, reference.number);
    if (!fromRemote) return refused('no-remote');
    parsed = fromRemote;
  } else {
    parsed = {
      tracker: reference.tracker,
      issueId: reference.issueId,
      displayId: reference.displayId,
      repository: reference.repository,
      url: reference.url,
      ...(reference.pullRequest ? { pullRequest: true } : {}),
    };
  }

  const lookup = await (dependencies.lookUp ?? ((link: ParsedIssueLink) => lookUpIssue(link)))(parsed);
  if (lookup.status === 'not-found') return refused('not-found');

  return { ok: true, link: toTaskIssueLink(parsed, lookup.status === 'found' ? lookup.title : null) };
}
