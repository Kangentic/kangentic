import { EventType, IdleReason, PromptReason, type PermissionWaitKind, type SessionEvent, type StreamOutputParser } from '../../../../shared/types';
import { ProgramOscScanner, programStatusFields } from '../../shared/program-status-parser';
import { hermesResumeSessionId } from './session-id';

const WAIT_KINDS = new Map<string, PermissionWaitKind>([
  ['permission', 'approval'],
  ['question', 'question'],
  ['auth', 'question'],
]);
const MAX_FRAME_LENGTH = 4096;

export class HermesProgramStatusParser implements StreamOutputParser {
  private readonly scanner = new ProgramOscScanner(['7501', '7577'], MAX_FRAME_LENGTH);
  private sessionId: string | null = null;
  private identityChanged = false;
  private working = false;
  private waiting = false;

  constructor(private readonly token: string | undefined) {}

  parseTelemetry(data: string): ReturnType<StreamOutputParser['parseTelemetry']> {
    if (!this.token || this.identityChanged) return null;
    const events: SessionEvent[] = [];
    let agentSessionId: string | undefined;
    for (const frame of this.scanner.push(data)) {
      // A nested escape means the first frame was cut off. Ignore the combined body.
      if (frame.body.includes('\x1b') || frame.body.length + frame.code.length + 3 > MAX_FRAME_LENGTH) continue;
      if (frame.code === '7577') {
        const id = hermesResumeSessionId(frame.body, this.token);
        if (id && this.sessionId && this.sessionId !== id) {
          // A new Hermes conversation cannot finish the task's recorded conversation.
          this.identityChanged = true;
          if (this.working || this.waiting) events.push({ ts: Date.now(), type: EventType.Interrupted });
          break;
        }
        if (id && !this.sessionId) {
          this.sessionId = id;
          agentSessionId = id;
        }
        continue;
      }
      // Hermes may advertise status during shell setup. Wait for its signed resume record.
      if (!this.sessionId) continue;
      const fields = programStatusFields(frame.body);
      const state = fields.get('state');
      if (fields.get('app') !== 'hermes' && frame.body !== 'state=clear') continue;
      const ts = Date.now();
      if (state === 'working') {
        if (!this.working || this.waiting) events.push({ ts, type: EventType.Prompt, detail: PromptReason.PtyActivity });
        this.working = true;
        this.waiting = false;
      } else if (state === 'blocked') {
        const waitKind = WAIT_KINDS.get(fields.get('kind') ?? '');
        events.push({ ts, type: EventType.Idle, detail: IdleReason.Permission, ...(waitKind ? { waitKind } : {}) });
        this.waiting = true;
      } else if (state === 'done' || state === 'idle' || state === 'error' || state === 'clear') {
        if (state === 'done' && this.working) {
          events.push({ ts, type: EventType.Idle });
        } else if (this.working || this.waiting) {
          events.push({ ts, type: EventType.Interrupted });
        }
        this.working = false;
        this.waiting = false;
      }
    }
    return agentSessionId || events.length ? { agentSessionId, events } : null;
  }
}
