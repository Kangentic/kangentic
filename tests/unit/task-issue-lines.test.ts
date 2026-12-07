import { describe, it, expect, vi } from 'vitest';

const SELF_MANAGED_SERVERS = vi.hoisted(() => ({ gitlab: new Set(['https://corp.example.com/gitlab']) }));
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: async () => SELF_MANAGED_SERVERS,
  issueLinkServers: () => SELF_MANAGED_SERVERS,
}));

import { taskIssueLines } from '../../src/main/agent/commands/search-commands';
import type { TaskIssueLink } from '../../src/shared/types';

function makeLink(overrides: Partial<TaskIssueLink> = {}): TaskIssueLink {
  return {
    url: 'https://github.com/owner/repo/issues/1089',
    tracker: 'github',
    issue_id: '1089',
    display_id: '#1089',
    repository: 'owner/repo',
    title: 'Fix the thing',
    ...overrides,
  } as TaskIssueLink;
}

// The /pull-request skill reads this section to write its `Fixes #n` lines, so
// the id and url must lead each row.
describe('taskIssueLines', () => {
  it('returns nothing for a task with no issue links', () => {
    expect(taskIssueLines({ issue_links: [] })).toEqual([]);
  });

  it('returns nothing when the task carries no issue_links at all', () => {
    expect(taskIssueLines({} as { issue_links: TaskIssueLink[] })).toEqual([]);
  });

  it('lists each link as id, url and, when it has one, the title in parentheses', () => {
    const lines = taskIssueLines({
      issue_links: [
        makeLink(),
        makeLink({ url: 'https://example.test/browse/ENG-12', display_id: 'ENG-12', issue_id: 'ENG-12', title: null }),
      ],
    });
    expect(lines).toEqual([
      '  Issues:',
      '    #1089 https://github.com/owner/repo/issues/1089 (Fix the thing)',
      '    ENG-12 https://example.test/browse/ENG-12',
    ]);
  });

  // /pull-request writes `Fixes #n` for each row; a pull request linked as an
  // issue (#1369) must be told apart, or its PR would close another repo's PR.
  it('marks a pull request link, so /pull-request writes no closing keyword for it', () => {
    const lines = taskIssueLines({
      issue_links: [makeLink({
        url: 'https://github.com/microsoft/winget-pkgs/pull/474339', issue_id: '474339', display_id: '#474339',
        repository: 'microsoft/winget-pkgs', title: 'New package',
      })],
    });
    expect(lines[1]).toBe('    #474339 https://github.com/microsoft/winget-pkgs/pull/474339 (New package) [pull request]');
  });

  it('marks a merge request on a connected self-managed GitLab, and not an issue beside it', () => {
    const base = { tracker: 'gitlab', repository: 'group/project', title: null } as const;
    const lines = taskIssueLines({
      issue_links: [
        makeLink({ ...base, url: 'https://corp.example.com/gitlab/group/project/-/merge_requests/7', issue_id: '7', display_id: '!7' }),
        makeLink({ ...base, url: 'https://corp.example.com/gitlab/group/project/-/issues/3', issue_id: '3', display_id: '#3' }),
      ],
    });
    expect(lines).toEqual([
      '  Issues:',
      '    !7 https://corp.example.com/gitlab/group/project/-/merge_requests/7 [pull request]',
      '    #3 https://corp.example.com/gitlab/group/project/-/issues/3',
    ]);
  });
});
