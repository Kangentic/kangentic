import { randomBytes } from 'node:crypto';

/** A task a call would reset. */
export interface ApprovalTask {
  taskId: string;
  displayId: number;
  projectId: string;
}

/** A name the question has to show, so a yes to another question never answers it. */
export type NamedInQuestion =
  | { kind: 'board' | 'group' | 'project'; name: string }
  | { kind: 'task'; displayId: number }
  /** Tells two projects of one name apart. */
  | { kind: 'folder'; path: string };

/**
 * One thing a call would do that only the owner may decide, such as deleting a
 * board. It is always a question of its own.
 */
export interface ApprovalDeed {
  /** The word the question has to use. */
  verb: 'delete' | 'move';
  /** What it is done to. A newer question about the same thing replaces the older one. */
  subject: string;
  /** Everything the question states, such as the ids of the tasks that go. A yes counts for this alone. */
  key: string;
  /** What it is done to comes first. */
  names: readonly [Exclude<NamedInQuestion, { kind: 'folder' }>, ...NamedInQuestion[]];
  /** The words the agent is told to ask. */
  question: string;
}

/** A question an agent was told to put to its owner. */
export interface PendingAsk {
  /** The random word in Kangentic's reply that the owner's answer is read after. */
  readonly marker: string;
  /** The conversation the question is in. Another one (`/clear`) never answers it. */
  readonly agentSessionId: string;
  /** The tasks no answer has been used for yet, by id. */
  readonly tasks: Map<string, ApprovalTask>;
  /** Every task it has named, kept once one is used, since the owner answered them all together. */
  readonly askedIds: Set<number>;
  /** What it asks about in place of tasks to reset, or null. Null too once its answer was used. */
  deed: ApprovalDeed | null;
  /** An answer to it has been read, so it takes no more tasks. */
  answered: boolean;
  lastAddedAt: number;
}

/**
 * How long after its last task a question still takes another call's. Long
 * enough for one request's calls, made side by side or one after another, and
 * short enough that a later request never lists an old one's tasks.
 */
export const ASK_JOIN_WINDOW_MS = 2 * 60_000;

function newMarker(): string {
  return `approval-${randomBytes(6).toString('hex')}`;
}

/** Whether an answer could still be used for something it asks. */
function isOpen(ask: PendingAsk): boolean {
  return ask.tasks.size > 0 || ask.deed !== null;
}

/**
 * The questions each caller session has open. Calls made together join one
 * question, so the owner answers once. In memory, since a restart only means
 * asking again.
 */
export class PendingAsks {
  private readonly asksBySession = new Map<string, PendingAsk[]>();

  /** The question that covers all of these tasks, or null. */
  find(sessionId: string, agentSessionId: string, tasks: readonly ApprovalTask[]): PendingAsk | null {
    // Every question covers an empty list, so none may answer one.
    if (tasks.length === 0) return null;
    return this.asksOf(sessionId, agentSessionId).find((ask) => tasks.every((task) => ask.tasks.has(task.taskId))) ?? null;
  }

  /** Put these tasks in the newest question, or a new one. Each task is in one question at a time. */
  add(sessionId: string, agentSessionId: string, tasks: readonly ApprovalTask[]): PendingAsk {
    const asks = this.asksOf(sessionId, agentSessionId);
    for (const ask of asks) this.remove(ask, tasks);
    const now = Date.now();
    const newest = asks.at(-1);
    const joins = newest !== undefined
      && !newest.answered
      && newest.deed === null
      && now - newest.lastAddedAt <= ASK_JOIN_WINDOW_MS
      // Two boards can each hold a #212, and a yes to one is not a yes to the other.
      && !tasks.some((task) => [...newest.tasks.values()].some((held) => held.displayId === task.displayId));
    const ask: PendingAsk = joins
      ? newest
      : { marker: newMarker(), agentSessionId, tasks: new Map(), askedIds: new Set(), deed: null, answered: false, lastAddedAt: now };
    for (const task of tasks) {
      ask.tasks.set(task.taskId, task);
      ask.askedIds.add(task.displayId);
    }
    ask.lastAddedAt = now;
    this.asksBySession.set(sessionId, [...asks.filter((held) => held !== ask && isOpen(held)), ask]);
    return ask;
  }

  /** The question that states exactly this, or null. */
  findDeed(sessionId: string, agentSessionId: string, deed: ApprovalDeed): PendingAsk | null {
    return this.asksOf(sessionId, agentSessionId).find((ask) => ask.deed?.key === deed.key) ?? null;
  }

  /** Ask about this alone. An older question about the same thing, or in the same words, is dropped, answered or not. */
  addDeed(sessionId: string, agentSessionId: string, deed: ApprovalDeed): PendingAsk {
    const ask: PendingAsk = { marker: newMarker(), agentSessionId, tasks: new Map(), askedIds: new Set(), deed, answered: false, lastAddedAt: Date.now() };
    const kept = this.asksOf(sessionId, agentSessionId).filter((held) => isOpen(held) && held.deed?.subject !== deed.subject && held.deed?.question !== deed.question);
    this.asksBySession.set(sessionId, [...kept, ask]);
    return ask;
  }

  /** The answer was used. A yes deletes one thing once. */
  useDeed(ask: PendingAsk): void {
    ask.answered = true;
    ask.deed = null;
  }

  /** An answer was used for these tasks. It still stands for the question's others. */
  use(ask: PendingAsk, tasks: readonly ApprovalTask[]): void {
    ask.answered = true;
    this.remove(ask, tasks);
  }

  /** Drop the questions of sessions that are gone. */
  retain(isLive: (sessionId: string) => boolean): void {
    for (const sessionId of this.asksBySession.keys()) {
      if (!isLive(sessionId)) this.asksBySession.delete(sessionId);
    }
  }

  clear(): void {
    this.asksBySession.clear();
  }

  private asksOf(sessionId: string, agentSessionId: string): PendingAsk[] {
    return (this.asksBySession.get(sessionId) ?? []).filter((ask) => ask.agentSessionId === agentSessionId);
  }

  private remove(ask: PendingAsk, tasks: readonly ApprovalTask[]): void {
    for (const task of tasks) ask.tasks.delete(task.taskId);
  }
}
