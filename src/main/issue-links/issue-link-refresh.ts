import type Database from 'better-sqlite3';
import type { IssueLookupResult } from '../boards/shared';
import { IssueLinkRepository } from '../db/repositories/issue-link-repository';
import { parseIssueLink, type IssueLinkServers, type ParsedIssueLink } from '../../shared/issue-links/issue-reference';
import { lookUpIssue } from './resolve-issue-link';
import { readyIssueLinkServers } from './issue-link-servers';

/** The most links one pass asks about, newest first. The rest wait for the next open. */
export const ISSUE_TITLE_REFRESH_LIMIT = 20;

/** Projects with a pass running, so a quick reopen does not start a second one. */
const refreshingProjects = new Set<string>();

/**
 * Per project, the urls a pass asked about this run that did not answer with a
 * title: not found, a tracker this app cannot read (no sign-in, no single-issue
 * read), or a link that no longer parses. Later passes skip them, so they do not
 * take every place in the limit ahead of older links that would answer. The
 * next app launch asks about them again.
 */
const unansweredUrls = new Map<string, Set<string>>();

export interface IssueTitleRefreshDependencies {
  lookUp?: (link: ParsedIssueLink) => Promise<IssueLookupResult>;
  /** The connected self-managed servers. Default: those with a saved sign-in, once the sign-ins are read. */
  servers?: IssueLinkServers;
}

/**
 * Fills in the titles of issue links saved without one (#1317): a link made
 * while the tracker could not be asked, or one seeded from an import. One pass
 * per project open, a switch back included, one lookup at a time, each url once.
 * A lookup that still cannot answer leaves the title empty until the next app
 * launch. Resolves with the board tasks whose links changed; never rejects, since `lookUpIssue` reports
 * and absorbs its own failures.
 */
export async function refreshIssueLinkTitles(
  projectId: string,
  database: Database.Database,
  dependencies: IssueTitleRefreshDependencies = {},
): Promise<string[]> {
  if (refreshingProjects.has(projectId)) return [];
  refreshingProjects.add(projectId);
  const lookUp = dependencies.lookUp ?? ((link: ParsedIssueLink) => lookUpIssue(link));
  const touchedTaskIds = new Set<string>();
  try {
    // Waits for the sign-ins, or a pass at launch would skip every self-managed link until the next launch.
    const servers = dependencies.servers ?? await readyIssueLinkServers();
    if (!database.open) return [];
    const repository = new IssueLinkRepository(database);
    const unanswered = unansweredUrls.get(projectId) ?? new Set<string>();
    unansweredUrls.set(projectId, unanswered);
    for (const untitled of repository.listUntitled(ISSUE_TITLE_REFRESH_LIMIT, unanswered)) {
      const parsed = parseIssueLink(untitled.url, servers, { pullRequests: true });
      if (!parsed) {
        unanswered.add(untitled.url);
        continue;
      }
      const lookup = await lookUp(parsed);
      if (lookup.status !== 'found') {
        unanswered.add(untitled.url);
        continue;
      }
      // The database may have closed while the lookup ran (a project delete); `open` says so.
      if (!database.open) break;
      for (const taskId of repository.setTitle(untitled.url, lookup.title)) touchedTaskIds.add(taskId);
    }
  } finally {
    refreshingProjects.delete(projectId);
  }
  return [...touchedTaskIds];
}
