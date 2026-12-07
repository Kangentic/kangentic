import type { PermissionWaitKind } from '../../../../shared/types';
import { ProgramStatusParser } from '../../shared/program-status-parser';

/**
 * Goose's program status escape (#452): from 1.56 its CLI writes an OSC 7501
 * sequence to the terminal at each change of state, which is the one signal
 * Goose gives that it waits on the user. Read from Goose's own source
 * (`crates/goose-cli/src/session/program_status.rs`):
 *
 *   ESC ] 7501 ; state=<state>[:kind=permission|question]:app=goose[:msg=<base64>] ESC \
 *
 * `state` is idle, working, done, error, blocked or clear; `kind` rides only on
 * `blocked`. Goose writes it only when stdout is a terminal and
 * `GOOSE_CLI_PROGRAM_STATUS` is not turned off.
 *
 * The shared parser reports only the waits, which none of Goose's hooks marks
 * (`shared/program-status-parser.ts` says how each state is read). The rest of
 * Goose's activity comes from its hooks, with the PTY tracker as the fallback.
 * Goose's Stop hook reports its turn end (`hook-manager.ts`), which is why a
 * wait that settles is an `interrupted` and never a second `idle`.
 */

/**
 * Longest unterminated sequence kept across chunks. Goose caps `msg` at 2048
 * bytes before base64 (about 2732 characters), plus the fields before it.
 */
const MAX_CARRY = 4096;

/** The kind Goose's `kind` field names, as Kangentic's wait kind. A wait with no kind is left unknown. */
const WAIT_KIND_BY_GOOSE_KIND = new Map<string, PermissionWaitKind>([
  ['question', 'question'],
  ['permission', 'approval'],
]);

/** States that end a wait without Goose saying it went back to work. */
const SETTLED_STATES = new Set(['idle', 'done', 'error', 'clear']);

export class GooseProgramStatusParser extends ProgramStatusParser {
  constructor() {
    super({ waitKinds: WAIT_KIND_BY_GOOSE_KIND, settledStates: SETTLED_STATES, maxCarry: MAX_CARRY });
  }
}
