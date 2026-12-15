import fs from 'node:fs';
import path from 'node:path';
import { claudeProjectSlug } from './transcript-parser';

/** A conversation id as Claude makes one (a UUID). Anything else is not used as a file name. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * Where one Claude home holds the conversation's transcript: under the folder for `cwd`, or, for a
 * conversation that last ran in another folder, under whichever project folder holds that id. Null
 * when the home holds none.
 *
 * The readers' locator (`transcript-locator.ts`) looks in `~/.claude` alone and remembers a miss. A
 * carry asks about a home it names, just before it writes there.
 */
export async function findTranscriptInHome(home: string, cwd: string, agentSessionId: string): Promise<string | null> {
  const fileName = `${agentSessionId}.jsonl`;
  const projectsFolder = path.join(home, 'projects');
  const expected = path.join(projectsFolder, claudeProjectSlug(cwd), fileName);
  // report-ok: no transcript under this folder is the answer, and the other folders are tried.
  if (await fs.promises.stat(expected).then((stats) => stats.isFile(), () => false)) return expected;
  let projectFolders: string[];
  try {
    projectFolders = await fs.promises.readdir(projectsFolder);
  } catch {
    // report-ok: a home with no projects folder to list holds no transcript to carry.
    return null;
  }
  for (const projectFolder of projectFolders) {
    const candidate = path.join(projectsFolder, projectFolder, fileName);
    // report-ok: a project folder that does not hold this conversation is the answer.
    if (await fs.promises.stat(candidate).then((stats) => stats.isFile(), () => false)) return candidate;
  }
  return null;
}
