import { describe, it, expect } from 'vitest';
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
});
