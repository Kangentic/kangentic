/**
 * The language of a board's "Not connected to X." line.
 *
 * Import Tasks shows an adapter's `checkPrerequisites` message to the user, so it
 * is in the UI language. The refusal the same adapter throws when a call needs the
 * sign-in is matched and logged as English text (the Add Source popover, MCP), so
 * it stays English. Both come from one descriptor in `connect-messages.ts`, so a
 * reader that moved to the other translator would pass in English and break only
 * in a translated session. Under a pseudo language (`helpers/pseudo-locale.ts`)
 * the two differ by the marker.
 *
 * Covered: Jira, GitLab, Linear (status only, its refusal sits in a private
 * credential path). Bitbucket reads the same descriptors through the same two calls.
 *
 * Red-green: resolve the status through `englishText`, or a refusal through
 * `translateText`, in an adapter and its row fails.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JiraAdapter } from '../../src/main/boards/adapters/jira/adapter';
import { encodeJiraRepository } from '../../src/main/boards/adapters/jira/url-parser';
import { GitLabAdapter } from '../../src/main/boards/adapters/gitlab/adapter';
import { encodeGitLabRepository } from '../../src/main/boards/adapters/gitlab/url-parser';
import { LinearAdapter } from '../../src/main/boards/adapters/linear/adapter';
import type { LinearClient } from '../../src/main/boards/adapters/linear/client';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

beforeEach(async () => {
  await activatePseudoLocale();
});

afterEach(() => {
  restoreEnglishLocale();
});

async function refusalOf(attempt: () => Promise<unknown>): Promise<RefusalError> {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof RefusalError) return error;
    throw error;
  }
  throw new Error('The call was expected to refuse and did not');
}

const noCredentials = async (): Promise<Record<string, never>> => ({});

interface AdapterCase {
  name: string;
  status: () => Promise<string | undefined>;
  refusal: (() => Promise<RefusalError>) | null;
}

function jiraCase(): AdapterCase {
  const adapter = new JiraAdapter({ loadCredentials: noCredentials });
  const repository = encodeJiraRepository({ site: 'https://acme.example.com', kind: 'project', value: 'KAN' });
  return {
    name: 'Jira',
    status: async () => (await adapter.checkPrerequisites(repository)).message,
    refusal: () => refusalOf(() => adapter.prepareSource(repository)),
  };
}

function gitlabCase(): AdapterCase {
  const adapter = new GitLabAdapter({ loadCredentials: noCredentials });
  const repository = encodeGitLabRepository({ base: 'https://gitlab.example.com', path: 'team/app' });
  return {
    name: 'GitLab',
    status: async () => (await adapter.checkPrerequisites(repository)).message,
    refusal: () => refusalOf(() => adapter.prepareSource(repository)),
  };
}

function linearCase(): AdapterCase {
  const client = { hasCredential: async () => false } as unknown as LinearClient;
  const adapter = new LinearAdapter(client);
  return {
    name: 'Linear',
    status: async () => (await adapter.checkPrerequisites()).message,
    refusal: null,
  };
}

describe('an adapter with no saved sign-in', () => {
  for (const build of [jiraCase, gitlabCase, linearCase]) {
    const adapterCase = build();

    it(`${adapterCase.name} says it in the UI language and refuses in English`, async () => {
      const status = await adapterCase.status();
      expect(status).toBeDefined();
      expect(status?.startsWith(`${PSEUDO_MARKER}Not connected to `)).toBe(true);

      if (adapterCase.refusal === null) return;
      const refusal = await adapterCase.refusal();
      expect(refusal.message.startsWith('Not connected to ')).toBe(true);
      expect(refusal.message).not.toContain(PSEUDO_MARKER);
      // The same sentence, for the same service name, apart from the language.
      expect(status).toBe(`${PSEUDO_MARKER}${refusal.message}`);
    });
  }
});
