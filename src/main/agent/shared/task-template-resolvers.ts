import type { AutomationTrigger, Task } from '../../../shared/types';
import { sanitizeForPty } from '../../shared/paths';
import { TASK_TEMPLATE_VAR_NAMES, type TaskTemplateVarName } from '../../../shared/templates/task-template-vars';
import { agentPathsForProjectPath } from '../../remote/host-paths';
import { buildTaskXml, buildWorkflowXml, type WorkflowXmlInput } from './prompt-xml';
import { artifactPlatformOf } from '../../../shared/artifacts/artifact-platforms';
import { artifactDisplayName } from '../../../shared/artifacts/task-artifacts';
import { isPullRequestLink } from '../../../shared/issue-links/issue-reference';
import { issueLinkServers } from '../../issue-links/issue-link-servers';
import { designGuideBlock } from '../../artifacts/design-guide-block';

/** A task's first linked issue that is not a pull request (#1369). */
function firstIssueLink(task: Pick<Task, 'issue_links'>): Task['issue_links'][number] | undefined {
  const links = task.issue_links ?? [];
  if (links.length === 0) return undefined;
  const servers = issueLinkServers();
  return links.find((link) => !isPullRequestLink(link.url, servers));
}

/**
 * A task's artifacts as a prompt shows them: the link, what it is called, and
 * the platform when Kangentic recognises it. Names go through the same PTY
 * sanitiser as the title, since they are single-line text a person typed.
 */
function describeArtifacts(task: Pick<Task, 'artifacts'>): Array<{ url: string; name: string; platform: string | null }> {
  return (task.artifacts ?? []).map((artifact) => ({
    url: artifact.url,
    name: sanitizeForPty(artifactDisplayName(artifact)),
    platform: artifactPlatformOf(artifact.url)?.name ?? null,
  }));
}

/**
 * Everything a task-template resolver needs. `defaultBaseBranch` is the
 * caller-resolved effective default (board config -> project/global config ->
 * 'main'; see resolveDefaultBaseBranch in
 * src/main/ipc/handlers/git-stats-capture.ts), never re-derived here so every
 * call site resolves {{baseBranch}} identically. `attachmentPaths` is the
 * task's attachment file paths, already resolved by the caller.
 *
 * `devPort` is the task's leased dev-server port, likewise READ by the caller
 * (devPortRepository.getByTaskId / getDevPortForTask). It is passed in rather
 * than looked up here for two reasons: resolvers stay pure functions of their
 * context, so the parity test can exercise them with plain objects and no
 * database; and, more importantly, allocation must never happen here.
 * `executeAction` builds one vars object that feeds send_command / run_script /
 * webhook as well, and transition-engine.ts builds it at two call sites, so a
 * resolver that allocated lazily would be a side effect fanning out across all
 * of them with a real double-allocation risk. Nothing here allocates: a task
 * has a port only once its agent asked for one via kangentic_reserve_dev_ports,
 * so `devPort` is null for most tasks and that is the normal state.
 * See .claude/rules/task-template-vars-parity.md clause 7.
 *
 * `projectPath` is the only keyword resolved straight from the open project's
 * checkout rather than from a task field ({{baseBranch}} also reads project
 * scope, but through the caller-resolved `defaultBaseBranch` above, and only
 * when the task sets no override). It is `string | null` (null with no project
 * open) rather than optional, so a TSC-CHECKED call site that forgets to pass
 * it fails the build instead of silently resolving empty. That guarantee stops
 * at `src/`: tsconfig excludes `tests/`, so a test building this context by
 * hand can omit the field and get '' - the same latitude the pre-existing
 * `devPort` cases in task-template-vars-parity.test.ts already take. Do not
 * confuse it with the raw-read {{worktreePath}}: {{worktreePath}} is where the
 * task is isolated (empty when it has none) and must never fall back to the
 * project path (clause 5); {{projectPath}} is always the main checkout.
 */
export interface TaskTemplateContext {
  task: Task;
  defaultBaseBranch: string;
  attachmentPaths: string[];
  devPort: number | null;
  projectPath: string | null;
  /**
   * The project's display name. One line in the engine factory, which already
   * reads `projectRepo.getById(projectId)` for `default_agent` and drops the
   * rest of the row.
   */
  projectName: string | null;
  /**
   * The move, when there is one. A spawn prompt is not a move, so these are
   * null there and the picker does not offer the four keywords that read them
   * (see `contexts` in `task-template-vars.ts`). `column` is the column the
   * automation BELONGS to, which equals `toColumn` on enter and `fromColumn` on
   * exit; it exists separately so a row can name itself without knowing which
   * end it is on.
   */
  move: {
    column: string;
    fromColumn: string | null;
    toColumn: string | null;
    trigger: AutomationTrigger;
  } | null;
  /**
   * The agent's final message of the turn that just ended, full text, read by
   * the turn-end runner from the session whose turn it was. Absent everywhere
   * else (on enter and exit there is no turn behind the run), which resolves
   * `{{agentReply}}` empty.
   */
  agentReply?: string | null;
  /**
   * A workflow task's workflow facts, read by the caller
   * (`readWorkflowPromptFacts`). Null for an ordinary task, which resolves
   * `{{workflow_xml}}` empty. Required, not optional, for the reason
   * `projectPath` is: the picker offers the variable in every context, so a
   * call site that forgot it would resolve it empty with nothing to say so.
   */
  workflow: WorkflowXmlInput | null;
  /**
   * The design guide as Settings > Artifacts holds it, or the default, read by
   * the caller (`configuredDesignGuide`). Required for the reason `projectPath` is: a
   * call site that forgot it would resolve `{{design_guide}}` empty, and a
   * column's agent would draw without the guide with nothing to say so.
   */
  designGuide: string | null;
}

type TaskTemplateResolver = (ctx: TaskTemplateContext) => string;

/**
 * One resolver per keyword in TASK_TEMPLATE_VAR_NAMES. The Record<keyof>
 * shape makes an unresolved keyword a compile error, not a silent gap.
 */
export const TASK_TEMPLATE_RESOLVERS: Record<TaskTemplateVarName, TaskTemplateResolver> = {
  // Raw description (not sanitizeForPty'd) so multi-line markdown content
  // survives end to end - quoteArg's `multiline: true` opt-in keeps newlines
  // through shell delivery. The legacy {{description}} prose var stays
  // sanitized so user-customized single-line templates don't break.
  task_xml: ({ task }) => buildTaskXml({
    title: sanitizeForPty(task.title),
    description: task.description,
    artifacts: describeArtifacts(task),
  }),
  // A leading newline so it sits on its own line after `{{task_xml}}` in the
  // default prompt; empty (and dropped) for a task outside a workflow.
  workflow_xml: ({ workflow }) => (workflow ? `\n${buildWorkflowXml(workflow)}` : ''),
  title: ({ task }) => sanitizeForPty(task.title),
  description: ({ task }) => {
    const clean = sanitizeForPty(task.description);
    return clean ? `: ${clean}` : '';
  },
  taskId: ({ task }) => task.id,
  taskNumber: ({ task }) => String(task.display_id),
  // Coalesced here rather than at each call site so every consumer sees the
  // same '' for "no project open". That empty value is flag-shaped under
  // drop-and-collapse (clause 6); docs/architecture/automations/transition-engine.md documents how it
  // fails, below the Template Variables table.
  projectPath: ({ projectPath }) => projectPath ?? '',
  projectName: ({ projectName }) => projectName ?? '',
  // Raw reads: empty is correct for a task with no worktree/branch, and must
  // not fall back to a project-level default the way {{baseBranch}} does.
  worktreePath: ({ task }) => task.worktree_path || '',
  branchName: ({ task }) => task.branch_name || '',
  // The fix: an unset per-task override falls through to the effective
  // project default instead of resolving empty.
  baseBranch: ({ task, defaultBaseBranch }) => task.base_branch || defaultBaseBranch || 'main',
  prUrl: ({ task }) => task.pr_url || '',
  prNumber: ({ task }) => (task.pr_number ? String(task.pr_number) : ''),
  // Raw reads, every one, per clause 5: empty is the correct answer for a task
  // with no PR, no tracker link and no labels, and none of them has a
  // project-level value to fall back to.
  prState: ({ task }) => task.pr_state || '',
  // The import origin first, so an imported task keeps the value scripts and
  // webhooks already read; then the first linked issue (#1317). Its bare id
  // (`1089`, never `#1089`), the same shape an import's external id has. A pull
  // request linked as an issue (#1369) is skipped: its number names no issue.
  issueKey: ({ task }) => task.external_id || firstIssueLink(task)?.issue_id || '',
  issueUrl: ({ task }) => task.external_url || firstIssueLink(task)?.url || '',
  // Comma-space, not comma: this is prose going into a message or a webhook
  // body, read by a person or an agent, not a machine-parsed list.
  //
  // `?? []` rather than a bare dereference, matching every sibling resolver's
  // `|| ''`. The schema column is NOT NULL and the repository always parses it,
  // so a real row has an array; a Task assembled BY HAND does not, and
  // `tsconfig` excludes `tests/`, so nothing catches that at build time. Empty
  // is the honest answer for a task with no labels either way.
  labels: ({ task }) => (task.labels ?? []).join(', '),
  attachments: ({ attachmentPaths }) => (attachmentPaths.length > 0 ? `\n${attachmentPaths.join('\n')}` : ''),
  // One per line like {{attachments}}, each `name: link`. The default prompt
  // needs no {{artifacts}}: `{{task_xml}}` already carries them.
  artifacts: ({ task }) => {
    const artifacts = describeArtifacts(task);
    return artifacts.length > 0 ? `\n${artifacts.map((artifact) => `${artifact.name}: ${artifact.url}`).join('\n')}` : '';
  },
  // The task's lowest RESERVED port, or empty when it has reserved none -
  // which is the normal state, since nothing is reserved until something asks
  // (see kangentic_reserve_dev_ports). A raw read, like {{worktreePath}} and
  // {{branchName}}: it never falls back to a project-level value, because
  // inheriting another task's port is the collision this exists to prevent.
  //
  // Know what empty MEANS for a flag-shaped template, because it is not a
  // graceful fallback: drop-and-collapse turns `--port {{port}}` into a bare
  // `--port` with no value, which most CLIs reject. Prefer letting the agent
  // reserve and use a port itself over templating one in, unless the task is
  // known to hold a reservation.
  port: ({ devPort }) => (devPort != null ? String(devPort) : ''),
  // The same tagged block a note from the Artifacts view carries, so the guide's
  // delivery record reads either (`artifacts/design-guide-delivery.ts`).
  design_guide: ({ designGuide }) => (designGuide ? designGuideBlock(designGuide) : ''),
  // The move. Empty outside one, which is why the picker does not offer these
  // in a spawn prompt: a value that is always empty is worse than absent.
  // `fromColumn` is also legitimately empty for a task born into a column
  // rather than moved into one.
  column: ({ move }) => move?.column ?? '',
  fromColumn: ({ move }) => move?.fromColumn ?? '',
  toColumn: ({ move }) => move?.toColumn ?? '',
  trigger: ({ move }) => move?.trigger ?? '',
  // Verbatim, newlines kept: it is prose for the next agent, and the delivery
  // path (bracketed paste) carries line breaks intact.
  agentReply: ({ agentReply }) => agentReply ?? '',
  // Offered only in a workflow agent's first message, which has no task and is
  // resolved by `buildWorkflowAgentFirstMessage`
  // (src/main/workflows/workflow-agent-prompt.ts). A task template never sees them.
  columns: () => '',
  brief_xml: () => '',
};

/**
 * The context as what reads these variables sees it. For a remote project that is the host: the agent a prompt goes
 * to, and the `run_script` a row runs, both work there, so a path of this computer's stand-in would name nothing.
 * The one place every prompt and automation passes through, so no call site maps a path of its own.
 */
function asSeenWhereTheAgentWorks(ctx: TaskTemplateContext): TaskTemplateContext {
  if (!ctx.projectPath) return ctx;
  const paths = agentPathsForProjectPath(ctx.projectPath);
  if (paths.location === 'local') return ctx;
  return {
    ...ctx,
    projectPath: paths.projectFolder,
    attachmentPaths: ctx.attachmentPaths.map((attachmentPath) => paths.toAgent(attachmentPath)),
    task: { ...ctx.task, worktree_path: paths.toAgent(ctx.task.worktree_path) },
  };
}

/** Resolve every task template variable for the given context. */
export function resolveTaskTemplateVars(ctx: TaskTemplateContext): Record<string, string> {
  const seen = asSeenWhereTheAgentWorks(ctx);
  const vars: Record<string, string> = {};
  for (const name of TASK_TEMPLATE_VAR_NAMES) {
    vars[name] = TASK_TEMPLATE_RESOLVERS[name](seen);
  }
  return vars;
}
