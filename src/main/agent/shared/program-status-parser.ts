import {
  EventType,
  IdleReason,
  PromptReason,
  type PermissionWaitKind,
  type SessionEvent,
  type SessionUsage,
  type StreamOutputParser,
} from '../../../shared/types';

/**
 * The program status escape two agent CLIs write to their terminal at each
 * change of state (#452), which is the one place either says it waits on the
 * user the moment it starts and the moment it stops:
 *
 *   ESC ] 7501 ; state=<state>[:<key>=<value>]... ESC \
 *
 * Goose writes it from 1.56 (`goose/program-status-parser.ts`) and Codex from
 * 0.171.0 (`codex/program-status-parser.ts`). Each names its own fields, kinds
 * and states, so an adapter configures the parser here rather than sharing one
 * reading. This module imports the shared types only, so the pty host can
 * bundle it.
 */

/** The sequence's opening; a chunk can end anywhere inside one. */
const OSC_PROGRAM_STATUS_PREFIX = '\x1b]7501;';

/** Longest unterminated sequence kept across chunks, unless the adapter names its own. */
const DEFAULT_MAX_CARRY = 4096;

/** One whole sequence, as the `key=value` fields of its body. */
export type ProgramStatusFields = ReadonlyMap<string, string>;

/** The `key=value` fields of one sequence's body (`state=blocked:kind=question:...`). */
function fieldsOf(body: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const field of body.split(':')) {
    const separator = field.indexOf('=');
    if (separator > 0) fields.set(field.slice(0, separator), field.slice(separator + 1));
  }
  return fields;
}

/** Where the sequence whose body starts at `bodyStart` ends: its terminator's index and length, or null. */
function terminatorAfter(text: string, bodyStart: number): { index: number; length: number } | null {
  const stringTerminator = text.indexOf('\x1b\\', bodyStart);
  const bell = text.indexOf('\x07', bodyStart);
  if (stringTerminator < 0 && bell < 0) return null;
  if (bell < 0 || (stringTerminator >= 0 && stringTerminator < bell)) return { index: stringTerminator, length: 2 };
  return { index: bell, length: 1 };
}

/**
 * Every whole status sequence in `text`, oldest first, and whatever follows
 * the last one. For text that is all there (a session's scrollback), the
 * records are the answer; a stream keeps `rest` for its next chunk.
 */
function scan(text: string): { records: ProgramStatusFields[]; unterminated: string | null; rest: string } {
  const records: ProgramStatusFields[] = [];
  // A cursor rather than a slice per record, so a chunk of many records is not copied once for each.
  let cursor = 0;
  let start = text.indexOf(OSC_PROGRAM_STATUS_PREFIX);
  while (start >= 0) {
    const bodyStart = start + OSC_PROGRAM_STATUS_PREFIX.length;
    const end = terminatorAfter(text, bodyStart);
    if (!end) return { records, unterminated: text.slice(start), rest: '' };
    records.push(fieldsOf(text.slice(bodyStart, end.index)));
    cursor = end.index + end.length;
    start = text.indexOf(OSC_PROGRAM_STATUS_PREFIX, cursor);
  }
  return { records, unterminated: null, rest: text.slice(cursor) };
}

/** Every whole program status sequence in `text`, oldest first. */
export function programStatusRecords(text: string): ProgramStatusFields[] {
  return text.includes(OSC_PROGRAM_STATUS_PREFIX) ? scan(text).records : [];
}

export interface ProgramStatusParserOptions {
  /**
   * The CLI's `kind` values as Kangentic's wait kinds. A Map, not an object
   * literal: the field is text from the terminal, and `kind=constructor` would
   * read a function off `Object.prototype` as the wait kind. A kind it does
   * not hold leaves the wait's kind unknown.
   */
  readonly waitKinds: ReadonlyMap<string, PermissionWaitKind>;
  /** States that end a wait without the CLI saying it went back to work. */
  readonly settledStates: ReadonlySet<string>;
  /**
   * True when a record that carries an `id` field belongs to something other
   * than the session's own turn (Codex's startup dialogs) and is skipped.
   */
  readonly ignoresRecordsWithId?: boolean;
  /** Longest unterminated sequence kept across chunks. Default 4096. */
  readonly maxCarry?: number;
}

/**
 * Reports only the waits, which is all either CLI's hooks leave unsaid or say
 * late. The rest of the session's activity stays with its hooks and the PTY
 * tracker, whose silence timer leaves a waiting session alone (it fires only
 * while the session is thinking), so a wait holds until the CLI says it moved
 * on:
 * - `blocked`: the permission wait, of the kind the CLI names.
 * - `working` after a wait: the synthetic resume event the PTY tracker itself
 *   writes (`prompt`, `PromptReason.PtyActivity`), which clears the wait.
 * - a settled state after a wait: `interrupted`, which clears it and settles
 *   the session idle at once. Never a plain `idle`, which the engine reads as
 *   the agent's own turn end: the CLI's Stop hook reports that, and a second
 *   one here would run the column's turn-end automations twice, or for a turn
 *   the user cut short.
 * Every other sequence writes nothing.
 */
export class ProgramStatusParser implements StreamOutputParser {
  /** An unterminated sequence carried into the next chunk, or ''. */
  private carry = '';
  /** Whether the last status the CLI reported for the session was `blocked`. */
  private waiting = false;

  constructor(private readonly options: ProgramStatusParserOptions) {}

  parseTelemetry(data: string): { usage?: Partial<SessionUsage>; events?: SessionEvent[] } | null {
    // Cheap path: with nothing carried, a chunk with no ESC holds no sequence or part of one.
    if (!this.carry && !data.includes('\x1b')) return null;
    const { records, unterminated, rest } = scan(this.carry + data);
    this.carry = '';
    if (unterminated !== null) {
      this.carry = unterminated.length > (this.options.maxCarry ?? DEFAULT_MAX_CARRY) ? '' : unterminated;
    } else {
      // A chunk can end partway through the prefix itself (`ESC ]75`): keep that tail too.
      const tailStart = rest.lastIndexOf('\x1b');
      if (tailStart >= 0 && OSC_PROGRAM_STATUS_PREFIX.startsWith(rest.slice(tailStart))) this.carry = rest.slice(tailStart);
    }
    const now = Date.now();
    const events: SessionEvent[] = [];
    for (const fields of records) {
      const event = this.eventFor(fields, now);
      if (event) events.push(event);
    }
    return events.length > 0 ? { events } : null;
  }

  private eventFor(fields: ProgramStatusFields, now: number): SessionEvent | null {
    if (this.options.ignoresRecordsWithId && fields.has('id')) return null;
    const state = fields.get('state');
    if (state === 'blocked') {
      this.waiting = true;
      const waitKind = this.options.waitKinds.get(fields.get('kind') ?? '');
      return { ts: now, type: EventType.Idle, detail: IdleReason.Permission, ...(waitKind ? { waitKind } : {}) };
    }
    if (!this.waiting) return null;
    if (state === 'working') {
      this.waiting = false;
      return { ts: now, type: EventType.Prompt, detail: PromptReason.PtyActivity };
    }
    if (state && this.options.settledStates.has(state)) {
      this.waiting = false;
      return { ts: now, type: EventType.Interrupted };
    }
    return null;
  }
}
