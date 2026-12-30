import type Database from 'better-sqlite3';
import { TaskRepository } from '../../db/repositories/task-repository';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { boardsToRead } from './board-resolver';
import { listActiveSwimlanes } from './column-resolver';
import { priorityName, priorityScaleOf } from './label-and-priority';
import type { Task, BacklogTask, Swimlane, ValueLocation } from '../../../shared/types';
import { parseTicketQuery, matchesTicketPrefix } from '../../../shared/board/ticket-query';
import { isPullRequestLink } from '../../../shared/issue-links/issue-reference';
import { issueLinkServers } from '../../issue-links/issue-link-servers';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import { taskKnowledgeFor } from './task-knowledge-lines';
import { formatArtifactLines } from './artifact-params';
import { sliceKeepingPairs } from '../shared/slice-keeping-pairs';
import { agentPathsOf, type AgentPaths } from '../../remote/host-paths';
import { agentCanRun, columnWithAgentState, type TaskAgentState } from './task-edit-note';

/** What follows a path in a message when it is not on this computer. Nothing for a local project, whose message never changes. */
function hostNote(paths: AgentPaths): string {
  return paths.location === 'host' ? ' (on the host)' : '';
}

/** A task's worktree in a tool's data: the host's path for a remote project, with this computer's stand-in beside it. */
function worktreeFields(task: Task, paths: AgentPaths): { worktreePath: string | null; location: ValueLocation; localWorktreePath?: string | null } {
  return {
    worktreePath: paths.toAgent(task.worktree_path),
    location: paths.location,
    // host-value-ok: the stand-in, in the field named for it
    ...(paths.location === 'host' ? { localWorktreePath: task.worktree_path } : {}),
  };
}

/**
 * One matched task as the task reads print it. `agentState` goes beside the
 * column when the read knows it (#1501), so a caller sees whose plan it is
 * about to change: find_task passes it, and get_current_task, read by the
 * task's own agent, does not.
 */
function taskLine(task: Task, column: string, paths: AgentPaths, agentState?: TaskAgentState): string {
  const parts = [`"${task.title}" [${columnWithAgentState(column, agentState)}]`];
  if (task.branch_name) parts.push(`branch: ${task.branch_name}`);
  if (task.base_branch) parts.push(`base: ${task.base_branch}`);
  if (task.worktree_path) parts.push(`worktree: ${paths.toAgent(task.worktree_path)}${hostNote(paths)}`);
  if (task.pr_url) parts.push(`PR: ${task.pr_url}`);
  else if (task.pr_number) parts.push(`PR #${task.pr_number}`);
  // Said only when set: an agent reading its own task learns the board will
  // not advance it, and every other line stays as it was.
  if (task.automations_disabled) parts.push('automations paused');
  parts.push(`#${task.display_id}, id: ${task.id}`);
  return `- ${parts.join(' | ')}`;
}

/** A task's column as the task reads name it, with its board in front when the project has several. */
function columnLabeler(db: Database.Database, context: CommandContext, columns: readonly Swimlane[]): (task: Task) => string {
  const nameById = new Map(columns.map((column) => [column.id, column.name]));
  const read = boardsToRead(db, context);
  return (task) => {
    const name = task.archived_at ? 'Done' : (nameById.get(task.swimlane_id) ?? 'Unknown');
    return 'error' in read ? name : read.columnLabel(task.swimlane_id, name);
  };
}

/** A lone match's description is printed up to this many characters (task #952). */
export const TASK_DESCRIPTION_CHARS_ALONE = 4_000;
/** Each of several matches' descriptions is cut to this many characters. */
export const TASK_DESCRIPTION_CHARS_AMONG_MANY = 400;

/** How much of each description a search shows: more for a lone match. */
export function descriptionCharsFor(matchCount: number): number {
  return matchCount === 1 ? TASK_DESCRIPTION_CHARS_ALONE : TASK_DESCRIPTION_CHARS_AMONG_MANY;
}

/**
 * A task's description under its line, indented, cut at `maxChars` with how
 * much was left out. The agent reads the message, never `data`, so a task
 * looked up for what it asks needs its description here. Nothing for none.
 */
export function taskDescriptionLines(task: Pick<Task, 'description'>, maxChars: number): string[] {
  const description = task.description.trim();
  if (!description) return [];
  const shown = description.length > maxChars ? sliceKeepingPairs(description, maxChars).trimEnd() : description;
  const lines = ['  Description:', ...shown.split('\n').map((line) => `    ${line}`.trimEnd())];
  if (shown.length < description.length) lines.push(`    ... (${description.length - shown.length} more characters not shown)`);
  return lines;
}

/**
 * A task's artifacts under its line: each link with its name, its platform and
 * who added it. Nothing for a task with none.
 */
export function taskArtifactLines(task: Pick<Task, 'artifacts'>): string[] {
  const lines = formatArtifactLines(task.artifacts ?? []);
  return lines.length === 0 ? [] : ['  Artifacts:', ...lines.map((line) => `    ${line}`)];
}

/**
 * A task's linked tracker issues under its line (#1317): each one's id, link
 * and title. `/pull-request` reads this section for its `Fixes #n` lines, so a
 * pull request linked as an issue (#1369) is marked `[pull request]`, which it
 * never closes. Nothing for a task with none.
 */
export function taskIssueLines(task: Pick<Task, 'issue_links'>): string[] {
  const links = task.issue_links ?? [];
  if (links.length === 0) return [];
  const servers = issueLinkServers();
  return ['  Issues:', ...links.map((link) => {
    const kind = isPullRequestLink(link.url, servers) ? ' [pull request]' : '';
    return `    ${link.display_id} ${link.url}${link.title ? ` (${link.title})` : ''}${kind}`;
  })];
}

export type SearchScope = 'board' | 'backlog' | 'both';

export interface BoardHit {
  id: string;
  displayId: number;
  title: string;
  description: string;
  column: string;
  /** The column's board, when the search covers several. */
  board?: string;
  status: 'active' | 'completed';
  labels: string[];
}

export interface BacklogHit {
  id: string;
  title: string;
  description: string;
  priority: number;
  priorityLabel: string;
  labels: string[];
}

/**
 * Find backlog matches for handleFindTask. Backlog items only carry id
 * (UUID) and title that the find_task contract can match against -
 * displayId/branch/prNumber are board-only.
 *
 * Fast path: when only a UUID was given, use getById (O(1) indexed
 * lookup) instead of listing the whole backlog and filtering in JS.
 */
function findBacklogMatchesForFindTask(
  db: Database.Database,
  taskId: string | null,
  titleQuery: string | null,
): BacklogTask[] {
  if (!taskId && !titleQuery) return [];
  const backlogRepo = new BacklogRepository(db);

  if (taskId && !titleQuery) {
    const item = backlogRepo.getById(taskId);
    return item ? [item] : [];
  }

  const allItems = backlogRepo.list();
  return allItems.filter((item) => {
    if (taskId && item.id === taskId) return true;
    if (titleQuery && item.title.toLowerCase().includes(titleQuery)) return true;
    return false;
  });
}

export const handleSearchTasks: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const query = String(params.query ?? '').toLowerCase();
  const statusFilter = (params.status as string) || 'all';
  const scopeRaw = typeof params.scope === 'string' ? params.scope : 'both';
  const scope: SearchScope =
    scopeRaw === 'board' || scopeRaw === 'backlog' || scopeRaw === 'both' ? scopeRaw : 'both';

  if (!query.trim()) {
    return { success: false, error: 'Search query is required' };
  }

  // A `#<digits>` query is a ticket lookup: match board tasks by display_id
  // (prefix) rather than text. Backlog items have no display_id, so they are
  // never returned for a ticket query. See src/shared/board/ticket-query.ts.
  const ticketDigits = parseTicketQuery(query);

  const db = context.getProjectDb();
  const includeBoard = scope === 'board' || scope === 'both';
  const includeBacklog = (scope === 'backlog' || scope === 'both') && ticketDigits === null;

  const tasks: BoardHit[] = [];
  let totalActive = 0;
  let totalCompleted = 0;

  if (includeBoard) {
    const read = boardsToRead(db, context, params.board);
    if ('error' in read) return { success: false, error: read.error };
    const boardOf = (task: Task): { board?: string } => {
      const board = read.boardName(task.swimlane_id);
      return board === undefined ? {} : { board };
    };
    const taskRepo = new TaskRepository(db);
    const allSwimlanes = listActiveSwimlanes(db).filter((swimlane) => read.covers(swimlane.id));
    const swimlaneMap = new Map(allSwimlanes.map((swimlane) => [swimlane.id, swimlane.name]));

    const matchesQuery = (task: Task) =>
      ticketDigits !== null
        ? matchesTicketPrefix(task.display_id, ticketDigits)
        : task.title.toLowerCase().includes(query) ||
          task.description.toLowerCase().includes(query);

    if (statusFilter === 'active' || statusFilter === 'all') {
      for (const swimlane of allSwimlanes) {
        const swimlaneTasks = taskRepo.list(swimlane.id);
        for (const task of swimlaneTasks) {
          if (matchesQuery(task)) {
            totalActive++;
            tasks.push({
              id: task.id,
              displayId: task.display_id,
              title: task.title,
              description: task.description,
              column: swimlaneMap.get(task.swimlane_id) ?? 'Unknown',
              ...boardOf(task),
              status: 'active',
              labels: task.labels,
            });
          }
        }
      }
    }

    if (statusFilter === 'completed' || statusFilter === 'all') {
      const archivedTasks = taskRepo.listArchived().filter((task) => read.covers(task.swimlane_id));
      for (const task of archivedTasks) {
        if (matchesQuery(task)) {
          totalCompleted++;
          tasks.push({
            id: task.id,
            displayId: task.display_id,
            title: task.title,
            description: task.description,
            column: 'Done',
            ...boardOf(task),
            status: 'completed',
            labels: task.labels,
          });
        }
      }
    }
  }

  const backlog: BacklogHit[] = [];
  if (includeBacklog) {
    const backlogRepo = new BacklogRepository(db);
    const allItems = backlogRepo.list();
    const scale = priorityScaleOf(context);
    for (const item of allItems) {
      const titleHit = item.title.toLowerCase().includes(query);
      const descriptionHit = item.description.toLowerCase().includes(query);
      const labelHit = item.labels.some((label) => label.toLowerCase().includes(query));
      if (titleHit || descriptionHit || labelHit) {
        backlog.push({
          id: item.id,
          title: item.title,
          description: item.description,
          priority: item.priority,
          priorityLabel: priorityName(item.priority, scale),
          labels: item.labels,
        });
      }
    }
  }

  return {
    success: true,
    data: {
      tasks,
      backlog,
      totalActive,
      totalCompleted,
      totalBacklog: backlog.length,
      scope,
    },
  };
};

export const handleFindTask: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const displayId = typeof params.displayId === 'number' ? params.displayId : null;
  const taskId = typeof params.id === 'string' && params.id ? params.id : null;
  const branch = typeof params.branch === 'string' && params.branch ? params.branch : null;
  const titleQuery = typeof params.title === 'string' && params.title ? params.title.toLowerCase() : null;
  const prNumber = typeof params.prNumber === 'number' ? params.prNumber : null;

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const allSwimlanes = listActiveSwimlanes(db);
  const columnOf = columnLabeler(db, context, allSwimlanes);

  const activeTasks: Task[] = [];
  for (const swimlane of allSwimlanes) {
    activeTasks.push(...taskRepo.list(swimlane.id));
  }
  const archivedTasks = taskRepo.listArchived();
  const allTasks = [...activeTasks, ...archivedTasks];

  const taskMatches = allTasks.filter((task) => {
    if (taskId) {
      if (task.id === taskId) return true;
    }
    if (displayId !== null) {
      if (task.display_id === displayId) return true;
    }
    if (branch) {
      const branchLower = branch.toLowerCase();
      if (task.branch_name?.toLowerCase().includes(branchLower)) return true;
    }
    if (titleQuery) {
      if (task.title.toLowerCase().includes(titleQuery)) return true;
    }
    if (prNumber !== null) {
      if (task.pr_number === prNumber) return true;
    }
    return false;
  });

  const backlogMatches = findBacklogMatchesForFindTask(db, taskId, titleQuery);
  const scale = priorityScaleOf(context);

  if (taskMatches.length === 0 && backlogMatches.length === 0) {
    const criteria: string[] = [];
    if (taskId) criteria.push(`id "${taskId}"`);
    if (displayId !== null) criteria.push(`#${displayId}`);
    if (branch) criteria.push(`branch "${branch}"`);
    if (titleQuery) criteria.push(`title "${titleQuery}"`);
    if (prNumber !== null) criteria.push(`PR #${prNumber}`);
    return {
      success: true,
      message: `No tasks or backlog items found matching ${criteria.join(' or ')}.`,
      data: { tasks: [], backlog: [] },
    };
  }

  const paths = agentPathsOf(context);
  const sections: string[] = [];
  const totalHits = taskMatches.length + backlogMatches.length;
  sections.push(`Found ${totalHits} match(es):`);

  const doneLaneIds = new Set(allSwimlanes.filter((swimlane) => swimlane.role === 'done').map((swimlane) => swimlane.id));
  const swimlaneRoleById = new Map(allSwimlanes.map((swimlane) => [swimlane.id, swimlane.role]));
  const knowledge = await taskKnowledgeFor(
    context.readTaskKnowledge,
    taskMatches.map((task) => ({ id: task.id, finished: task.archived_at !== null || doneLaneIds.has(task.swimlane_id) })),
  );

  if (taskMatches.length > 0) {
    if (backlogMatches.length > 0) sections.push(`\nBoard (${taskMatches.length}):`);
    const descriptionChars = descriptionCharsFor(taskMatches.length);
    const lines = taskMatches.map((task) => {
      const column = columnOf(task);
      const role = swimlaneRoleById.get(task.swimlane_id) ?? null;
      const agentState = agentCanRun(task, role) ? context.readTaskAgentState?.(task, role) : undefined;
      return [taskLine(task, column, paths, agentState), ...taskDescriptionLines(task, descriptionChars), ...taskIssueLines(task), ...taskArtifactLines(task), ...(knowledge.linesByTask.get(task.id) ?? [])].join('\n');
    });
    sections.push(lines.join('\n'));
  }

  if (backlogMatches.length > 0) {
    if (taskMatches.length > 0) sections.push(`\nBacklog (${backlogMatches.length}):`);
    const lines = backlogMatches.map((item) => {
      const priorityLabel = priorityName(item.priority, scale);
      const labelString = item.labels.length > 0 ? ` [${item.labels.join(', ')}]` : '';
      return `- "${item.title}" (${priorityLabel})${labelString} (id: ${item.id})`;
    });
    sections.push(lines.join('\n'));
  }
  if (knowledge.notes.length > 0) sections.push(knowledge.notes.join('\n'));

  return {
    success: true,
    message: sections.join('\n'),
    data: {
      tasks: taskMatches.map((task) => ({
        id: task.id,
        displayId: task.display_id,
        title: task.title,
        description: task.description,
        column: columnOf(task),
        branchName: task.branch_name,
        baseBranch: task.base_branch,
        ...worktreeFields(task, paths),
        prNumber: task.pr_number,
        prUrl: task.pr_url,
        artifacts: task.artifacts,
        useWorktree: task.use_worktree,
        automationsDisabled: task.automations_disabled,
        status: task.archived_at ? 'completed' : 'active',
        knowledge: knowledge.knowledgeByTask.get(task.id) ?? null,
      })),
      backlog: backlogMatches.map((item) => ({
        id: item.id,
        title: item.title,
        description: item.description,
        priority: item.priority,
        priorityLabel: priorityName(item.priority, scale),
        labels: item.labels,
      })),
    },
  };
};

const normalizePath = (value: string): string => value.replace(/\\/g, '/').toLowerCase();

export const handleGetCurrentTask: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const cwdRaw = typeof params.cwd === 'string' && params.cwd ? params.cwd : null;
  const branchRaw = typeof params.branch === 'string' && params.branch ? params.branch : null;
  const callerTaskId = context.callerTaskId ?? null;

  if (!cwdRaw && !branchRaw && !callerTaskId) {
    return { success: false, error: 'Provide at least one of: cwd, branch.' };
  }

  // An agent on a host names its folder as the host does, and the task row holds this computer's stand-in.
  const paths = agentPathsOf(context);
  const cwdNormalized = cwdRaw ? normalizePath(paths.fromAgent(cwdRaw)) : null;
  const branchLower = branchRaw ? branchRaw.toLowerCase() : null;

  // The worktree folder name, used only as a lenient fallback below (the primary
  // match is full-path equality against task.worktree_path). Folder names are the
  // task's display_id now and `<slug>-<shortId>` for worktrees created before
  // that; both work here, because the fallback compares the whole final segment.
  // The LAST `.kangentic/worktrees/` segment: a project can itself sit inside
  // another checkout's worktrees folder (a preview's projects do), and the first
  // one names that checkout. The fallback is also what matches a CLI in a WSL
  // distro, whose cwd names the worktree by its /mnt drive path.
  let slug: string | null = null;
  if (cwdNormalized) {
    const slugMatch = cwdNormalized.match(/^.*(?:^|\/)\.kangentic\/worktrees\/([^/]+)/);
    if (slugMatch) slug = slugMatch[1];
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const allSwimlanes = listActiveSwimlanes(db);
  const columnOf = columnLabeler(db, context, allSwimlanes);

  const allTasks: Task[] = [];
  for (const swimlane of allSwimlanes) {
    allTasks.push(...taskRepo.list(swimlane.id));
  }
  allTasks.push(...taskRepo.listArchived());

  let matches = allTasks.filter((task) => {
    // host-value-ok: matched against the row, after fromAgent mapped the cwd to its form
    if (cwdNormalized && task.worktree_path) {
      // host-value-ok: the same comparison, in the row's form
      const taskPath = normalizePath(task.worktree_path);
      if (taskPath === cwdNormalized) return true;
      if (slug && taskPath.endsWith(`/${slug}`)) return true;
    }
    if (branchLower && task.branch_name && task.branch_name.toLowerCase() === branchLower) {
      return true;
    }
    return false;
  });

  // A task with no worktree runs in the project's own folder, which it shares with every other such task, so that
  // folder names one only when a single one has a session. An agent's own task settles anything else: a named cwd
  // or branch still wins, because an agent may ask about a worktree that is not its own.
  if (matches.length === 0 && cwdNormalized && cwdNormalized === normalizePath(paths.shellFolder)) {
    // host-value-ok: only whether the row has one
    const inProjectFolder = allTasks.filter((task) => !task.worktree_path && task.session_id && !task.archived_at);
    if (inProjectFolder.length === 1) matches = inProjectFolder;
  }
  // The fallback stays for a named folder too: a host whose home is a symlink has an agent's cwd no map can read back.
  // The note keeps that from reading as a match for what was named.
  let ownTaskNote = '';
  if (matches.length === 0 && callerTaskId) {
    matches = allTasks.filter((task) => task.id === callerTaskId);
    const namedProjectFolder = cwdNormalized === normalizePath(paths.shellFolder);
    if (matches.length > 0 && (branchLower || (cwdNormalized && !namedProjectFolder))) {
      ownTaskNote = 'No task matches the cwd or branch you named, so this is your own task.\n';
    }
  }

  const toData = (task: Task) => ({
    id: task.id,
    displayId: task.display_id,
    title: task.title,
    description: task.description,
    column: columnOf(task),
    branchName: task.branch_name,
    baseBranch: task.base_branch,
    ...worktreeFields(task, paths),
    prNumber: task.pr_number,
    prUrl: task.pr_url,
    artifacts: task.artifacts,
    useWorktree: task.use_worktree,
    automationsDisabled: task.automations_disabled,
    status: task.archived_at ? 'completed' : 'active',
    // Deliberately no reserved-port field here. This serializer is a
    // per-project read and the ledger lives in the GLOBAL database, so
    // reporting ports made every task lookup depend on a second database - and
    // `matches.map(toData)` below turned that into one global query per matched
    // task. `kangentic_check_dev_ports` answers the question properly, and
    // probes each port besides.
  });

  if (matches.length === 0) {
    return {
      success: true,
      message: 'No task found for current context.',
      data: null,
    };
  }

  // The agent reads the message, never `data`, so everything it needs is in the
  // text: the same task line find_task prints, then the Knowledge Graph's lines.
  const doneLaneIds = new Set(allSwimlanes.filter((swimlane) => swimlane.role === 'done').map((swimlane) => swimlane.id));
  const knowledge = await taskKnowledgeFor(
    context.readTaskKnowledge,
    matches.map((task) => ({ id: task.id, finished: task.archived_at !== null || doneLaneIds.has(task.swimlane_id) })),
  );
  const descriptionChars = descriptionCharsFor(matches.length);
  const blockOf = (task: Task): string =>
    [taskLine(task, columnOf(task), paths), ...taskDescriptionLines(task, descriptionChars), ...taskIssueLines(task), ...taskArtifactLines(task), ...(knowledge.linesByTask.get(task.id) ?? [])].join('\n');
  const withKnowledge = (task: Task) => ({ ...toData(task), knowledge: knowledge.knowledgeByTask.get(task.id) ?? null });
  const notes = knowledge.notes.length > 0 ? `\n${knowledge.notes.join('\n')}` : '';

  if (matches.length === 1) {
    const task = matches[0];
    return {
      success: true,
      message: `${ownTaskNote}Current task:\n${blockOf(task)}${notes}`,
      data: withKnowledge(task),
    };
  }

  return {
    success: true,
    message: `Ambiguous: ${matches.length} tasks match the current context. Disambiguate with displayId.\n${matches.map(blockOf).join('\n')}${notes}`,
    data: matches.map(withKnowledge),
  };
};
