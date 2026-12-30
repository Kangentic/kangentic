/**
 * handleLinkIssue (kangentic_link_issue), run against a real per-project
 * database. Only `resolveIssueLink` is mocked: it reads git remotes and asks a
 * tracker, and each test decides what it answers (and, for the races, what
 * happens to the database while the answer is pending).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TaskIssueLink } from '../../src/shared/types';
import type { CommandContext } from '../../src/main/agent/commands/types';
import { openTestDatabase } from './helpers/test-database';

const { mockResolveIssueLink } = vi.hoisted(() => ({ mockResolveIssueLink: vi.fn() }));

vi.mock('../../src/main/issue-links/resolve-issue-link', () => ({
  resolveIssueLink: mockResolveIssueLink,
}));

const SELF_MANAGED_SERVERS = vi.hoisted(() => ({ gitlab: new Set(['https://corp.example.com/gitlab']) }));
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: async () => SELF_MANAGED_SERVERS,
  issueLinkServers: () => SELF_MANAGED_SERVERS,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { IssueLinkRepository } = await import('../../src/main/db/repositories/issue-link-repository');
const { handleLinkIssue } = await import('../../src/main/agent/commands/task-commands');

const WEB_URL = 'https://github.com/acme/web/issues/12';
const API_URL = 'https://github.com/acme/api/issues/12';

function issueLink(url: string, displayId: string, repository: string, title: string | null = null): TaskIssueLink {
  return {
    url, tracker: 'github', issue_id: displayId.replace('#', ''), display_id: displayId, repository, title,
  };
}

const webIssue = issueLink(WEB_URL, '#12', 'acme/web', 'Crash on save');
const apiIssue = issueLink(API_URL, '#12', 'acme/api');

function freshProject() {
  const database = openTestDatabase();
  runProjectMigrations(database);
  const todo = new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'todo')!;
  const tasks = new TaskRepository(database);
  const links = new IssueLinkRepository(database);
  const task = tasks.create({ title: 'Fix the crash', description: '', swimlane_id: todo.id });
  const onTaskUpdated = vi.fn();
  const context = {
    projectId: 'link-issue-project',
    getProjectDb: () => database,
    getProjectPath: () => '/project',
    onTaskUpdated,
  } as unknown as CommandContext;
  const linksOf = () => links.list({ taskId: task.id }).map((link) => link.url).sort();
  return { database, tasks, links, task, context, onTaskUpdated, linksOf };
}

beforeEach(() => {
  mockResolveIssueLink.mockReset();
});

describe('handleLinkIssue: adding a link', () => {
  it('adds the resolved link, then answers "already linked" and adds nothing the second time', async () => {
    const { task, context, onTaskUpdated, linksOf } = freshProject();
    mockResolveIssueLink.mockResolvedValue({ ok: true, link: webIssue });

    const first = await handleLinkIssue({ taskId: task.id, issue: WEB_URL }, context);
    expect(first.success).toBe(true);
    expect(first.message).toContain('Linked #12');
    expect(linksOf()).toEqual([WEB_URL]);
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);

    const second = await handleLinkIssue({ taskId: task.id, issue: WEB_URL }, context);
    expect(second.success).toBe(true);
    expect(second.message).toContain('already linked');
    expect(linksOf()).toEqual([WEB_URL]);
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
  });

  it('returns the resolver\'s message when the resolve is refused, and links nothing', async () => {
    const { task, context, onTaskUpdated, linksOf } = freshProject();
    mockResolveIssueLink.mockResolvedValue({ ok: false, refusal: 'not-found', message: 'No such issue. Check the number.' });

    const result = await handleLinkIssue({ taskId: task.id, issue: '#99999' }, context);

    expect(result).toEqual({ success: false, error: 'No such issue. Check the number.' });
    expect(linksOf()).toEqual([]);
    expect(onTaskUpdated).not.toHaveBeenCalled();
  });

  it('answers "already linked" for a link someone else added while the resolve was pending', async () => {
    const { task, context, onTaskUpdated, links, linksOf } = freshProject();
    mockResolveIssueLink.mockImplementation(async () => {
      links.add({ taskId: task.id }, [webIssue]);
      return { ok: true, link: webIssue };
    });

    const result = await handleLinkIssue({ taskId: task.id, issue: WEB_URL }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('already linked');
    expect(linksOf()).toEqual([WEB_URL]);
    expect(onTaskUpdated).not.toHaveBeenCalled();
  });

  it('hands the resolver the task own PR, so a link to it is refused, and links another PR (#1369)', async () => {
    const { task, tasks, context, linksOf } = freshProject();
    const ownPr = 'https://github.com/acme/web/pull/40';
    tasks.update({ id: task.id, pr_url: ownPr, pr_number: 40 });
    const winget = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    mockResolveIssueLink.mockResolvedValue({ ok: true, link: issueLink(winget, '#474339', 'microsoft/winget-pkgs', 'New package') });

    const result = await handleLinkIssue({ taskId: task.id, issue: winget }, context);

    expect(mockResolveIssueLink).toHaveBeenCalledWith(winget, '/project', {}, { ownPullRequestUrl: ownPr });
    expect(result.success).toBe(true);
    expect(linksOf()).toEqual([winget]);
  });

  it('removes a pull request link by its url, in any spelling the host gives it', async () => {
    const { task, links, context, linksOf } = freshProject();
    const winget = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    links.add({ taskId: task.id }, [issueLink(winget, '#474339', 'microsoft/winget-pkgs')]);

    const result = await handleLinkIssue({ taskId: task.id, issue: `${winget}/files`, remove: true }, context);

    expect(result.success).toBe(true);
    expect(linksOf()).toEqual([]);
  });

  it('fails, and announces no update, when the task is deleted while the resolve was pending', async () => {
    const { task, tasks, context, onTaskUpdated } = freshProject();
    mockResolveIssueLink.mockImplementation(async () => {
      tasks.delete(task.id);
      return { ok: true, link: webIssue };
    });

    const result = await handleLinkIssue({ taskId: task.id, issue: WEB_URL }, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('deleted');
    expect(onTaskUpdated).not.toHaveBeenCalled();
  });
});

describe('handleLinkIssue: an Azure DevOps work item under its project name and its GUID', () => {
  const workItem = (project: string): TaskIssueLink => ({
    url: `https://dev.azure.com/acme/${project}/_workitems/edit/42`,
    tracker: 'azuredevops', issue_id: '42', display_id: '#42', repository: `acme/${project}`, title: 'Fix the login',
  });
  const byName = workItem('web');
  const byGuid = workItem('11111111-2222-3333-4444-555555555555');

  it('answers "already linked" for the other url, and removes it by either', async () => {
    const { task, links, context, onTaskUpdated, linksOf } = freshProject();
    links.add({ taskId: task.id }, [byName]);
    mockResolveIssueLink.mockResolvedValue({ ok: true, link: byGuid });

    const linked = await handleLinkIssue({ taskId: task.id, issue: byGuid.url }, context);
    expect(linked.message).toContain('already linked');
    expect(linksOf()).toEqual([byName.url]);
    expect(onTaskUpdated).not.toHaveBeenCalled();

    const removed = await handleLinkIssue({ taskId: task.id, issue: byGuid.url, remove: true }, context);
    expect(removed.success).toBe(true);
    expect(linksOf()).toEqual([]);
  });

  it('removes only the row named by the exact url when a task holds the item under both urls', async () => {
    const { database, task, links, context, linksOf } = freshProject();
    // A task linked before issueLinkKey existed: add() now dedups by key, so the second row is seeded directly.
    links.add({ taskId: task.id }, [byName]);
    database.prepare(`
      INSERT INTO task_issue_links (id, task_id, backlog_task_id, tracker, issue_id, display_id, repository, url, title, position, created_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-guid-row', task.id, byGuid.tracker, byGuid.issue_id, byGuid.display_id, byGuid.repository,
      byGuid.url, byGuid.title, 1, new Date().toISOString(),
    );
    expect(linksOf()).toEqual([byName.url, byGuid.url].sort());

    const removed = await handleLinkIssue({ taskId: task.id, issue: byGuid.url, remove: true }, context);

    expect(removed.success).toBe(true);
    expect(linksOf()).toEqual([byName.url]);
  });
});

describe('handleLinkIssue: remove', () => {
  it('removes a link by its url', async () => {
    const { task, links, context, onTaskUpdated, linksOf } = freshProject();
    links.add({ taskId: task.id }, [webIssue, apiIssue]);

    const result = await handleLinkIssue({ taskId: task.id, issue: WEB_URL, remove: true }, context);

    expect(result.success).toBe(true);
    expect(linksOf()).toEqual([API_URL]);
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(mockResolveIssueLink).not.toHaveBeenCalled();
  });

  it('removes a self-managed GitLab link named in another spelling: a trailing /diffs, or a different case', async () => {
    const { task, links, context, linksOf } = freshProject();
    const stored = 'https://corp.example.com/gitlab/group/project/-/merge_requests/7';
    const gitlabLink: TaskIssueLink = {
      url: stored, tracker: 'gitlab', issue_id: '7', display_id: '!7', repository: 'group/project', title: null,
    };
    links.add({ taskId: task.id }, [gitlabLink, webIssue]);

    const withSuffix = await handleLinkIssue({ taskId: task.id, issue: `${stored}/diffs`, remove: true }, context);
    expect(withSuffix.success).toBe(true);
    expect(linksOf()).toEqual([WEB_URL]);

    links.add({ taskId: task.id }, [gitlabLink]);
    const otherCase = await handleLinkIssue({
      taskId: task.id, issue: 'https://CORP.example.com/GitLab/group/project/-/merge_requests/7', remove: true,
    }, context);
    expect(otherCase.success).toBe(true);
    expect(linksOf()).toEqual([WEB_URL]);
  });

  it('removes a link by display id when exactly one link has that id', async () => {
    const { task, links, context, linksOf } = freshProject();
    links.add({ taskId: task.id }, [webIssue, issueLink('https://github.com/acme/web/issues/30', '#30', 'acme/web')]);

    const result = await handleLinkIssue({ taskId: task.id, issue: '#12', remove: true }, context);

    expect(result.success).toBe(true);
    expect(linksOf()).toEqual(['https://github.com/acme/web/issues/30']);
  });

  it('refuses a display id two links share, names both urls, and removes nothing', async () => {
    const { task, links, context, onTaskUpdated, linksOf } = freshProject();
    links.add({ taskId: task.id }, [webIssue, apiIssue]);

    const result = await handleLinkIssue({ taskId: task.id, issue: '#12', remove: true }, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain(WEB_URL);
    expect(result.error).toContain(API_URL);
    expect(linksOf()).toEqual([API_URL, WEB_URL]);
    expect(onTaskUpdated).not.toHaveBeenCalled();
  });

  it('fails and removes nothing when no link matches', async () => {
    const { task, links, context, linksOf } = freshProject();
    links.add({ taskId: task.id }, [webIssue]);

    const result = await handleLinkIssue({ taskId: task.id, issue: '#77', remove: true }, context);

    expect(result.success).toBe(false);
    expect(linksOf()).toEqual([WEB_URL]);
  });
});
