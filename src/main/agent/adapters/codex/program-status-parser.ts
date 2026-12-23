import type { AgentStartupScreen, PermissionWaitKind } from '../../../../shared/types';
import { compareVersions } from '../../../../shared/release/version-compare';
import { cliVersionTag } from '../../shared/cli-version-tag';
import { ProgramStatusParser, programStatusRecords } from '../../shared/program-status-parser';

/**
 * Codex's program status escape: from 0.171.0 its TUI writes an OSC 7501
 * sequence to the terminal at each change of state, read from Codex's own
 * source (`codex-rs/tui/src/terminal_program_status.rs` at `rust-v0.174.0`):
 *
 *   ESC ] 7501 ; state=<state>:app=codex[:kind=permission|question|auth][:id=<dialog>] ESC \
 *   ESC ] 7501 ; state=clear[:id=<dialog>] ESC \
 *
 * `state` is idle, working, blocked, done or error, and `kind` rides only on
 * `blocked`. A record with no `id` is the session's own: the root record. A
 * record with one belongs to a dialog Codex draws before the session starts
 * (`startup/trust`, `startup/hooks`, `startup/update`), which stays `blocked`
 * until the same id is cleared.
 *
 * Measured on 0.174.0 and 0.176.0-alpha.30 on Windows, through ConPTY
 * (`tests/fixtures/codex-0.174.0-status-*.txt`): `idle` at startup, `working`
 * at a prompt, `done` then `idle` at a turn's end, `blocked` when an approval
 * or a question shows, and `working` at its answer whatever the answer was.
 * An approval denied or a question dismissed interrupts the turn, so the next
 * record is `idle` with no `done`. No capture went from `blocked` straight to
 * a settled state, which leaves the shared parser's `interrupted` for the
 * cases nobody answered (Codex exiting, or an error, with the prompt open).
 * Measured on 0.180.0 the same way: a Codex left from its composer with no turn
 * writes `idle` and then `clear` as it exits, and never `working`, while a
 * prompt on the command line writes `working` every time, keys typed before
 * Codex finished loading included. A Codex 0.179.0 quit at its first paint,
 * before it had loaded, writes no record at all, prints no id, runs no hook and
 * saves no rollout.
 *
 * What it adds beside Codex's hooks: the wait ends at the answer. The hooks
 * report an approval's end only when its command finishes, and a dismissed
 * question's never (no PostToolUse fires for it). The hook-derived waits stay
 * (`hook-manager.ts`): they name the tool, and cover a Codex that writes no
 * record. `auth` has no kind of its own, so that wait's kind is left unknown.
 */

/** The kind Codex's `kind` field names, as Kangentic's wait kind. */
const WAIT_KIND_BY_CODEX_KIND = new Map<string, PermissionWaitKind>([
  ['question', 'question'],
  ['permission', 'approval'],
]);

/** States that end a wait without Codex saying it went back to work. */
const SETTLED_STATES = new Set(['idle', 'done', 'error', 'clear']);

/**
 * The startup dialogs Codex gives a record, as the screens Kangentic names.
 * `startup/update` is left out: every session passes
 * `check_for_update_on_startup=false`, and the screen has no name here.
 */
const SCREEN_BY_DIALOG_ID = new Map<string, AgentStartupScreen>([
  ['startup/trust', 'trust_prompt'],
  ['startup/hooks', 'hooks_review'],
]);

export class CodexProgramStatusParser extends ProgramStatusParser {
  constructor() {
    super({
      waitKinds: WAIT_KIND_BY_CODEX_KIND,
      settledStates: SETTLED_STATES,
      ignoresRecordsWithId: true,
      dialogScreens: SCREEN_BY_DIALOG_ID,
    });
  }
}

/** The first release that writes the records. A turn on it, on 0.179.0 and on 0.180.0 each wrote `working`. */
const RECORDS_SINCE = '0.171.0';

/**
 * Whether this Codex writes `working` for every turn, so a session with no record at all ran none.
 * False for a version that is unknown or not `major.minor.patch`, which `compareVersions` would
 * read as 0. One terminal is not covered: Codex writes no record under a VTE too old for the
 * escape, which it reads from `VTE_VERSION`. The caller also needs no rollout for that reason.
 */
export function codexRecordsEveryTurn(cliVersion: string | null | undefined): boolean {
  const version = cliVersionTag(cliVersion);
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version) && compareVersions(version, RECORDS_SINCE) >= 0;
}

/**
 * The startup dialog `rawOutput` leaves open, or null: the newest dialog
 * record that is `blocked` and was not cleared after it. Codex clears a
 * dialog's record when the dialog closes, so an open one is a session still
 * stopped there, whatever the screen's own words look like after the terminal
 * drew them (the 0.174.0 capture's heading reads "Hooks eed review", one
 * letter lost to a cursor move).
 */
export function codexOpenStartupDialog(rawOutput: string): AgentStartupScreen | null {
  let open: AgentStartupScreen | null = null;
  for (const fields of programStatusRecords(rawOutput)) {
    const dialogId = fields.get('id');
    if (dialogId === undefined) continue;
    const screen = SCREEN_BY_DIALOG_ID.get(dialogId);
    if (!screen) continue;
    if (fields.get('state') === 'blocked') open = screen;
    else if (open === screen) open = null;
  }
  return open;
}
