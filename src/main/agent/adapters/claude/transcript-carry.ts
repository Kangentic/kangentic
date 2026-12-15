import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isSamePath } from '../../../shared/paths';
import { renameWithRetry } from '../../../fs/directory-move';
import type { ConversationCarryInput } from '../../../accounts/account-support';
import { builtinClaudeHomeDir } from './claude-json-lock';
import { findTranscriptInHome, SESSION_ID_PATTERN } from './home-transcript';
import { carryClaudePlanFiles } from './plan-carry';

/**
 * A conversation held only in `~/.claude`, copied into the home its resume reads (Sentry
 * DESKTOP-7D, GitHub #1269).
 *
 * Every account's `projects` links to the default home's, so a resume finds its conversation
 * whichever account it runs on. The default home is an inherited `CLAUDE_CONFIG_DIR` when there is
 * one. A conversation written before that variable was set is in `~/.claude`, where Claude no
 * longer looks: it answers "No conversation found with session ID". With the transcript copied
 * under the same project folder name it resumes with its history (measured on 2.1.347,
 * `scripts/probe-claude-plan-tool-approval.js --carry-transcript`).
 *
 * Adds only what is missing and leaves the source as it is. The conversation's own folder (its
 * subagents' transcripts and tool results) goes first and the transcript last, by a rename, so a
 * transcript in the target is always whole.
 */
export async function carryClaudeTranscript(input: ConversationCarryInput, builtinHome = builtinClaudeHomeDir()): Promise<void> {
  if (!SESSION_ID_PATTERN.test(input.agentSessionId) || isSamePath(builtinHome, input.defaultHome)) return;
  if (await findTranscriptInHome(input.defaultHome, input.cwd, input.agentSessionId)) return;
  const source = await findTranscriptInHome(builtinHome, input.cwd, input.agentSessionId);
  if (!source) return;

  const targetFolder = path.join(input.defaultHome, 'projects', path.basename(path.dirname(source)));
  await fs.promises.mkdir(targetFolder, { recursive: true });
  const sourceFolder = path.join(path.dirname(source), input.agentSessionId);
  // report-ok: a conversation with no subagents and no saved tool results has no folder of its own.
  if (await fs.promises.stat(sourceFolder).then((stats) => stats.isDirectory(), () => false)) {
    await fs.promises.cp(sourceFolder, path.join(targetFolder, input.agentSessionId), { recursive: true, force: false });
  }
  const partial = path.join(targetFolder, `${input.agentSessionId}.${randomUUID()}.partial`);
  try {
    await fs.promises.copyFile(source, partial);
    // Windows holds a file that was just written while a scanner reads it.
    await renameWithRetry(partial, path.join(targetFolder, path.basename(source)));
  } catch (error) {
    // report-ok: the copy's own failure is thrown below. A `.partial` left behind is a file Claude never reads.
    await fs.promises.rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Claude's `carryConversation`: the transcript first, since the plan carry reads the slug from it. */
export async function carryClaudeConversation(input: ConversationCarryInput): Promise<void> {
  await carryClaudeTranscript(input);
  await carryClaudePlanFiles(input);
}
