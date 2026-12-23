/**
 * A task's git worktree on an SSH host (#913). The repository of a remote project is on the host, so the
 * worktree is made there, with the host's own git, by one short `sh` script the helper runs. Nothing about
 * it touches this computer's git: this computer holds an empty stand-in folder for the worktree at the same
 * path under the project's shell folder (`<shell>/.kangentic/worktrees/<n>`, or `<n>-<id8>`), which is what the task row
 * records. `isUnderLocalRoot` and `localPathToHost` then map it to the host's folder, so every place that
 * turns a task's folder into the agent's working directory works as it does for a local task, and a check
 * that the folder exists finds it.
 *
 * What it does on the host, in order: check the folder is the top of a plain repository with a commit,
 * fetch the base branch (best effort, never prompting), pick the start point the way a local task does
 * (`origin/<base>` when the fetch landed it, else the local branch, else the remote one), settle the folder,
 * `git worktree add`, and mark the worktree with the task's id. A branch the task already has is attached,
 * not recreated. The branch is kept when the worktree is removed, as a local Done move keeps it.
 *
 * Whose a folder is (#1194). `<n>` is the task's number on one board, and two installations with boards of
 * their own can share a folder on a host, so both have a 5. Every worktree therefore holds its task's id in
 * `kangentic-task`, in its own git admin folder, where `git status` never shows it and git deletes it with
 * the worktree. Every script reads it (`OWNER_FUNCTIONS`) before it clears, reuses, counts or removes. A
 * folder that is another task's, or that nothing proves to be this one's, is left as it is. Only a task's
 * first creation may land in another folder. Later the conversation is filed under the folder's path, so a
 * folder that turns out not to be the task's refuses the start.
 *
 * Not done on a host: the sparse checkout that leaves `.claude/commands/` out, the node_modules link, the
 * files copied from the project root, and the Post-Worktree Script. The last is shell text for this
 * computer, so it never runs here (`WorktreeManager.runWorktreeInitScript`).
 *
 * Main only: it reports a removal it refuses through `remote-report.ts`, which reaches Sentry.
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { localPathToHost, type SshCliPlace } from '../agent/shared/cli-target';
import { computeAutoBranchName, slugify } from '../../shared/utils/slugify';
import { storedWorktreeChoice, taskUsesWorktree } from '../../shared/git/worktree-choice';
import { isSafeBranchName } from '../git/push-command';
import { numberTakenFolderFor, taskWorktreeFolderFor, taskWorktreePathFor, worktreesRootFor } from '../git/task-worktree-folder';
import { HOOK_OUTPUT_LOG_CHARS } from '../git/worktree-add';
import { TASK_MARK_FILE } from '../git/worktree-task-mark';
import { WorktreeNotOursError } from '../git/remote-worktree';
import type { RemoteWorktreeBackend, RemoteWorktreeOwnership, RemoteWorktreeRemoval, RemoteWorktreeResolver, RemoteWorktreeTask, WorktreeOwner } from '../git/remote-worktree';
import type { EnsureWorktreeResult } from '../git/worktree-manager';
import type { HostCommandRequest, HostCommandResult } from './protocol/messages';
import { remoteHostReporter } from './remote-report';
import { RefusalError } from '../../shared/error-reporting/refusal';

const CREATE_TIMEOUT_MS = 240_000;
const REMOVE_TIMEOUT_MS = 60_000;
const OWNERSHIP_TIMEOUT_MS = 30_000;
const LINE_PREFIX = 'KG:';

/** Prints a reason as one `KG:error:` line and stops. */
const FAIL_FUNCTION = `fail() { printf 'KG:error:%s\\n' "$(printf '%s' "$1" | tr '\\n\\r' '  ')"; exit 3; }`;

/**
 * Whose a worktree folder is. "owner_of <folder> <task id> <branch> <mark>" sets "owned" to one of:
 *
 * - "ours": marked with the task's id, or not marked and on the branch given. The second is marked when <mark> is 1.
 * - "other-task": marked with another id.
 * - "other-branch": not marked, and on another branch ("current") or none. Older versions marked nothing.
 * - "free": nothing there, or an empty folder.
 * - "husk": files that are no worktree. Nothing says whose they are.
 * - "unreadable": there, and git or the shell cannot read it. Never an answer about whose it is.
 *
 * The folder must be the top of its own worktree first, or git would answer for the repository around it.
 *
 * "clear_worktree <folder>" deletes a worktree already found to be the task's. "git worktree remove" drops the
 * mark even when it then fails to delete a file, so everything but ".git" goes first: a removal cut short
 * leaves a folder that still says whose it is, and the retry can finish it.
 */
const OWNER_FUNCTIONS = `
owner_of() {
  owned=unreadable; current=
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then owned=free; return 0; fi
  if [ ! -d "$1" ]; then owned=husk; return 0; fi
  entries=$(ls -A "$1" 2>/dev/null) || return 0
  if [ ! -e "$1/.git" ] && [ ! -L "$1/.git" ]; then
    if [ -z "$entries" ]; then owned=free; else owned=husk; fi
    return 0
  fi
  here=$(cd "$1" 2>/dev/null && pwd -P) || return 0
  [ "$(cd "$1" && git rev-parse --show-toplevel 2>/dev/null)" = "$here" ] || return 0
  mark_file=$(cd "$1" && git rev-parse --git-path ${TASK_MARK_FILE} 2>/dev/null) || return 0
  held=
  if (cd "$1" && [ -e "$mark_file" ]); then held=$(cd "$1" && cat "$mark_file" 2>/dev/null) || return 0; fi
  if [ -n "$held" ]; then
    if [ "$held" = "$2" ]; then owned=ours; else owned=other-task; fi
    return 0
  fi
  current=$(cd "$1" && git symbolic-ref --short -q HEAD 2>/dev/null)
  if [ -z "$3" ] || [ "$current" != "$3" ]; then owned=other-branch; return 0; fi
  owned=ours
  [ "$4" = 1 ] && mark_worktree "$1" "$2"
  return 0
}
mark_worktree() { (cd "$1" && mark_file=$(git rev-parse --git-path ${TASK_MARK_FILE}) && printf '%s\\n' "$2" > "$mark_file") 2>/dev/null; }
clear_worktree() {
  (cd "$1" && find . ! -name . -prune ! -name .git -exec rm -rf {} +) >/dev/null 2>&1
  [ "$(ls -A "$1" 2>/dev/null)" = .git ] || return 1
  git worktree remove --force "$1" >/dev/null 2>&1 || rm -rf "$1" 2>/dev/null
  git worktree prune >/dev/null 2>&1
  [ ! -e "$1" ]
}`.trim();

/**
 * Arguments are "repo id branch explicit own mode folder spare candidates...". "own" is the branch that proves an
 * unmarked worktree is the task's, empty when none does. "mode" is "first" for a task that never had a
 * worktree, which takes "folder" or "spare", and "recorded" for one that uses "folder" and nothing else. Output is
 * "KG:" lines, and a failure is "KG:error:".
 *
 * A folder is claimed with "mkdir" and no "-p", which only one of two creations can win. A claim is undone with
 * "rmdir", which cannot delete a worktree that someone else's git has written meanwhile. An empty recorded folder
 * younger than a minute may be a claim that git has not filled yet, so the start fails and can be tried again.
 * A creation killed between its claim and git's leaves the folder empty. "spare" holds this task's id, so an
 * older empty one is this task's own leftover and is claimed again. An empty "folder" may be anyone's claim.
 *
 * Another start's "git worktree prune" can delete the record an add is still writing, before git has locked it
 * (beside looping prunes on git 2.43, 88 of 4000 starts failed with one try and 1 of 8000 with two). The add
 * is tried once more in the two shapes that race takes. git removed the folder, or succeeded and left a checkout
 * that cannot be marked, which is cleared since this run made it: the folder is claimed again first. Or git
 * failed writing "locked", before it touches the folder, so the claim still stands. That one is told by the
 * path in git's message, which no translation changes. A refusal that leaves the folder is not tried again. A
 * branch already cut is kept, so the second try attaches to it, and the first failure's words are reported.
 *
 * git runs the repository's post-checkout hook last and exits with the hook's code, so an add that exits non-zero
 * may have finished. "finished" says so only when the folder is the top of its own worktree, not locked, on the
 * task's branch and with no change in it. The ".git" test comes first, or git would answer for the repository around
 * the folder. The exit code and what git wrote then come back as "KG:add-exit:" and "KG:add-said:", for this
 * computer's log only: the second holds the hook's own output.
 */
const CREATE_SCRIPT = `
${FAIL_FUNCTION}
${OWNER_FUNCTIONS}
repo=$1; id=$2; branch=$3; explicit=$4; own=$5; mode=$6; folder=$7; spare=$8; shift 8
first=$1
cd "$repo" 2>/dev/null || fail "The folder $repo does not exist on this host."
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || { echo KG:skip:not-a-repo; exit 0; }
[ -z "$(git rev-parse --show-prefix 2>/dev/null)" ] || { echo KG:skip:not-a-repo; exit 0; }
[ "$(git rev-parse --git-dir 2>/dev/null)" = "$(git rev-parse --git-common-dir 2>/dev/null)" ] || { echo KG:skip:nested-worktree; exit 0; }
git rev-parse --verify --quiet HEAD >/dev/null 2>&1 || { echo KG:skip:no-commits; exit 0; }
fetched=0
if git remote get-url origin >/dev/null 2>&1; then
  GIT_TERMINAL_PROMPT=0 git fetch --quiet origin -- "$first" >/dev/null 2>&1 && fetched=1
fi
resolves() { git rev-parse --verify --quiet "$1^{commit}" >/dev/null 2>&1; }
start=; basename=
for candidate in "$@"; do
  if [ "$candidate" = "$first" ] && [ "$fetched" = 1 ] && resolves "refs/remotes/origin/$candidate"; then start="origin/$candidate"; basename=$candidate; break; fi
  if resolves "refs/heads/$candidate"; then start=$candidate; basename=$candidate; break; fi
  if resolves "refs/remotes/origin/$candidate"; then start="origin/$candidate"; basename=$candidate; break; fi
done
if [ -z "$start" ]; then
  [ "$explicit" = 1 ] && fail "The base branch $first does not exist in the repository on this host."
  start=HEAD; basename=$(git symbolic-ref --short -q HEAD 2>/dev/null)
fi
branch_exists=0
git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null 2>&1 && branch_exists=1
worktrees="$repo/.kangentic/worktrees"
mkdir -p "$worktrees" || fail "Could not make the folder for worktrees in $repo on this host."
refuse() { echo "KG:refused:$1"; echo "KG:folder:$2"; exit 0; }
chosen=
if [ "$mode" = first ]; then
  for name in "$folder" "$spare"; do
    owner_of "$worktrees/$name" "$id" "$own" 0
    if [ "$owned" = ours ]; then
      clear_worktree "$worktrees/$name" || fail "Could not clear $worktrees/$name."
      mkdir "$worktrees/$name" 2>/dev/null && { chosen=$name; break; }
    fi
  done
  if [ -z "$chosen" ]; then
    for name in "$folder" "$spare"; do mkdir "$worktrees/$name" 2>/dev/null && { chosen=$name; break; }; done
  fi
  if [ -z "$chosen" ] && [ -n "$(find "$worktrees/$spare" -prune -mmin +1 2>/dev/null)" ] && rmdir "$worktrees/$spare" 2>/dev/null; then
    mkdir "$worktrees/$spare" 2>/dev/null && chosen=$spare
  fi
  [ -n "$chosen" ] || fail "Could not make $worktrees/$folder or $worktrees/$spare on this host. Both are in use, or the folder cannot be written."
else
  owner_of "$worktrees/$folder" "$id" "$own" 0
  case $owned in
    ours) clear_worktree "$worktrees/$folder" || fail "Could not clear $worktrees/$folder." ;;
    free)
      if [ -d "$worktrees/$folder" ]; then
        [ -n "$(find "$worktrees/$folder" -prune -mmin +1 2>/dev/null)" ] || fail "The folder $worktrees/$folder was only just made, so another start may be using it. Try again in a minute."
        rmdir "$worktrees/$folder" 2>/dev/null
      fi ;;
    unreadable) fail "Git could not read $worktrees/$folder on this host." ;;
    *) refuse "$owned" "$folder" ;;
  esac
  mkdir "$worktrees/$folder" 2>/dev/null || fail "Could not make $worktrees/$folder on this host."
  chosen=$folder
fi
worktree="$worktrees/$chosen"
git worktree prune >/dev/null 2>&1
finished() {
  [ -e "$worktree/.git" ] || return 1
  here=$(cd "$worktree" 2>/dev/null && pwd -P) || return 1
  [ "$(cd "$worktree" && git rev-parse --show-toplevel 2>/dev/null)" = "$here" ] || return 1
  lock_file=$(cd "$worktree" && git rev-parse --git-path locked 2>/dev/null) || return 1
  (cd "$worktree" && [ ! -e "$lock_file" ]) || return 1
  [ "$(cd "$worktree" && git symbolic-ref -q HEAD 2>/dev/null)" = "refs/heads/$branch" ] || return 1
  changes=$(cd "$worktree" && git status --porcelain --untracked-files=all 2>/dev/null) || return 1
  [ -z "$changes" ]
}
add_and_mark() {
  if [ "$1" = 1 ]; then added=$(git worktree add "$worktree" "$branch" 2>&1); else added=$(git worktree add -b "$branch" "$worktree" "$start" 2>&1); fi
  add_exit=$?
  if [ "$add_exit" != 0 ]; then finished || { printf '%s\\n' "$added"; return 1; }; fi
  if mark_worktree "$worktree" "$id"; then
    [ "$add_exit" = 0 ] || printf 'KG:add-exit:%s\\nKG:add-said:%s\\n' "$add_exit" "$(printf '%s' "$added" | tail -c ${HOOK_OUTPUT_LOG_CHARS} | tr '\\n\\r' '  ')"
    return 0
  fi
  clear_worktree "$worktree"
  echo "Could not mark $worktree as this task's."
  return 1
}
cut=1
[ "$branch_exists" = 1 ] && cut=0
if ! out=$(add_and_mark "$branch_exists"); then
  case $out in
    */worktrees/*/locked*) ;;
    *) mkdir "$worktree" 2>/dev/null || { rmdir "$worktree" 2>/dev/null; fail "$out"; } ;;
  esac
  attach=0
  git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null 2>&1 && attach=1
  again=$(add_and_mark "$attach" 2>/dev/null) || { rmdir "$worktree" 2>/dev/null; fail "$out"; }
  out=$again
fi
[ -z "$out" ] || printf '%s\\n' "$out"
echo KG:created
echo "KG:folder:$chosen"
echo "KG:branch:$branch"
if [ "$cut" = 1 ]; then echo "KG:base:$basename"; echo "KG:sha:$(git rev-parse "$branch" 2>/dev/null)"; fi
`.trim();

/**
 * Arguments are "repo worktree id branch". Removes the task's worktree and git's record of it, and keeps the
 * branch. A folder that is not provably the task's is left as it is and answered as "KG:not-ours:". An empty
 * folder is left too, since it may be another creation's claim.
 */
const REMOVE_SCRIPT = `
${FAIL_FUNCTION}
${OWNER_FUNCTIONS}
repo=$1; worktree=$2; id=$3; branch=$4
cd "$repo" 2>/dev/null || fail "The folder $repo does not exist on this host."
owner_of "$worktree" "$id" "$branch" 1
case $owned in
  ours) clear_worktree "$worktree" || fail "Could not remove $worktree." ;;
  free) git worktree prune >/dev/null 2>&1 ;;
  unreadable) fail "Git could not read $worktree on this host." ;;
  *) echo "KG:not-ours:$owned"; exit 0 ;;
esac
echo KG:removed
`.trim();

/** Arguments are "worktree id branch". Says whose the worktree is, and marks one that is the task's and is not marked. */
const OWNERSHIP_SCRIPT = `
${FAIL_FUNCTION}
${OWNER_FUNCTIONS}
owner_of "$1" "$2" "$3" 1
[ "$owned" != unreadable ] || fail "Git could not read $1 on this host."
echo "KG:owner:$owned"
`.trim();

/**
 * Arguments are "worktree id branch", with an empty id when no task is named. Counts what a removal would destroy,
 * which is nothing in a worktree that is another task's. A forced removal follows a count of zero, so a git that
 * fails is an error here, and so is a folder git only reads as part of the repository around it.
 */
const PENDING_SCRIPT = `
${FAIL_FUNCTION}
${OWNER_FUNCTIONS}
worktree=$1
cd "$worktree" 2>/dev/null || fail "The worktree $worktree is not on this host."
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" ] || fail "$worktree is not a worktree git can read on this host."
if [ -n "$2" ]; then
  owner_of "$worktree" "$2" "$3" 0
  case $owned in
    ours) ;;
    other-task|other-branch) echo KG:uncommitted:0; echo KG:branch:; exit 0 ;;
    *) fail "Git could not read $worktree on this host." ;;
  esac
fi
changes=$(git status --porcelain 2>/dev/null) || fail "Git could not read $worktree on this host."
if [ -z "$changes" ]; then count=0; else count=$(printf '%s\\n' "$changes" | wc -l | tr -d ' '); fi
echo "KG:uncommitted:$count"
echo "KG:branch:$(git symbolic-ref --short -q HEAD 2>/dev/null)"
`.trim();

export interface HostWorktreeDeps {
  /** The project's folder on the host. */
  hostRepoPath: string;
  /** The project's shell folder on this computer, where the stand-ins live. */
  shellFolder: string;
  runCommand(request: HostCommandRequest): Promise<HostCommandResult>;
  log?: (line: string) => void;
}

interface ScriptOutput {
  lines: string[];
  error: string | null;
}

function runScriptRequest(script: string, args: string[], cwd: string, timeoutMs: number): HostCommandRequest {
  return { file: 'sh', args: ['-c', script, 'kangentic-worktree', ...args], cwd, timeoutMs };
}

function readScriptOutput(result: HostCommandResult): ScriptOutput {
  if (result.error) return { lines: [], error: result.error };
  if (result.timedOut) return { lines: [], error: 'Git on the host took too long to answer.' };
  const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(LINE_PREFIX)).map((line) => line.slice(LINE_PREFIX.length));
  const failure = lines.find((line) => line.startsWith('error:'));
  if (failure) return { lines, error: failure.slice('error:'.length) };
  if (result.code !== 0) return { lines, error: result.stderr.trim() || `The host's shell exited with ${String(result.code)}.` };
  return { lines, error: null };
}

/** What a `key:value` line of a script's output holds, empty when there is no such line. */
function lineValue(lines: string[], key: string): string {
  return lines.find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1).trim() ?? '';
}

/** A name that starts with a dash would reach the host's git as an option. Refused before anything runs. */
function assertSafeBranches(names: readonly string[]): void {
  for (const name of names) {
    if (!isSafeBranchName(name)) throw new RefusalError(`Could not make the worktree on the host: "${name}" is not a usable branch name.`);
  }
}

/**
 * The host path of a worktree stand-in, only when it is exactly one folder below the project's worktrees
 * folder on the host. The removal script deletes it, so nothing else may reach it.
 */
export function hostWorktreePathFor(localWorktreePath: string, shellFolder: string, hostRepoPath: string): string {
  const roots: SshCliPlace['roots'] = [{ local: shellFolder, host: hostRepoPath }];
  const hostPath = localPathToHost(localWorktreePath, roots);
  const prefix = `${hostRepoPath.replace(/\/+$/, '')}/.kangentic/worktrees/`;
  const rest = hostPath.startsWith(prefix) ? hostPath.slice(prefix.length) : '';
  if (rest === '' || rest.includes('/') || rest === '.' || rest === '..') {
    throw new Error(`Refusing to touch ${hostPath} on the host: it is not a worktree folder of this project.`);
  }
  return hostPath;
}

/** Base branch candidates in the order a task is cut from them. A base the task names is the only one. */
function baseCandidates(task: RemoteWorktreeTask, defaultBaseBranch: string): { candidates: string[]; explicit: boolean } {
  const named = task.base_branch?.trim();
  if (named) return { candidates: [named], explicit: true };
  const ordered = [defaultBaseBranch.trim() || 'main', 'main', 'master'];
  return { candidates: [...new Set(ordered)], explicit: false };
}

/** What the host found at a folder that is not the task's, as the scripts name it. */
type NotOursState = 'other-task' | 'other-branch' | 'husk';

function notOursStateOf(value: string): NotOursState | null {
  return value === 'other-task' || value === 'other-branch' || value === 'husk' ? value : null;
}

/** Why a start was refused, with the folder and what the user can do about it. */
function notOursError(state: NotOursState, folder: string, branch: string): WorktreeNotOursError {
  const newFolder = 'move this task to To Do, which starts it over in a folder of its own';
  if (state === 'other-task') {
    return new WorktreeNotOursError(`Worktree folder ${folder} on the host belongs to another task, from another Kangentic installation. To go on, ${newFolder}.`);
  }
  if (state === 'other-branch') {
    return new WorktreeNotOursError(`Worktree folder ${folder} on the host is not on this task's branch, and nothing marks it as this task's. If it is, switch it back to ${branch}. If not, ${newFolder}.`);
  }
  return new WorktreeNotOursError(`Worktree folder ${folder} on the host holds files but no git worktree, so it was left alone. Clear the folder on the host, or ${newFolder}.`);
}

export class HostWorktrees implements RemoteWorktreeBackend {
  constructor(private readonly deps: HostWorktreeDeps) {}

  async ensureWorktree(
    task: RemoteWorktreeTask,
    gitConfig: { worktreesEnabled: boolean; defaultBaseBranch: string },
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal },
  ): Promise<EnsureWorktreeResult> {
    if (!taskUsesWorktree(gitConfig.worktreesEnabled, storedWorktreeChoice(task.use_worktree))) return { skipped: true, reason: 'disabled' };

    const folder = taskWorktreeFolderFor(task);
    // Refuses a folder name that would leave the worktrees folder, before anything runs.
    hostWorktreePathFor(taskWorktreePathFor(task, this.deps.shellFolder), this.deps.shellFolder, this.deps.hostRepoPath);
    const branchName = task.branch_name ?? computeAutoBranchName(slugify(task.title) || 'task', task.id.slice(0, 8));
    // A worktree the task already has is kept. Only the host can say it is there and whose it is: a link that
    // is down is an error here, never "gone", so a task is not given a second worktree for want of an answer.
    if (task.worktree_path) {
      const state = await this.ownerState(taskWorktreePathFor(task, this.deps.shellFolder), { id: task.id, branch: branchName });
      if (state === 'ours') return { skipped: true, reason: 'reused' };
      if (state !== 'gone') throw notOursError(state, folder, branchName);
    }

    options?.onProgress?.('creating-worktree');
    options?.signal?.throwIfAborted();
    const { candidates, explicit } = baseCandidates(task, gitConfig.defaultBaseBranch);
    assertSafeBranches([branchName, ...candidates]);
    const isFirstCreation = !task.worktree_path && !task.worktree_folder;
    const spareFolder = isFirstCreation ? numberTakenFolderFor(task) : '';
    // A task that never had a worktree owns an unmarked one only on its generated branch, which holds its id.
    // A branch name a person chose can be the other installation's too.
    const provingBranch = !isFirstCreation || branchName.endsWith(`-${task.id.slice(0, 8)}`) ? branchName : '';
    const result = await this.deps.runCommand(runScriptRequest(
      CREATE_SCRIPT,
      [this.deps.hostRepoPath, task.id, branchName, explicit ? '1' : '0', provingBranch, isFirstCreation ? 'first' : 'recorded', folder, spareFolder, ...candidates],
      this.deps.hostRepoPath,
      CREATE_TIMEOUT_MS,
    ));
    const output = readScriptOutput(result);
    const created = output.lines.includes('created');
    const createdFolder = lineValue(output.lines, 'folder');
    // The host picks one of the names it was given. It never names a path of its own.
    const isKnownFolder = createdFolder !== '' && (createdFolder === folder || createdFolder === spareFolder);
    const localPath = path.join(worktreesRootFor(this.deps.shellFolder), createdFolder);
    // The branch this creation used. The row may not name one yet.
    const owner: WorktreeOwner = { id: task.id, branch: branchName };
    if (options?.signal?.aborted) {
      // The task let go of this while git ran, so no row will name the worktree and nothing else removes it.
      if (created && isKnownFolder) await this.removeWorktree(localPath, owner);
      options.signal.throwIfAborted();
    }
    if (output.error) throw new RefusalError(`Could not make the worktree on the host: ${output.error}`);

    const skip = output.lines.find((line) => line.startsWith('skip:'));
    if (skip) {
      const reason = skip.slice('skip:'.length);
      if (reason === 'not-a-repo' || reason === 'nested-worktree' || reason === 'no-commits') return { skipped: true, reason };
      throw new Error(`The host's git answered with an unknown reason: ${reason}`);
    }
    const refused = notOursStateOf(lineValue(output.lines, 'refused'));
    if (refused) throw notOursError(refused, folder, branchName);
    if (!created) throw new Error('The host did not say the worktree was made, so it was not recorded.');
    if (!isKnownFolder) throw new Error('The host did not say which folder the worktree is in, so it was not recorded.');

    const addExit = lineValue(output.lines, 'add-exit');
    if (addExit) {
      this.deps.log?.(`[WORKTREE] git worktree add on the host exited ${addExit} after it finished ${createdFolder}, as a failing post-checkout hook makes it do. The worktree is whole, so it is used. Git wrote: ${lineValue(output.lines, 'add-said')}`);
    }

    try {
      // The stand-in, so the folder exists here as it does for a worktree on this computer.
      await fs.mkdir(localPath, { recursive: true });
    } catch (error) {
      // No row will name the worktree, so nothing else would remove it from the host.
      await this.removeWorktree(localPath, owner);
      throw error;
    }
    return {
      worktreePath: localPath,
      branchName: lineValue(output.lines, 'branch') || branchName,
      worktreeFolder: createdFolder,
      baseBranch: lineValue(output.lines, 'base') || null,
      forkPointSha: lineValue(output.lines, 'sha') || null,
    };
  }

  async worktreeOwnership(worktreePath: string, owner: WorktreeOwner): Promise<RemoteWorktreeOwnership> {
    const state = await this.ownerState(worktreePath, owner);
    return state === 'ours' || state === 'gone' ? state : 'not-ours';
  }

  private async ownerState(worktreePath: string, owner: WorktreeOwner): Promise<'ours' | 'gone' | NotOursState> {
    const hostPath = hostWorktreePathFor(worktreePath, this.deps.shellFolder, this.deps.hostRepoPath);
    const result = await this.deps.runCommand(runScriptRequest(OWNERSHIP_SCRIPT, [hostPath, owner.id, owner.branch ?? ''], this.deps.hostRepoPath, OWNERSHIP_TIMEOUT_MS));
    const output = readScriptOutput(result);
    if (output.error) throw new RefusalError(output.error);
    const state = lineValue(output.lines, 'owner');
    if (state === 'ours') return 'ours';
    if (state === 'free') return 'gone';
    const notOurs = notOursStateOf(state);
    if (!notOurs) throw new Error('The host did not say whose the worktree is.');
    return notOurs;
  }

  async pendingChanges(worktreePath: string, owner: WorktreeOwner | null): Promise<{ uncommittedFileCount: number; currentBranch: string | null }> {
    const hostPath = hostWorktreePathFor(worktreePath, this.deps.shellFolder, this.deps.hostRepoPath);
    const result = await this.deps.runCommand(runScriptRequest(PENDING_SCRIPT, [hostPath, owner?.id ?? '', owner?.branch ?? ''], this.deps.hostRepoPath, REMOVE_TIMEOUT_MS));
    const output = readScriptOutput(result);
    if (output.error) throw new RefusalError(output.error);
    const uncommitted = lineValue(output.lines, 'uncommitted');
    // A count that cannot be read is an error, never zero: zero says the tree is clean (and `Number('')` is 0).
    if (!/^\d+$/.test(uncommitted)) throw new Error('The host did not say how many files are changed.');
    return { uncommittedFileCount: Number(uncommitted), currentBranch: lineValue(output.lines, 'branch') || null };
  }

  async removeWorktree(worktreePath: string, owner: WorktreeOwner): Promise<RemoteWorktreeRemoval> {
    let hostPath: string;
    try {
      hostPath = hostWorktreePathFor(worktreePath, this.deps.shellFolder, this.deps.hostRepoPath);
    } catch (error) {
      // A removal was asked for a path that is no worktree folder of this project. Nothing is
      // removed, so the task's worktree stays on the host and only a log line says why.
      remoteHostReporter.report(error, { tags: { stage: 'worktree_path' } });
      this.deps.log?.(`[WORKTREE] ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }
    let removal: RemoteWorktreeRemoval = 'removed';
    try {
      const result = await this.deps.runCommand(runScriptRequest(REMOVE_SCRIPT, [this.deps.hostRepoPath, hostPath, owner.id, owner.branch ?? ''], this.deps.hostRepoPath, REMOVE_TIMEOUT_MS));
      const output = readScriptOutput(result);
      const notOurs = output.error ? null : notOursStateOf(lineValue(output.lines, 'not-ours'));
      if (notOurs) {
        this.deps.log?.(`[WORKTREE] left ${hostPath} on the host: it is not provably this task's (${notOurs})`);
        removal = 'not-ours';
      } else if (output.error || !output.lines.includes('removed')) {
        this.deps.log?.(`[WORKTREE] could not remove ${hostPath} on the host: ${output.error ?? 'the host did not confirm it'}`);
        return 'failed';
      }
    } catch (error) {
      // report-ok: a host out of reach leaves the worktree where it is. The caller hears it failed, so
      // the task keeps its path to retry with.
      this.deps.log?.(`[WORKTREE] could not reach the host to remove ${hostPath}: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }
    // report-ok: the host's worktree is already settled. A stand-in folder that will not delete
    // stays on this computer, and a later worktree at the same path is made over it.
    await fs.rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
    return removal;
  }
}

export interface RemoteWorktreeResolverDeps {
  /** The host and folder a project's shell folder stands for, or null when the path is not a remote project's. */
  remoteOfProjectPath(projectPath: string): { hostId: string; path: string } | null;
  runCommand(hostId: string, request: HostCommandRequest): Promise<HostCommandResult>;
  log?: (line: string) => void;
}

export function createRemoteWorktreeResolver(deps: RemoteWorktreeResolverDeps): RemoteWorktreeResolver {
  return (projectPath) => {
    const remote = deps.remoteOfProjectPath(projectPath);
    if (!remote) return null;
    return new HostWorktrees({
      hostRepoPath: remote.path,
      shellFolder: projectPath,
      runCommand: (request) => deps.runCommand(remote.hostId, request),
      ...(deps.log ? { log: deps.log } : {}),
    });
  };
}
