/**
 * Send a comment on picked Changes panel lines to the task's agent: pasted
 * into the agent when one is running, else held for the task's next agent
 * (src/main/held-messages), as `sendFailedPrChecks` does. Nothing is stored
 * beyond the held message: a sent comment leaves the panel.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IpcContext } from '../ipc/ipc-context';
import type { ChangesCommentInput, ChangesCommentResult, ChangesCommentView } from '../../shared/types';
import { getProjectRepos, resolveProjectContext } from '../ipc/helpers/project-repos';
import { translatePasteSubmitError } from '../ipc/helpers/paste-error-message';
import { pathForAgent, sessionCaptureDir } from '../ipc/helpers/session-captures';
import { PasteSubmitError } from '../pty/terminal-submit';
import { agentRegistry } from '../agent/agent-registry';
import { holdTaskMessage } from '../held-messages/held-messages';
import { taskSendTarget } from '../held-messages/send-target';
import { MOVE_MESSAGE_MAX_CHARS } from '../agent/commands/move-message-limit';
import { remoteGitRunnerFor } from '../git/remote-git';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { buildChangesCommentPayload, PICKED_DIFF_INLINE_LIMIT } from './comment-payload';

const VIEWS: readonly ChangesCommentView[] = ['working', 'staged', 'branch', 'commit'];
/** Kept free under the hold limit beyond the measured skeleton. */
const MESSAGE_SLACK_CHARS = 200;

/** The renderer's input, checked: every field a string of the right shape. */
function checkedInput(input: ChangesCommentInput): ChangesCommentInput {
  const isText = (value: unknown): value is string => typeof value === 'string';
  if (!input || !isText(input.file) || !isText(input.lines) || !isText(input.diff) || !isText(input.comment)) {
    throw new RefusalError('The comment is missing its lines');
  }
  if (!VIEWS.includes(input.view)) throw new RefusalError('The comment is missing its lines');
  if (input.comment.trim().length === 0) throw new RefusalError('Write a message first');
  const commit = isText(input.commit) && /^[0-9a-f]{4,64}$/i.test(input.commit) ? input.commit : null;
  return { ...input, commit };
}

/** The most characters the diff may take so the whole message fits under the hold cap. */
function inlineDiffBudget(input: ChangesCommentInput, branch: string | null): number {
  const skeleton = buildChangesCommentPayload({ ...input, diff: '' }, { branch });
  return Math.max(0, MOVE_MESSAGE_MAX_CHARS - skeleton.length - MESSAGE_SLACK_CHARS);
}

/** A long picked diff written next to the session's other captures: where it is, and how the agent names it. */
interface SpilledDiff {
  absolutePath: string;
  agentPath: string;
}

async function spillDiff(context: IpcContext, projectRoot: string, sessionId: string, diff: string): Promise<SpilledDiff> {
  const captureDir = sessionCaptureDir(projectRoot, sessionId);
  await fs.promises.mkdir(captureDir, { recursive: true });
  // A random part, so two comments sent in the same millisecond never share a file.
  const absolutePath = path.join(captureDir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-changes.txt`);
  await fs.promises.writeFile(absolutePath, diff, 'utf-8');
  const agentCwd = context.sessionManager.getSessionCommandCwd(sessionId) ?? projectRoot;
  return { absolutePath, agentPath: pathForAgent(agentCwd, absolutePath).split(path.sep).join('/') };
}

export async function sendChangesComment(
  context: IpcContext,
  taskId: string,
  rawInput: ChangesCommentInput,
  projectId?: string | null,
): Promise<ChangesCommentResult> {
  const input = checkedInput(rawInput);
  const { projectId: resolvedProjectId, projectPath } = resolveProjectContext(context, projectId);
  if (!resolvedProjectId || !projectPath) throw new RefusalError('No project is open');
  const repos = getProjectRepos(context, resolvedProjectId);
  const task = repos.tasks.getById(taskId);
  if (!task) throw new RefusalError('Task not found');
  // No agent runs in Done, so a comment there would reach none. holdTaskMessage
  // refuses the same, and a leftover session must not take it either.
  if (task.archived_at !== null || repos.swimlanes.getById(task.swimlane_id)?.role === 'done') {
    throw new RefusalError(`Task #${task.display_id} is in Done, where no agent runs. Move it out of Done first.`);
  }
  const branch = task.branch_name ?? null;

  const target = taskSendTarget(context, taskId);
  if (target.kind === 'hold') {
    // A held message is replayed into an opening message, so the diff is cut to its cap.
    const message = buildChangesCommentPayload(input, { branch, diffBudget: inlineDiffBudget(input, branch) });
    const outcome = holdTaskMessage(context, { projectId: resolvedProjectId, taskId, message, sentToSession: target.sessionId });
    if (outcome.status === 'refused') throw new RefusalError(outcome.error);
    // A starting agent gets it in a moment, so it is no message for the next one.
    return { outcome: target.starting ? 'sent' : 'held' };
  }
  const { sessionId } = target;

  // A project on a host runs its agent there, where a file written on this
  // computer does not exist, so its long diff goes inline, cut to the cap.
  const isRemoteProject = remoteGitRunnerFor(projectPath) !== null;
  const spilled = input.diff.length > PICKED_DIFF_INLINE_LIMIT && !isRemoteProject
    ? await spillDiff(context, projectPath, sessionId, input.diff)
    : null;
  const payload = spilled
    ? buildChangesCommentPayload(input, { branch, diffFile: spilled.agentPath })
    : buildChangesCommentPayload(input, { branch, diffBudget: isRemoteProject ? inlineDiffBudget(input, branch) : undefined });
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  const verifier = adapter?.getSubmissionVerifier?.('paste') ?? undefined;
  try {
    await context.terminalSubmit.submitContent(sessionId, payload, {
      bracketed: true,
      source: 'changes-comment',
      // A person's own message about lines they picked.
      origin: 'person',
      verifier,
    });
  } catch (caught) {
    // A paste that never went leaves no file behind for nothing to read.
    if (spilled) {
      // report-ok: removing an unread capture file; a miss leaves one file the session's cleanup removes
      await fs.promises.rm(spilled.absolutePath, { force: true }).catch(() => undefined);
    }
    if (caught instanceof PasteSubmitError) {
      // refusal-wrap-ok: classified as the paste engine's own refusal just above.
      throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
    }
    throw caught;
  }
  return { outcome: 'sent' };
}
