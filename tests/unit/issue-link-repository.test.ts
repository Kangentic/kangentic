/**
 * The issue-link table on a real, migrated SQLite database (#1317): the
 * repository, the unique (owner, url) rule, the cascade on delete, the task
 * update path, and the migration that seeds links from `external_url` once.
 */
import { describe, it, expect } from 'vitest';
import type { TaskIssueLink } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { BacklogRepository } = await import('../../src/main/db/repositories/backlog-repository');
const { IssueLinkRepository, parseIssueLinksColumn } = await import('../../src/main/db/repositories/issue-link-repository');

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
  return {
    database,
    todo,
    tasks: new TaskRepository(database),
    backlog: new BacklogRepository(database),
    links: new IssueLinkRepository(database),
  };
}

function linkCount(database: ReturnType<typeof openTestDatabase>): number {
  return (database.prepare('SELECT COUNT(*) AS count FROM task_issue_links').get() as { count: number }).count;
}

describe('IssueLinkRepository', () => {
  it('adds links and lists them in the order linked', () => {
    const { tasks, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    expect(links.add({ taskId: task.id }, [issueLink(3), issueLink(1)])).toBe(2);
    expect(links.add({ taskId: task.id }, [issueLink(2)])).toBe(1);
    expect(links.list({ taskId: task.id }).map((link) => link.display_id)).toEqual(['#3', '#1', '#2']);
  });

  it('refuses a second row for the same (task, url) and keeps the first', () => {
    const { tasks, links, todo, database } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    links.add({ taskId: task.id }, [issueLink(1, 'First')]);
    expect(links.add({ taskId: task.id }, [issueLink(1, 'Second')])).toBe(0);
    expect(links.list({ taskId: task.id })).toEqual([issueLink(1, 'First')]);
    expect(linkCount(database)).toBe(1);
  });

  it('keeps one row for an Azure DevOps work item linked under its project name and its GUID', () => {
    const { tasks, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    const workItem = (organization: string, project: string): TaskIssueLink => ({
      url: `https://dev.azure.com/${organization}/${project}/_workitems/edit/42`,
      tracker: 'azuredevops', issue_id: '42', display_id: '#42', repository: `${organization}/${project}`, title: null,
    });
    const byName = workItem('acme', 'web');
    const byGuid = workItem('acme', '11111111-2222-3333-4444-555555555555');

    expect(links.add({ taskId: task.id }, [byName, byGuid])).toBe(1);
    expect(links.add({ taskId: task.id }, [byGuid])).toBe(0);
    expect(links.list({ taskId: task.id })).toEqual([byName]);

    expect(links.add({ taskId: task.id }, [workItem('other', 'web')])).toBe(1);
  });

  it('lets two tasks hold the same issue', () => {
    const { tasks, links, todo } = freshProject();
    const first = tasks.create({ title: 'A', description: '', swimlane_id: todo.id });
    const second = tasks.create({ title: 'B', description: '', swimlane_id: todo.id });
    links.add({ taskId: first.id }, [issueLink(1)]);
    links.add({ taskId: second.id }, [issueLink(1)]);
    expect(links.list({ taskId: first.id })).toHaveLength(1);
    expect(links.list({ taskId: second.id })).toHaveLength(1);
  });

  it('removes by url and reports how many went', () => {
    const { tasks, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    links.add({ taskId: task.id }, [issueLink(1), issueLink(2)]);
    expect(links.remove({ taskId: task.id }, [issueLink(1).url, 'https://github.com/acme/web/issues/99'])).toBe(1);
    expect(links.list({ taskId: task.id }).map((link) => link.display_id)).toEqual(['#2']);
  });

  it('removes only the named owner\'s copy', () => {
    const { tasks, links, todo } = freshProject();
    const first = tasks.create({ title: 'A', description: '', swimlane_id: todo.id });
    const second = tasks.create({ title: 'B', description: '', swimlane_id: todo.id });
    links.add({ taskId: first.id }, [issueLink(1)]);
    links.add({ taskId: second.id }, [issueLink(1)]);
    links.remove({ taskId: first.id }, [issueLink(1).url]);
    expect(links.list({ taskId: first.id })).toEqual([]);
    expect(links.list({ taskId: second.id })).toHaveLength(1);
  });

  it('apply removes, then adds, and says whether anything changed', () => {
    const { tasks, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    links.add({ taskId: task.id }, [issueLink(1)]);
    expect(links.apply({ taskId: task.id }, { remove: [issueLink(1).url], add: [issueLink(2)] })).toBe(true);
    expect(links.list({ taskId: task.id }).map((link) => link.display_id)).toEqual(['#2']);
    expect(links.apply({ taskId: task.id }, { add: [issueLink(2)] })).toBe(false);
    expect(links.apply({ taskId: task.id }, {})).toBe(false);
  });

  it('setTitle fills only null titles, on every owner\'s copy, and returns the board tasks', () => {
    const { tasks, backlog, links, todo } = freshProject();
    const first = tasks.create({ title: 'A', description: '', swimlane_id: todo.id });
    const second = tasks.create({ title: 'B', description: '', swimlane_id: todo.id });
    const item = backlog.create({ title: 'Item' });
    links.add({ taskId: first.id }, [issueLink(1)]);
    links.add({ taskId: second.id }, [issueLink(1, 'Kept')]);
    links.add({ backlogTaskId: item.id }, [issueLink(1)]);

    const touched = links.setTitle(issueLink(1).url, 'Filled');

    expect(touched).toEqual([first.id]);
    expect(links.list({ taskId: first.id })[0].title).toBe('Filled');
    expect(links.list({ taskId: second.id })[0].title).toBe('Kept');
    expect(links.list({ backlogTaskId: item.id })[0].title).toBe('Filled');
  });

  it('listUntitled returns only untitled links, newest first, up to the limit', () => {
    const { tasks, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    links.add({ taskId: task.id }, [issueLink(1), issueLink(2, 'Titled'), issueLink(3)]);
    const untitled = links.listUntitled(10);
    expect(untitled.map((link) => link.display_id).sort()).toEqual(['#1', '#3']);
    expect(untitled.every((link) => link.taskId === task.id && link.backlogTaskId === null)).toBe(true);
    expect(links.listUntitled(1)).toHaveLength(1);
  });

  it('move hands every link to another owner, as a demote does', () => {
    const { tasks, backlog, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    const item = backlog.create({ title: 'Item' });
    links.add({ taskId: task.id }, [issueLink(1), issueLink(2)]);

    links.move({ taskId: task.id }, { backlogTaskId: item.id });

    expect(links.list({ taskId: task.id })).toEqual([]);
    expect(links.list({ backlogTaskId: item.id }).map((link) => link.display_id)).toEqual(['#1', '#2']);
  });

  it('move from an owner with no links does nothing', () => {
    const { tasks, backlog, links, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    const item = backlog.create({ title: 'Item' });
    links.add({ backlogTaskId: item.id }, [issueLink(5)]);
    links.move({ taskId: task.id }, { backlogTaskId: item.id });
    expect(links.list({ backlogTaskId: item.id }).map((link) => link.display_id)).toEqual(['#5']);
  });
});

describe('issue links on tasks and Backlog items', () => {
  it('a task read carries its links in order, and an update with issueLinkChanges adds and removes', () => {
    const { tasks, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    expect(tasks.getById(task.id)!.issue_links).toEqual([]);

    const added = tasks.update({ id: task.id, issueLinkChanges: { add: [issueLink(1, 'One'), issueLink(2)] } });
    expect(added.issue_links.map((link) => link.display_id)).toEqual(['#1', '#2']);
    expect(tasks.getById(task.id)!.issue_links).toEqual([issueLink(1, 'One'), issueLink(2)]);

    const removed = tasks.update({ id: task.id, issueLinkChanges: { remove: [issueLink(1).url], add: [issueLink(3)] } });
    expect(removed.issue_links.map((link) => link.display_id)).toEqual(['#2', '#3']);
  });

  it('an update with no issueLinkChanges leaves the links alone', () => {
    const { tasks, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id });
    tasks.update({ id: task.id, issueLinkChanges: { add: [issueLink(1)] } });
    const renamed = tasks.update({ id: task.id, title: 'Renamed' });
    expect(renamed.issue_links).toHaveLength(1);
    expect(tasks.getById(task.id)!.issue_links).toHaveLength(1);
  });

  it('a task created with issueLinks keeps them', () => {
    const { tasks, todo } = freshProject();
    const task = tasks.create({ title: 'T', description: '', swimlane_id: todo.id, issueLinks: [issueLink(4)] });
    expect(task.issue_links).toEqual([issueLink(4)]);
    expect(tasks.getById(task.id)!.issue_links).toEqual([issueLink(4)]);
  });

  it('deleting a task removes its links and nobody else\'s', () => {
    const { tasks, links, todo, database } = freshProject();
    const doomed = tasks.create({ title: 'A', description: '', swimlane_id: todo.id, issueLinks: [issueLink(1), issueLink(2)] });
    const kept = tasks.create({ title: 'B', description: '', swimlane_id: todo.id, issueLinks: [issueLink(1)] });
    tasks.delete(doomed.id);
    expect(links.list({ taskId: doomed.id })).toEqual([]);
    expect(links.list({ taskId: kept.id })).toHaveLength(1);
    expect(linkCount(database)).toBe(1);
  });

  it('deleting a Backlog item removes its links', () => {
    const { backlog, links, database } = freshProject();
    const item = backlog.create({ title: 'Item', issueLinks: [issueLink(1)] });
    expect(backlog.listIssueLinks(item.id)).toHaveLength(1);
    backlog.delete(item.id);
    expect(links.list({ backlogTaskId: item.id })).toEqual([]);
    expect(linkCount(database)).toBe(0);
  });

  it('an imported Backlog item is linked to the issue its external_url names, titled as imported', () => {
    const { backlog } = freshProject();
    const item = backlog.create({ title: 'Imported title', externalUrl: 'https://github.com/acme/web/issues/8' });
    expect(backlog.listIssueLinks(item.id)).toEqual([{ ...issueLink(8), title: 'Imported title' }]);
  });

  it('an imported Bitbucket pull request gains no link: an import never links a pull request', () => {
    const { backlog } = freshProject();
    const item = backlog.create({ title: 'Add retry', externalUrl: 'https://bitbucket.org/acme/web/pull-requests/7' });
    expect(backlog.listIssueLinks(item.id)).toEqual([]);
  });

  it('parseIssueLinksColumn keeps a Bitbucket pull request link', () => {
    const bitbucket = {
      url: 'https://bitbucket.org/acme/web/pull-requests/7', tracker: 'bitbucket', issue_id: '7', display_id: '#7',
      repository: 'acme/web', title: 'Add retry',
    };
    expect(parseIssueLinksColumn(JSON.stringify([bitbucket]))).toEqual([bitbucket]);
  });

  it('an item imported from a connected self-managed GitLab is linked to its issue too', () => {
    const { backlog } = freshProject();
    const externalUrl = 'https://corp.example.com/gitlab/group/project/-/work_items/3';
    const connected = backlog.create({ title: 'Self-managed', externalUrl }, { gitlab: new Set(['https://corp.example.com/gitlab']) });
    expect(backlog.listIssueLinks(connected.id)).toEqual([{
      url: 'https://corp.example.com/gitlab/group/project/-/issues/3', tracker: 'gitlab',
      issue_id: '3', display_id: '#3', repository: 'group/project', title: 'Self-managed',
    }]);
    // Without the server, the item is kept with no link.
    expect(backlog.listIssueLinks(backlog.create({ title: 'Unknown server', externalUrl }).id)).toEqual([]);
  });

  it('parseIssueLinksColumn drops malformed entries and survives bad JSON', () => {
    expect(parseIssueLinksColumn(null)).toEqual([]);
    expect(parseIssueLinksColumn('not json')).toEqual([]);
    expect(parseIssueLinksColumn('{"a":1}')).toEqual([]);
    const json = JSON.stringify([issueLink(1), { url: 'x', tracker: 'bogus', issue_id: '1', display_id: '#1', repository: null, title: null }]);
    expect(parseIssueLinksColumn(json)).toEqual([issueLink(1)]);
  });
});

describe('the task_issue_links migration', () => {
  /** A project whose table does not exist yet, holding rows with an `external_url`. */
  function projectBeforeTheTable(externalUrls: { task?: string[]; backlog?: string[] }) {
    const { database, tasks, backlog, todo, links } = freshProject();
    const taskIds = (externalUrls.task ?? []).map((externalUrl, index) =>
      tasks.create({ title: `Task ${index}`, description: '', swimlane_id: todo.id, externalUrl }).id);
    const backlogIds = (externalUrls.backlog ?? []).map((externalUrl, index) =>
      backlog.create({ title: `Item ${index}`, externalUrl }).id);
    database.exec('DROP TABLE task_issue_links');
    runProjectMigrations(database);
    return { database, taskIds, backlogIds, links };
  }

  it('seeds one link per task and Backlog row with a recognized external_url, with no title', () => {
    // The row's own title may have been renamed since the import, so it is not the issue's title.
    const { taskIds, backlogIds, links } = projectBeforeTheTable({
      task: ['https://github.com/acme/web/issues/1'],
      backlog: ['https://linear.app/acme/issue/ENG-2/some-slug'],
    });
    expect(links.list({ taskId: taskIds[0] })).toEqual([issueLink(1, null)]);
    expect(links.list({ backlogTaskId: backlogIds[0] })).toEqual([{
      url: 'https://linear.app/acme/issue/ENG-2', tracker: 'linear', issue_id: 'ENG-2',
      display_id: 'ENG-2', repository: 'acme', title: null,
    }]);
  });

  it('seeds a NULL title for a task renamed before the migration, so the refresh pass can fill it', () => {
    const { database, tasks, todo, links } = freshProject();
    const task = tasks.create({
      title: 'Imported name', description: '', swimlane_id: todo.id,
      externalUrl: 'https://github.com/acme/web/issues/1',
    });
    tasks.update({ id: task.id, title: 'Renamed by the user' });
    database.exec('DROP TABLE task_issue_links');
    runProjectMigrations(database);
    expect(links.list({ taskId: task.id })).toEqual([issueLink(1, null)]);
    expect(links.listUntitled(10)).toHaveLength(1);
  });

  it('seeds nothing for an unrecognized, pull request or non-http external_url', () => {
    const { database } = projectBeforeTheTable({
      task: [
        'https://example.com/not/an/issue',
        'https://github.com/acme/web/pull/4',
        'ftp://github.com/acme/web/issues/4',
        'github.com/acme/web/issues/4',
      ],
    });
    expect(linkCount(database)).toBe(0);
  });

  it('does not seed a link a person removed, when migrations run again', () => {
    const { database, taskIds, links } = projectBeforeTheTable({ task: ['https://github.com/acme/web/issues/1'] });
    expect(links.list({ taskId: taskIds[0] })).toHaveLength(1);

    links.remove({ taskId: taskIds[0] }, [issueLink(1).url]);
    runProjectMigrations(database);

    expect(links.list({ taskId: taskIds[0] })).toEqual([]);
  });

  it('puts back a lost index on the next run, without seeding again', () => {
    const { database, taskIds, links } = projectBeforeTheTable({ task: ['https://github.com/acme/web/issues/1'] });
    database.exec('DROP INDEX idx_task_issue_links_task');
    links.remove({ taskId: taskIds[0] }, [issueLink(1).url]);
    runProjectMigrations(database);
    const index = database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_task_issue_links_task'").get();
    expect(index).toBeDefined();
    expect(linkCount(database)).toBe(0);
  });

  it('listUntitled returns one row per url, and passes over the urls it is told to skip', () => {
    const { tasks, todo, links } = freshProject();
    const first = tasks.create({ title: 'A', description: '', swimlane_id: todo.id });
    const second = tasks.create({ title: 'B', description: '', swimlane_id: todo.id });
    links.add({ taskId: first.id }, [issueLink(1), issueLink(2)]);
    links.add({ taskId: second.id }, [issueLink(1)]);
    expect(links.listUntitled(10).map((link) => link.display_id).sort()).toEqual(['#1', '#2']);
    expect(links.listUntitled(1, new Set([issueLink(1).url, issueLink(2).url]))).toEqual([]);
    expect(links.listUntitled(1, new Set([issueLink(1).url])).map((link) => link.display_id)).toEqual(['#2']);
  });

  it('is idempotent: a second run keeps the links as they were', () => {
    const { database, taskIds, links } = projectBeforeTheTable({ task: ['https://github.com/acme/web/issues/1'] });
    const before = links.list({ taskId: taskIds[0] });
    runProjectMigrations(database);
    expect(links.list({ taskId: taskIds[0] })).toEqual(before);
    expect(linkCount(database)).toBe(1);
  });

  it('keeps the unique (owner, url) rule on the table it creates', () => {
    const { database, taskIds } = projectBeforeTheTable({ task: ['https://github.com/acme/web/issues/1'] });
    const duplicate = () => database.prepare(`
      INSERT INTO task_issue_links (id, task_id, tracker, issue_id, display_id, url, position, created_at)
      VALUES ('dup', ?, 'github', '1', '#1', ?, 5, '2026-01-01T00:00:00.000Z')
    `).run(taskIds[0], issueLink(1).url);
    expect(duplicate).toThrow(/UNIQUE/);
  });
});
