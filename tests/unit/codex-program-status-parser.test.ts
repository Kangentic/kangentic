/**
 * Codex's OSC 7501 program status, read for the waits on the user.
 *
 * The fixtures are whole PTY rings of codex-cli 0.174.0 on Windows, through
 * ConPTY, captured with scripts/capture-codex-pty.js against its stand-in
 * model: a command approved, a command denied, a question answered, and the
 * hooks review dialog left open and skipped. Hand-built sequences cover what no
 * capture reached (an `auth` wait, iTerm's OSC 21337 beside the record, a
 * prompt still open when Codex exits), written the way Codex's own
 * `write_ansi` writes them (`codex-rs/tui/src/terminal_program_status.rs`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { CodexProgramStatusParser, codexRecordsEveryTurn } from '../../src/main/agent/adapters/codex/program-status-parser';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { programStatusRecords } from '../../src/main/agent/shared/program-status-parser';
import { ActivityEngine } from '../../src/main/activity-engine/engine';
import { EventType, IdleReason, PromptReason } from '../../src/shared/types';
import type { SessionEvent } from '../../src/shared/types';

function ring(name: string): string {
  return fs.readFileSync(path.join(__dirname, '..', 'fixtures', `codex-0.174.0-status-${name}.txt`), 'utf-8');
}
const approvalRing = ring('approval');
const deniedRing = ring('denied');
const questionRing = ring('question');
const hooksReviewRing = ring('hooks-review');
const hooksReviewSkippedRing = ring('hooks-review-skipped');

function status(body: string): string {
  return `\x1b]7501;${body}\x1b\\`;
}

function eventsOf(parser: CodexProgramStatusParser, ...chunks: string[]): SessionEvent[] {
  return chunks.flatMap((chunk) => parser.parseTelemetry(chunk)?.events ?? []);
}

/** `text` cut into pieces of `size` characters, the way a PTY hands a ring over in chunks. */
function inChunksOf(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += size) chunks.push(text.slice(index, index + size));
  return chunks;
}

/** What a record sequence reads as: each event's type, with its wait kind or detail. */
function summary(events: SessionEvent[]): string[] {
  return events.map((event) => `${event.type}:${event.waitKind ?? event.detail ?? ''}`);
}

const APPROVAL_WAIT = `${EventType.Idle}:approval`;
const QUESTION_WAIT = `${EventType.Idle}:question`;
const RESUME = `${EventType.Prompt}:${PromptReason.PtyActivity}`;

describe('the captured rings hold the records the parser is written for', () => {
  const states = (text: string): string[] => programStatusRecords(text).map((fields) => [fields.get('state'), fields.get('kind'), fields.get('id')].filter(Boolean).join(' '));

  it('reads every record of each capture, in order', () => {
    expect(states(approvalRing)).toEqual(['idle', 'working', 'blocked permission', 'working', 'done', 'idle', 'clear']);
    expect(states(deniedRing)).toEqual(['idle', 'working', 'blocked permission', 'working', 'idle', 'clear']);
    expect(states(questionRing)).toEqual(['idle', 'working', 'blocked question', 'working', 'done', 'idle', 'clear']);
    expect(states(hooksReviewRing)).toEqual(['blocked permission startup/hooks']);
    expect(states(hooksReviewSkippedRing)).toEqual(['blocked permission startup/hooks', 'clear startup/hooks', 'idle', 'clear']);
  });

  it('reads none from text with no record, or with one never ended', () => {
    expect(programStatusRecords('plain output \x1b[32mcolored\x1b[0m')).toEqual([]);
    expect(programStatusRecords('\x1b]7501;state=blocked:app=codex')).toEqual([]);
  });
});

/**
 * What the launch report reads of a Codex that left with no conversation (Sentry DESKTOP-36).
 * `exit-without-turn` is codex-cli 0.180.0 on Windows through ConPTY, started with no prompt: a
 * draft typed into the composer, never sent, then Ctrl+C until it exited 0.
 */
describe('what the status records said over the session', () => {
  const exitWithoutTurnRing = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.180.0-status-exit-without-turn.txt'), 'utf-8');
  function factsAfter(...chunks: string[]) {
    const parser = new CodexProgramStatusParser();
    for (const chunk of chunks) parser.parseTelemetry(chunk);
    return parser.statusFacts();
  }

  it('reads a Codex that exited without a turn as never working, last on its composer', () => {
    // The capture ends on Codex's own `clear`, which must not erase the screen before it.
    expect(programStatusRecords(exitWithoutTurnRing).map((fields) => fields.get('state'))).toEqual(['idle', 'clear']);
    for (const size of [1, 7, 1000, exitWithoutTurnRing.length]) {
      expect(factsAfter(...inChunksOf(exitWithoutTurnRing, size)), `chunks of ${size}`).toEqual({ working: 'no', lastScreen: 'idle' });
    }
  });

  it('keeps that a turn ran once one did', () => {
    expect(factsAfter(approvalRing)).toEqual({ working: 'yes', lastScreen: 'idle' });
    expect(factsAfter(status('state=idle:app=codex'), status('state=working:app=codex'))).toEqual({ working: 'yes', lastScreen: 'working' });
    // A dialog's record after the turn moves the screen only.
    expect(factsAfter(status('state=working:app=codex'), status('state=blocked:app=codex:id=startup/hooks'))).toEqual({ working: 'yes', lastScreen: 'hooks_review' });
  });

  // A Codex that writes a dialog's record writes its turns' too, so one that left there ran none.
  it('names an open startup dialog, and reads a Codex that got no further as never working', () => {
    expect(factsAfter(hooksReviewRing)).toEqual({ working: 'no', lastScreen: 'hooks_review' });
    expect(factsAfter(hooksReviewRing, status('state=clear:id=startup/hooks'))).toEqual({ working: 'no', lastScreen: 'hooks_review' });
    expect(factsAfter(status('state=blocked:app=codex:kind=permission:id=startup/trust')).lastScreen).toBe('trust_prompt');
    expect(factsAfter(status('state=blocked:app=codex:id=startup/update')).lastScreen).toBe('startup_dialog');
    expect(factsAfter(hooksReviewSkippedRing)).toEqual({ working: 'no', lastScreen: 'idle' });
  });

  it('says it saw no records, and never repeats a word from the terminal it does not know', () => {
    expect(factsAfter('plain \x1b[32moutput\x1b[0m')).toEqual({ working: 'no_records', lastScreen: 'unknown' });
    expect(factsAfter(status('state=clear'))).toEqual({ working: 'no_records', lastScreen: 'unknown' });
    expect(factsAfter(status('state=something-new:app=codex'))).toEqual({ working: 'no', lastScreen: 'unknown' });
  });

  it('returns the same object until a fact changes, which is how the host knows to say nothing', () => {
    const parser = new CodexProgramStatusParser();
    parser.parseTelemetry(status('state=idle:app=codex'));
    const first = parser.statusFacts();
    parser.parseTelemetry(`more output${status('state=idle:app=codex')}`);
    expect(parser.statusFacts()).toBe(first);
  });
});

describe('CodexProgramStatusParser', () => {
  it('reports an approval as a wait that ends at the answer, and nothing for the turn around it', () => {
    expect(summary(eventsOf(new CodexProgramStatusParser(), approvalRing))).toEqual([APPROVAL_WAIT, RESUME]);
  });

  // The denial interrupts the turn: Codex goes `working` at the answer, then `idle` with no `done`.
  // That `idle` is outside a wait, so the turn's end stays with the rollout's `turn_aborted`.
  it('ends a denied approval\'s wait at the answer too', () => {
    expect(summary(eventsOf(new CodexProgramStatusParser(), deniedRing))).toEqual([APPROVAL_WAIT, RESUME]);
  });

  it('reports a question as a question wait', () => {
    expect(summary(eventsOf(new CodexProgramStatusParser(), questionRing))).toEqual([QUESTION_WAIT, RESUME]);
  });

  // A startup dialog's record carries `kind=permission` too. Read as the session's own, the
  // hooks review would show as a command waiting for approval.
  it('reports nothing for a startup dialog\'s record, open or cleared', () => {
    expect(eventsOf(new CodexProgramStatusParser(), hooksReviewRing)).toEqual([]);
    expect(eventsOf(new CodexProgramStatusParser(), hooksReviewSkippedRing)).toEqual([]);
  });

  it('reads the same events whatever sizes the ring arrives in', () => {
    for (const size of [1, 7, 64, 1000]) {
      expect(summary(eventsOf(new CodexProgramStatusParser(), ...inChunksOf(approvalRing, size))), `chunks of ${size}`).toEqual([APPROVAL_WAIT, RESUME]);
      expect(eventsOf(new CodexProgramStatusParser(), ...inChunksOf(hooksReviewSkippedRing, size)), `chunks of ${size}`).toEqual([]);
    }
  });

  it('leaves a sign-in wait\'s kind unknown', () => {
    const [event] = eventsOf(new CodexProgramStatusParser(), status('state=blocked:app=codex:kind=auth'));
    expect(event).toMatchObject({ type: EventType.Idle, detail: IdleReason.Permission });
    expect('waitKind' in event).toBe(false);
  });

  it('reports each `blocked` it reads, and one resume for them', () => {
    const events = eventsOf(new CodexProgramStatusParser(),
      status('state=blocked:app=codex:kind=permission'), status('state=blocked:app=codex:kind=question'), status('state=working:app=codex'), status('state=working:app=codex'));
    expect(summary(events)).toEqual([APPROVAL_WAIT, QUESTION_WAIT, RESUME]);
  });

  // What a direct iTerm2 session receives: the OSC 21337 status, ended by BEL, then the record.
  it('reads the record after the iTerm status Codex writes before it', () => {
    const iterm = '\x1b]21337;status=Waiting;indicator=#5f87ff;status-color=;detail=run tests\x07';
    expect(summary(eventsOf(new CodexProgramStatusParser(), `${iterm}${status('state=blocked:app=codex:kind=permission')}`))).toEqual([APPROVAL_WAIT]);
  });

  // No capture went from `blocked` straight to a settled state. Codex exiting with the prompt
  // open would: its root clear carries no `app` field.
  it('ends a wait nobody answered as an interrupt, never a plain idle a turn end would read', () => {
    for (const settled of ['state=clear', 'state=idle:app=codex', 'state=done:app=codex', 'state=error:app=codex']) {
      const events = eventsOf(new CodexProgramStatusParser(), status('state=blocked:app=codex:kind=permission'), status(settled));
      expect(events.map((event) => event.type), settled).toEqual([EventType.Idle, EventType.Interrupted]);
    }
  });

  it('does not end a wait on a dialog\'s clear', () => {
    const events = eventsOf(new CodexProgramStatusParser(), status('state=blocked:app=codex:kind=permission'), status('state=clear:id=startup/hooks'));
    expect(summary(events)).toEqual([APPROVAL_WAIT]);
  });

  it('is the adapter\'s stream parser beside its hooks, and leaves the PTY tracker on', () => {
    const adapter = new CodexAdapter();
    expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
    expect(adapter.runtime.streamOutput?.createParser()).toBeInstanceOf(CodexProgramStatusParser);
    expect(adapter.runtime.streamOutput?.suppressesPtyFallback).toBe(false);
  });
});

/**
 * The records beside Codex's hook events, in the order the 0.174.0 captures
 * logged them. The hooks alone end an approval's wait at the command's end
 * (its PostToolUse) and a dismissed question's never, so the card kept reading
 * "waiting" through a long command. The record ends it at the answer.
 */
describe('the records and the hook events together', () => {
  function drive(): { feed(chunk: string): void; hook(event: Omit<SessionEvent, 'ts'>): void; activity(): string | undefined; waitKind(): string | null | undefined; turnEnds: number[]; dispose(): void } {
    const turnEnds: number[] = [];
    const engine = new ActivityEngine(
      { onActivityChange() { /* unused */ }, onTurnEnded() { turnEnds.push(1); } },
      { idleStabilityWindowMs: 0 },
    );
    engine.initSession('codex');
    const parser = new CodexProgramStatusParser();
    return {
      feed: (chunk) => { for (const event of eventsOf(parser, chunk)) engine.processEvent('codex', event); },
      hook: (event) => engine.processEvent('codex', { ts: Date.now(), ...event }),
      activity: () => engine.getState('codex')?.activity,
      waitKind: () => engine.getState('codex')?.permissionWaitKind,
      turnEnds,
      dispose: () => engine.dispose(),
    };
  }

  it('shows an approved command as running from the answer, not from its end', () => {
    const session = drive();
    session.hook({ type: EventType.Prompt });
    session.feed(status('state=working:app=codex'));
    session.hook({ type: EventType.ToolStart, tool: 'Bash', toolId: 'call_1', detail: 'npm test' });
    session.hook({ type: EventType.Idle, detail: IdleReason.Permission, tool: 'Bash', waitKind: 'approval' });
    session.feed(status('state=blocked:app=codex:kind=permission'));
    expect(session.activity()).toBe('permission');
    expect(session.waitKind()).toBe('approval');

    // The answer. No hook fires until the command ends.
    session.feed(status('state=working:app=codex'));
    expect(session.activity()).toBe('thinking');

    session.hook({ type: EventType.ToolEnd, tool: 'Bash', toolId: 'call_1' });
    session.feed(status('state=done:app=codex'));
    session.hook({ type: EventType.Idle, detail: IdleReason.Prompt });
    session.feed(status('state=idle:app=codex'));
    expect(session.activity()).toBe('idle');
    expect(session.turnEnds).toEqual([1]);
    session.dispose();
  });

  it('holds the wait when the record is read before the hook events it came after', () => {
    const session = drive();
    session.hook({ type: EventType.Prompt });
    // The PTY's bytes can reach main ahead of the event file's lines.
    session.feed(status('state=blocked:app=codex:kind=permission'));
    session.hook({ type: EventType.ToolStart, tool: 'Bash', toolId: 'call_1', detail: 'npm test' });
    session.hook({ type: EventType.Idle, detail: IdleReason.Permission, tool: 'Bash', waitKind: 'approval' });
    expect(session.activity()).toBe('permission');
    session.feed(status('state=working:app=codex'));
    expect(session.activity()).toBe('thinking');
    session.dispose();
  });

  it('ends a dismissed question\'s wait, which no hook reports', () => {
    const session = drive();
    session.hook({ type: EventType.Prompt });
    session.hook({ type: EventType.ToolStart, tool: 'request_user_input', toolId: 'call_1' });
    session.hook({ type: EventType.Idle, detail: IdleReason.Permission, tool: 'request_user_input', waitKind: 'question' });
    session.feed(status('state=blocked:app=codex:kind=question'));
    expect(session.activity()).toBe('permission');
    expect(session.waitKind()).toBe('question');

    // Esc: `working`, then `idle` with no `done`, and no PostToolUse or Stop.
    session.feed(status('state=working:app=codex'));
    expect(session.activity()).toBe('thinking');
    session.feed(status('state=idle:app=codex'));
    expect(session.activity()).toBe('thinking');
    // The rollout's `turn_aborted` is what ends the turn.
    session.hook({ type: EventType.Interrupted });
    expect(session.activity()).toBe('idle');
    expect(session.turnEnds).toEqual([]);
    session.dispose();
  });
});

describe('codexRecordsEveryTurn', () => {
  it.each<[string | null, boolean]>([
    ['0.171.0', true],
    ['0.176.0-alpha.30', true],
    ['0.179.0 (Codex CLI)', true],
    ['0.170.9', false],
    ['0.171.0-alpha.1', false],
    ['nightly', false],
    ['', false],
    [null, false],
  ])('answers for version %s: %s', (version, expected) => {
    expect(codexRecordsEveryTurn(version)).toBe(expected);
  });
});
