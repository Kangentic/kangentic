import { describe, it, expect, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { TaskIssueLink } from '../../src/shared/types';
import { NO_CONNECTED_SERVERS, type IssueLinkServers } from '../../src/shared/issue-links/issue-reference';
import { openTestDatabase } from './helpers/test-database';

const readyIssueLinkServersMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: readyIssueLinkServersMock,
  issueLinkServers: () => ({ gitlab: new Set<string>() }),
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { IssueLinkRepository } = await import('../../src/main/db/repositories/issue-link-repository');
const { ISSUE_TITLE_REFRESH_LIMIT, refreshIssueLinkTitles } = await import('../../src/main/issue-links/issue-link-refresh');
const { canonicalIssueLinks } = await import('../../src/main/issue-links/resolve-issue-link');

function issueLink(number: number, title: string | null = null): TaskIssueLink {
  return {
    url: `https://github.com/acme/web/issues/${number}`,
    tracker: 'github', issue_id: String(number), display_id: `#${number}`, repository: 'acme/web', title,
  };
}

function freshProject() {
  const database = openTestDatabase();
  runProjectMigrations(database);
  const todo = new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'todo')!;
  const tasks = new TaskRepository(database);
  const links = new IssueLinkRepository(database);
  const makeTask = (title: string, linked: TaskIssueLink[]) => {
    const task = tasks.create({ title, description: '', swimlane_id: todo.id });
    links.add({ taskId: task.id }, linked);
    return task;
  };
  return { database, links, makeTask };
}

let projectCounter = 0;
function nextProjectId(): string {
  projectCounter += 1;
  return `refresh-project-${projectCounter}`;
}

describe('refreshIssueLinkTitles', () => {
  it('fills a null title, leaves a known one, and returns the touched task id', async () => {
    const { database, links, makeTask } = freshProject();
    const untitled = makeTask('Untitled', [issueLink(1)]);
    const titled = makeTask('Titled', [issueLink(2, 'Already known')]);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fetched' });

    const touched = await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(touched).toEqual([untitled.id]);
    expect(links.list({ taskId: untitled.id })[0].title).toBe('Fetched');
    expect(links.list({ taskId: titled.id })[0].title).toBe('Already known');
    expect(lookUp).toHaveBeenCalledTimes(1);
  });

  it('fills the title of a pull request linked as an issue (#1369)', async () => {
    const { database, links, makeTask } = freshProject();
    const url = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    const task = makeTask('Winget', [{
      url, tracker: 'github', issue_id: '474339', display_id: '#474339', repository: 'microsoft/winget-pkgs', title: null,
    }]);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'New package' });

    const touched = await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ url, pullRequest: true }));
    expect(touched).toEqual([task.id]);
    expect(links.list({ taskId: task.id })[0].title).toBe('New package');
  });

  it('asks once per url across tasks and titles every task that holds it', async () => {
    const { database, links, makeTask } = freshProject();
    const first = makeTask('First', [issueLink(1)]);
    const second = makeTask('Second', [issueLink(1)]);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Shared' });

    const touched = await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(lookUp).toHaveBeenCalledTimes(1);
    expect([...touched].sort()).toEqual([first.id, second.id].sort());
    expect(links.list({ taskId: first.id })[0].title).toBe('Shared');
    expect(links.list({ taskId: second.id })[0].title).toBe('Shared');
  });

  it('leaves the title empty when the tracker is unavailable or has no such issue', async () => {
    const { database, links, makeTask } = freshProject();
    const task = makeTask('Offline', [issueLink(1), issueLink(2)]);
    const lookUp = vi.fn()
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce({ status: 'not-found' });

    const touched = await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(touched).toEqual([]);
    expect(links.list({ taskId: task.id }).map((link) => link.title)).toEqual([null, null]);
  });

  it('looks up at most ISSUE_TITLE_REFRESH_LIMIT links in one pass', async () => {
    const { database, makeTask } = freshProject();
    const many = Array.from({ length: ISSUE_TITLE_REFRESH_LIMIT + 5 }, (_unused, index) => issueLink(index + 1));
    makeTask('Many', many);
    const lookUp = vi.fn().mockResolvedValue({ status: 'unavailable' });

    await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(lookUp).toHaveBeenCalledTimes(ISSUE_TITLE_REFRESH_LIMIT);
  });

  it('a later pass skips links that did not answer, so an older one behind them is asked', async () => {
    const { database, links, makeTask } = freshProject();
    const older = makeTask('Older', [issueLink(999)]);
    // Newer than the older link: they hold every place in the first pass.
    database.prepare("UPDATE task_issue_links SET created_at = '2020-01-01T00:00:00.000Z'").run();
    makeTask('Never answers', Array.from({ length: ISSUE_TITLE_REFRESH_LIMIT }, (_unused, index) => issueLink(index + 1)));
    const projectId = nextProjectId();
    const lookUp = vi.fn().mockImplementation(async (link: { issueId: string }) => (
      link.issueId === '999' ? { status: 'found', title: 'Reached' } : { status: 'unavailable' }
    ));

    expect(await refreshIssueLinkTitles(projectId, database, { lookUp, servers: NO_CONNECTED_SERVERS })).toEqual([]);
    expect(lookUp).toHaveBeenCalledTimes(ISSUE_TITLE_REFRESH_LIMIT);

    expect(await refreshIssueLinkTitles(projectId, database, { lookUp, servers: NO_CONNECTED_SERVERS })).toEqual([older.id]);
    expect(links.list({ taskId: older.id })[0].title).toBe('Reached');
    expect(lookUp).toHaveBeenCalledTimes(ISSUE_TITLE_REFRESH_LIMIT + 1);
  });

  it('does not start a second pass for a project while one runs, and frees the project after', async () => {
    const { database, makeTask } = freshProject();
    makeTask('Slow', [issueLink(1)]);
    const projectId = nextProjectId();
    let release: (value: { status: 'found'; title: string }) => void = () => undefined;
    const slowLookUp = vi.fn().mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const quickLookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Second' });

    const firstPass = refreshIssueLinkTitles(projectId, database, { lookUp: slowLookUp, servers: NO_CONNECTED_SERVERS });
    const secondPass = await refreshIssueLinkTitles(projectId, database, { lookUp: quickLookUp, servers: NO_CONNECTED_SERVERS });
    expect(secondPass).toEqual([]);
    expect(quickLookUp).not.toHaveBeenCalled();

    release({ status: 'found', title: 'First' });
    expect(await firstPass).toHaveLength(1);

    // The project is free again: a new pass runs (nothing left to title, so it asks nothing).
    expect(await refreshIssueLinkTitles(projectId, database, { lookUp: quickLookUp, servers: NO_CONNECTED_SERVERS })).toEqual([]);
  });

  it('runs a pass for another project while one project\'s pass is running', async () => {
    const { database, makeTask } = freshProject();
    makeTask('Slow', [issueLink(1)]);
    let release: (value: { status: 'unavailable' }) => void = () => undefined;
    const slowLookUp = vi.fn().mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const otherLookUp = vi.fn().mockResolvedValue({ status: 'unavailable' });

    const firstPass = refreshIssueLinkTitles(nextProjectId(), database, { lookUp: slowLookUp, servers: NO_CONNECTED_SERVERS });
    await refreshIssueLinkTitles(nextProjectId(), database, { lookUp: otherLookUp, servers: NO_CONNECTED_SERVERS });
    expect(otherLookUp).toHaveBeenCalledTimes(1);

    release({ status: 'unavailable' });
    await firstPass;
  });

  it('writes nothing, and does not throw, when the database closed during a lookup', async () => {
    const { database, makeTask } = freshProject();
    makeTask('Closing', [issueLink(1), issueLink(2)]);
    const lookUp = vi.fn().mockImplementation(async () => {
      (database as Database.Database).close();
      return { status: 'found', title: 'Too late' };
    });

    const touched = await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });

    expect(touched).toEqual([]);
    // The loop stopped at the first closed check instead of asking about the second link.
    expect(lookUp).toHaveBeenCalledTimes(1);
  });

  it('frees the project when a lookup throws', async () => {
    const { database, makeTask } = freshProject();
    makeTask('Throws', [issueLink(1)]);
    const projectId = nextProjectId();
    const failing = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(refreshIssueLinkTitles(projectId, database, { lookUp: failing, servers: NO_CONNECTED_SERVERS })).rejects.toThrow('boom');

    const working = vi.fn().mockResolvedValue({ status: 'found', title: 'Back' });
    const touched = await refreshIssueLinkTitles(projectId, database, { lookUp: working, servers: NO_CONNECTED_SERVERS });
    expect(working).toHaveBeenCalledTimes(1);
    expect(touched).toHaveLength(1);
  });
});

describe('a link on a self-managed GitLab', () => {
  const url = 'https://corp.example.com/gitlab/group/project/-/issues/3';
  const selfManaged: TaskIssueLink = {
    url, tracker: 'gitlab', issue_id: '3', display_id: '#3', repository: 'group/project', title: null,
  };
  const connected: IssueLinkServers = { gitlab: new Set(['https://corp.example.com/gitlab']) };

  it('is titled while its server is connected, asked for the project path without the prefix', async () => {
    const { database, links, makeTask } = freshProject();
    const task = makeTask('Self-managed', [selfManaged]);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fix the login' });

    expect(await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: connected })).toEqual([task.id]);
    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ url, repository: 'group/project' }));
    expect(links.list({ taskId: task.id })[0].title).toBe('Fix the login');
  });

  it('is read through the servers connected once the sign-ins are read, when none are passed', async () => {
    const { database, links, makeTask } = freshProject();
    const task = makeTask('Self-managed', [selfManaged]);
    readyIssueLinkServersMock.mockResolvedValue(connected);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fix the login' });

    expect(await refreshIssueLinkTitles(nextProjectId(), database, { lookUp })).toEqual([task.id]);
    expect(readyIssueLinkServersMock).toHaveBeenCalled();
    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ url, tracker: 'gitlab' }));
    expect(links.list({ taskId: task.id })[0].title).toBe('Fix the login');
  });

  it('returns nothing and asks nothing when the database closes while the sign-ins are being read', async () => {
    const { database, makeTask } = freshProject();
    makeTask('Self-managed', [selfManaged]);
    readyIssueLinkServersMock.mockImplementation(async () => {
      (database as Database.Database).close();
      return connected;
    });
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Too late' });

    expect(await refreshIssueLinkTitles(nextProjectId(), database, { lookUp })).toEqual([]);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('stays on its task once the server is disconnected: not asked, and kept by a later save', async () => {
    const { database, links, makeTask } = freshProject();
    const task = makeTask('Self-managed', [{ ...selfManaged, title: 'Fix the login' }, issueLink(1)]);
    // Untitled, so the pass would ask about it if it could read it.
    database.prepare('UPDATE task_issue_links SET title = NULL').run();
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fetched' });

    await refreshIssueLinkTitles(nextProjectId(), database, { lookUp, servers: NO_CONNECTED_SERVERS });
    expect(lookUp).toHaveBeenCalledTimes(1);
    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ tracker: 'github' }));

    // A save sends only the links it adds, re-read without the server; the saved one is untouched.
    links.apply({ taskId: task.id }, { add: canonicalIssueLinks([issueLink(2)], NO_CONNECTED_SERVERS) });
    expect(links.list({ taskId: task.id }).map((link) => link.url)).toEqual([url, issueLink(1).url, issueLink(2).url]);
  });
});
