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
 * The program status escape the agent CLIs write to their terminal at each
 * change of state (#452):
 *
 *   ESC ] 7501 ; state=<state>[:<key>=<value>]... ESC \
 *
 * Goose writes it from 1.56 (`goose/program-status-parser.ts`) and Codex from
 * 0.171.0 (`codex/program-status-parser.ts`). Hermes also sends a signed OSC 7577
 * resume record in the same stream. Each adapter interprets its own fields,
 * kinds and states. This module imports only the shared types, so the pty host
 * can bundle it.
 */

const OSC_PROGRAM_STATUS = '7501';

/** Longest unterminated sequence kept across chunks, unless the adapter names its own. */
const DEFAULT_MAX_CARRY = 4096;

/** One whole sequence, as the `key=value` fields of its body. */
export type ProgramStatusFields = ReadonlyMap<string, string>;

/** The `key=value` fields of one sequence's body (`state=blocked:kind=question:...`). */
export function programStatusFields(body: string): ProgramStatusFields {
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

/** Reads the chosen OSC codes in stream order, carrying an unfinished frame into the next chunk. */
export class ProgramOscScanner {
  private carry = '';
  private readonly prefixes: ReadonlyArray<{ code: string; prefix: string }>;

  constructor(codes: readonly string[], private readonly maxCarry = DEFAULT_MAX_CARRY) {
    this.prefixes = codes.map((code) => ({ code, prefix: `\x1b]${code};` }));
  }

  push(data: string): Array<{ code: string; body: string }> {
    if (!this.carry && !data.includes('\x1b')) return [];
    const text = this.carry + data;
    this.carry = '';
    const records: Array<{ code: string; body: string }> = [];
    let lastFrameEnd = 0;
    let start = text.indexOf('\x1b]');
    while (start >= 0) {
      const match = this.prefixes.find(({ prefix }) => text.startsWith(prefix, start));
      if (!match) {
        start = text.indexOf('\x1b]', start + 2);
        continue;
      }
      const bodyStart = start + match.prefix.length;
      const end = terminatorAfter(text, bodyStart);
      if (!end) {
        if (text.length - start <= this.maxCarry) this.carry = text.slice(start);
        return records;
      }
      records.push({ code: match.code, body: text.slice(bodyStart, end.index) });
      lastFrameEnd = end.index + end.length;
      start = text.indexOf('\x1b]', lastFrameEnd);
    }
    // The chunk can end partway through the prefix itself, as in `ESC ]75`.
    const tailStart = text.lastIndexOf('\x1b');
    if (tailStart >= lastFrameEnd) {
      const tail = text.slice(tailStart);
      if (this.prefixes.some(({ prefix }) => prefix.startsWith(tail))) this.carry = tail;
    }
    return records;
  }
}

/** Every whole program status sequence in `text`, oldest first. */
export function programStatusRecords(text: string): ProgramStatusFields[] {
  return new ProgramOscScanner([OSC_PROGRAM_STATUS]).push(text).map(({ body }) => programStatusFields(body));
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
  private readonly scanner: ProgramOscScanner;
  /** Whether the last status the CLI reported for the session was `blocked`. */
  private waiting = false;

  constructor(private readonly options: ProgramStatusParserOptions) {
    this.scanner = new ProgramOscScanner([OSC_PROGRAM_STATUS], options.maxCarry);
  }

  parseTelemetry(data: string): { usage?: Partial<SessionUsage>; events?: SessionEvent[] } | null {
    const records = this.scanner.push(data);
    if (records.length === 0) return null;
    const now = Date.now();
    const events: SessionEvent[] = [];
    for (const { body } of records) {
      const event = this.eventFor(programStatusFields(body), now);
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
