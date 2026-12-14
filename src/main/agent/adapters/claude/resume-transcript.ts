import fs from 'node:fs';
import path from 'node:path';
import { recordsHoldAMessage, TURN_SCAN_HEAD_BYTES } from './background-sessions';
import { claudeResumeFolderNames } from './transcript-locator';
import type { CliPlace } from '../../shared/cli-target';
import type { ResumeTranscriptFacts } from '../../../../shared/types';

/**
 * Two facts about a transcript on disk, for the report of a resume Claude
 * refused anyway (Sentry DESKTOP-7D). A stat says the file is there. It cannot
 * say whether Claude's own `--resume` from this cwd reads that folder, or
 * whether the file holds a conversation. Report only: neither may decide a
 * resume (`AgentAdapter.describeResumeTranscript`).
 */
export async function describeClaudeResumeTranscript(
  params: { transcriptPath: string; cwd: string; place: CliPlace | null },
): Promise<ResumeTranscriptFacts> {
  const [folder, messages] = await Promise.all([
    folderOf(params.transcriptPath, params.cwd, params.place),
    messagesIn(params.transcriptPath),
  ]);
  return { folder, messages };
}

/**
 * By the folder's name, not its path: an agent account's home keeps its own
 * `projects` folder, and the report's `resume_account` already says when that
 * home changed. A file outside a `projects` folder is no layout this knows.
 */
async function folderOf(transcriptPath: string, cwd: string, place: CliPlace | null): Promise<ResumeTranscriptFacts['folder']> {
  const folder = path.dirname(transcriptPath);
  if (path.basename(path.dirname(folder)) !== 'projects') return 'unknown';
  const readFolders = (await claudeResumeFolderNames(cwd, place)).map((name) => comparableName(name, place));
  return readFolders.includes(comparableName(path.basename(folder), place)) ? 'cwd' : 'other';
}

/** A folder name as the file system that holds it tells names apart: a distro's (`place`) is Linux's. */
function comparableName(name: string, place: CliPlace | null): string {
  return place || process.platform === 'linux' ? name : name.toLowerCase();
}

/**
 * Reads at most `TURN_SCAN_HEAD_BYTES`. `no` needs the whole file read: past
 * the bound, a first record too long to parse here may be a message.
 */
async function messagesIn(transcriptPath: string): Promise<ResumeTranscriptFacts['messages']> {
  try {
    const handle = await fs.promises.open(transcriptPath, 'r');
    try {
      const buffer = Buffer.alloc(TURN_SCAN_HEAD_BYTES);
      let filled = 0;
      let reachedEnd = false;
      while (!reachedEnd && filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
        reachedEnd = bytesRead === 0;
        filled += bytesRead;
      }
      if (recordsHoldAMessage(buffer.toString('utf8', 0, filled))) return 'yes';
      return reachedEnd ? 'no' : 'unknown';
    } finally {
      await handle.close();
    }
  } catch {
    // report-ok: a file another program holds or that went away since its stat is `unknown`, which
    // the resume's own report says. The resume goes ahead either way.
    return 'unknown';
  }
}
