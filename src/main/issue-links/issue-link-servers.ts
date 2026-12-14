import type { IssueLinkServers } from '../../shared/issue-links/issue-reference';
import { connectedGitLabSites, warmGitLabCredentialCache } from '../boards/adapters/gitlab/credential-store';
import { createChokepointReporter } from '../analytics/handled-report';

const issueLinkServersReporter = createChokepointReporter('issue_link');

/**
 * The self-managed servers an issue link may live on: those with a saved
 * sign-in, as of the last read of the sign-ins. Main reads them at boot, and a
 * save adds its server at once. Until the boot read finishes this is empty, so
 * a synchronous caller (search output, a prompt's issue) reads a self-managed
 * merge request as an issue for that moment. A caller that can wait, or that
 * stores links, uses `readyIssueLinkServers`.
 */
export function issueLinkServers(): IssueLinkServers {
  return { gitlab: connectedGitLabSites() };
}

/**
 * `issueLinkServers` once the sign-ins have been read, for a caller that may
 * run before the boot read finishes (a project opened at launch). A read that
 * fails leaves the servers already known.
 */
export async function readyIssueLinkServers(): Promise<IssueLinkServers> {
  try {
    await warmGitLabCredentialCache();
  } catch (error) {
    issueLinkServersReporter.report(error, { tags: { stage: 'servers_warm' } });
  }
  return issueLinkServers();
}
