import path from 'node:path';
import { claudeHomeDir } from './claude-json-lock';
import { resolveClaudeTranscriptFile } from './transcript-locator';
import { isConfirmedMissing, namesAFileHere } from '../../shared/confirmed-missing';
import { listProjectFolders, noFolderHolds } from '../../shared/project-folders';
import { hostPathForTarget, isPlainIdName, type CliPlace, type SshCliPlace } from '../../shared/cli-target';
import { isSamePath } from '../../../shared/paths';
import type { ConversationGoneAnswer, ConversationGoneRefusal } from '../../../../shared/types';

/**
 * Prove that Claude can no longer resume a conversation: its transcript is
 * gone from every place Claude could look. Claude Code deletes transcripts
 * older than `cleanupPeriodDays` (30 by default), and a `--resume` of one then
 * prints "No conversation found" and exits.
 *
 * Every step refuses on anything short of proof, which resumes exactly as
 * before, and names itself in the answer for the launch report:
 *
 *  1. One of the reported paths is absolute and names this conversation's
 *     file (`<id>.jsonl`). A path from before a `/clear` fork names another id,
 *     a relative one would resolve against Kangentic's own working folder, and
 *     on Windows a Linux path names no file here.
 *  2. That path fails with ENOENT. Any other error (permission, a locked file)
 *     is not proof.
 *  3. The home this resume runs in holds no `<id>.jsonl`: `claudeHomeDir()`,
 *     which every account's `projects` links to. It is not always the home the
 *     readers look in, since an inherited `CLAUDE_CONFIG_DIR` moves it.
 *  4. The path every reader would open (`resolveClaudeTranscriptFile`, which
 *     finds a conversation filed under a parent folder's slug or any other
 *     project folder of `~/.claude`) fails with ENOENT too.
 *  5. The projects folder two levels above the reported path holds none
 *     either. The immediate parent is not required: Claude removes an emptied
 *     project folder, as it did in the case this was built for.
 *
 * A file under a renamed or sibling worktree's folder means resume, whether or
 * not the CLI would have searched there. A symlinked or junctioned folder is
 * searched too: its entry reads as a link, not a directory, and the stat
 * follows it. One root took 16 to 22 ms over 617 folders, and none is searched
 * until 1 and 2 hold.
 *
 * A projects folder that is itself missing (ENOENT) holds nothing, as long as
 * the other one was searched. An added account whose folder was removed, or
 * whose `projects` link leads nowhere, leaves exactly that, and read as doubt it
 * ran the same failing `--resume` on every Resume (Sentry DESKTOP-7D).
 *
 * For a Claude installed in a WSL distro (`place`), a Linux path it reported is
 * read through the distro's share, and the locator looks in the distro's home.
 * The reported root must be there to search: the distro's own
 * `CLAUDE_CONFIG_DIR` is not known here, so its running home is not either.
 */
export async function proveClaudeConversationGone(params: {
  agentSessionId: string;
  reportedPaths: ReadonlyArray<string>;
  cwd: string;
  place?: CliPlace | null;
}): Promise<ConversationGoneAnswer> {
  const place = params.place ?? null;
  const fileName = `${params.agentSessionId}.jsonl`;
  const reportedPath = params.reportedPaths
    .map((candidate) => hostPathForTarget(candidate, place))
    .find((candidate) => path.isAbsolute(candidate) && path.basename(candidate) === fileName);
  if (!reportedPath || !namesAFileHere(reportedPath)) return refusedBy('no_path');
  if (!(await isConfirmedMissing(reportedPath))) return refusedBy('recorded_path');

  const runningRoot = place ? null : path.join(claudeHomeDir(), 'projects');
  const inRunningHome = runningRoot ? await searchProjectsRoot(runningRoot, fileName) : 'root_missing';
  if (inRunningHome === 'unreadable') return refusedBy('root_unreadable');
  if (inRunningHome === 'may_hold') return refusedBy('running_home');

  // A conversation the readers find anywhere is not gone; one found nowhere
  // resolves to the cwd path, which must then be missing too.
  const readerPath = await resolveClaudeTranscriptFile({ agentSessionId: params.agentSessionId, cwd: params.cwd, place });
  if (!(await isConfirmedMissing(readerPath))) return refusedBy('other_home');

  const reportedRoot = path.dirname(path.dirname(reportedPath));
  const inReportedRoot = runningRoot && isSamePath(reportedRoot, runningRoot)
    ? inRunningHome
    : await searchProjectsRoot(reportedRoot, fileName);
  if (inReportedRoot === 'unreadable') return refusedBy('root_unreadable');
  if (inReportedRoot === 'may_hold') return refusedBy('other_home');
  return inRunningHome === 'empty' || inReportedRoot === 'empty' ? { gone: true } : refusedBy('no_root');
}

/**
 * Whether the home Claude runs in holds the conversation, or could not be searched for it. An
 * inherited `CLAUDE_CONFIG_DIR` moves that home away from the `~/.claude` the readers look in, so
 * their miss alone does not say a launch left nothing. A home with no projects folder holds none,
 * as before a first launch. A `CLAUDE_CONFIG_DIR` set only in the shell's own startup, or inside a
 * WSL distro, is not known here.
 */
export async function claudeRunningHomeMayHold(agentSessionId: string, place: CliPlace | null): Promise<boolean> {
  if (place) return false;
  const answer = await searchProjectsRoot(path.join(claudeHomeDir(), 'projects'), `${agentSessionId}.jsonl`);
  return answer === 'may_hold' || answer === 'unreadable';
}

/**
 * What a projects folder says of one conversation: `empty` when every folder in
 * it was proven not to hold the file, `may_hold` when one does or could not be
 * checked, `root_missing` when there is no such folder (ENOENT and nothing else),
 * `unreadable` for any other failure to open it.
 */
type ProjectsRootAnswer = 'empty' | 'may_hold' | 'root_missing' | 'unreadable';

async function searchProjectsRoot(projectsRoot: string, fileName: string): Promise<ProjectsRootAnswer> {
  // A link whose target is a file is left out of the listing: looking inside it
  // would fail ENOTDIR, which is not proof, and would keep every conversation of
  // the profile from ever counting as gone.
  const folders = await listProjectFolders(projectsRoot);
  if (!folders) return await isConfirmedMissing(projectsRoot) ? 'root_missing' : 'unreadable';
  return await noFolderHolds(folders, fileName) ? 'empty' : 'may_hold';
}

function refusedBy(step: ConversationGoneRefusal): ConversationGoneAnswer {
  return { gone: false, refusedBy: step };
}

/** How long the host gets to look. A slow host is no answer, and the resume goes ahead. */
const HOST_CONVERSATION_PROBE_TIMEOUT_MS = 15_000;

/**
 * The host's own look for a Claude conversation's file, one fixed `sh` script with every value an
 * argument (`$1` the projects folder, `$2` the id). It answers one line:
 *
 *  - `KG:unknown` when no folder is given, or the projects folder, or any folder in it, cannot be
 *    read and searched;
 *  - `KG:present` when any project folder holds `<id>.jsonl`, a link included;
 *  - `KG:absent` only when it looked in every one.
 */
const HOST_CONVERSATION_PROBE_SCRIPT = [
  'root=$1',
  'id=$2',
  'if [ -z "$root" ]; then echo KG:unknown; exit 0; fi',
  'if [ ! -d "$root" ] || [ ! -r "$root" ] || [ ! -x "$root" ]; then echo KG:unknown; exit 0; fi',
  'for folder in "$root"/*; do',
  '  if [ ! -d "$folder" ]; then continue; fi',
  '  if [ ! -r "$folder" ] || [ ! -x "$folder" ]; then echo KG:unknown; exit 0; fi',
  '  if [ -e "$folder/$id.jsonl" ] || [ -L "$folder/$id.jsonl" ]; then echo KG:present; exit 0; fi',
  'done',
  'echo KG:absent',
].join('\n');

/**
 * The projects folder a reported host path names: `<root>/projects/<project>/<id>.jsonl`, absolute and
 * with nothing that climbs, so it follows a `CLAUDE_CONFIG_DIR` whatever shell the host's command runner
 * starts (fish and unknown shells run as `sh -lc`, which skips an interactive rc file). A path whose
 * folder two levels up is not named `projects` is not one Claude wrote, and names no folder to search.
 */
function projectsRootOfHostPath(candidate: string, fileName: string): string | null {
  if (!candidate.startsWith('/') || path.posix.basename(candidate) !== fileName) return null;
  if (candidate.split('/').some((segment) => segment === '..' || segment === '.')) return null;
  const projectsRoot = path.posix.dirname(path.posix.dirname(candidate));
  return path.posix.basename(projectsRoot) === 'projects' ? projectsRoot : null;
}

/**
 * Prove a Claude conversation gone on an SSH host, by the host's own look (`HOST_CONVERSATION_PROBE_SCRIPT`
 * through `place.files.runCommand`, a call every helper version answers). This computer's mirror is
 * never read: a copy here is what has arrived so far, never proof (`.claude/rules/ssh-remote.md`).
 *
 * The projects folder comes from a path the agent reported, as on this computer, and with none
 * reported there is no proof. Claude's default folder is never searched: the helper's command runner
 * may skip the rc file that sets the agent's `CLAUDE_CONFIG_DIR`, so an empty default there would
 * replace a resume whose conversation is somewhere else. Anything short of `KG:absent` with exit 0, a
 * failed ask, a timeout or an error included, is false.
 */
export async function proveClaudeConversationGoneOnHost(params: {
  agentSessionId: string;
  reportedHostPaths: ReadonlyArray<string>;
  place: SshCliPlace;
}): Promise<boolean> {
  const files = params.place.files;
  if (!files || !isPlainIdName(params.agentSessionId)) return false;
  const fileName = `${params.agentSessionId}.jsonl`;
  const projectsRoot = params.reportedHostPaths.map((candidate) => projectsRootOfHostPath(candidate, fileName)).find((candidate) => candidate !== null);
  if (!projectsRoot) return false;
  try {
    const result = await files.runCommand({
      file: 'sh',
      args: ['-c', HOST_CONVERSATION_PROBE_SCRIPT, 'kangentic-claude-conversation', projectsRoot, params.agentSessionId],
      timeoutMs: HOST_CONVERSATION_PROBE_TIMEOUT_MS,
    });
    return !result.error && !result.timedOut && result.code === 0 && result.stdout.trim() === 'KG:absent';
  } catch (error) {
    // report-ok: a host that could not be asked (a dropped link, a host that never answered) is no
    // proof, and the resume goes ahead as it always did. The guard reads false as `unknown`.
    console.warn(`[SESSION_LIFECYCLE] Host conversation probe failed for ${params.agentSessionId.slice(0, 8)}: ${error instanceof Error ? error.name : 'unknown'}`);
    return false;
  }
}
