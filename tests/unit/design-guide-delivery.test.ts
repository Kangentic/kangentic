/**
 * When the design guide goes to an agent (#1370). Each copy stays in the conversation for good, so
 * it goes once per conversation, and again only when the conversation no longer holds it: the
 * owner edited it, the conversation compacted, or the terminal moved to a new conversation. A
 * restart that carries a conversation on must not paste it again, so the delivery lives in the
 * project's database, read here through the real migrations.
 */
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ database: null as unknown, reports: [] as string[] }));
vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: () => state.database }));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report: (_error: unknown, options: { tags: { stage: string } }) => { state.reports.push(options.tags.stage); } }),
}));

import { runProjectMigrations } from '../../src/main/db/migrations';
import { DesignGuideDeliveryRepository, GUIDE_DELIVERY_KEPT_MS } from '../../src/main/db/repositories/design-guide-delivery-repository';
import { forgetGuide, guideDelivery, registerDesignGuideDelivery } from '../../src/main/artifacts/design-guide-delivery';
import { EventType } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const PROJECT = 'project-1';
const GUIDE = 'One decision per board.';
const EDITED = 'Draw every option side by side.';

let database: Database.Database;
let sessionCounter = 0;
/** A session id no earlier test used, so the module's memory starts empty for it. */
const newSession = () => `session-${++sessionCounter}`;

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  state.database = database;
  state.reports.length = 0;
});

afterEach(() => {
  if (database.open) database.close();
});

/** Deliver a message and say whether it carried the guide, as `artifact-delivery.ts` does. */
function deliver(sessionId: string, conversation: string | null, guide = GUIDE, reportsCompaction = true): boolean {
  const delivery = guideDelivery(PROJECT, sessionId, guide, { id: conversation, reportsCompaction });
  delivery.delivered();
  return delivery.guide !== null;
}

/** A session manager that only emits, with the sessions it knows. */
function compactionRig(sessions: Record<string, { projectId: string; agentSessionId?: string }>) {
  const sessionManager = Object.assign(new EventEmitter(), {
    getSession: (sessionId: string) => sessions[sessionId],
  });
  registerDesignGuideDelivery({ sessionManager } as unknown as IpcContext);
  return (sessionId: string) => sessionManager.emit('event', sessionId, { ts: 0, type: EventType.Compact });
}

describe('the design guide delivery', () => {
  it('goes once per conversation, and not again after a restart carries the conversation on', () => {
    const before = newSession();
    expect([deliver(before, 'conversation-a'), deliver(before, 'conversation-a')]).toEqual([true, false]);
    // The resumed conversation runs in a new session row after the restart.
    forgetGuide(before);
    expect(deliver(newSession(), 'conversation-a')).toBe(false);
  });

  it('goes again after the owner edits it, and a restart keeps the edited one', () => {
    const session = newSession();
    expect([deliver(session, 'conversation-b'), deliver(session, 'conversation-b', EDITED)]).toEqual([true, true]);
    expect(deliver(newSession(), 'conversation-b', EDITED)).toBe(false);
    expect(deliver(newSession(), 'conversation-b', GUIDE)).toBe(true);
  });

  it('goes again after the conversation compacts, even across a restart', () => {
    const session = newSession();
    const compact = compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-c' } });
    expect(deliver(session, 'conversation-c')).toBe(true);
    compact(session);
    forgetGuide(session);
    expect(deliver(newSession(), 'conversation-c')).toBe(true);
  });

  it('is not recorded when the conversation compacts while its message goes in', () => {
    const session = newSession();
    const compact = compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-i' } });
    const delivery = guideDelivery(PROJECT, session, GUIDE, { id: 'conversation-i', reportsCompaction: true });
    expect(delivery.guide).toBe(GUIDE);
    compact(session);
    delivery.delivered();
    expect(deliver(session, 'conversation-i')).toBe(true);
  });

  it('goes again in each new session of an agent that cannot say it compacted', () => {
    const before = newSession();
    expect([deliver(before, 'conversation-j', GUIDE, false), deliver(before, 'conversation-j', GUIDE, false)]).toEqual([true, false]);
    forgetGuide(before);
    expect(deliver(newSession(), 'conversation-j', GUIDE, false)).toBe(true);
    expect(new DesignGuideDeliveryRepository(database).guideHashFor('conversation-j')).toBeNull();
  });

  it('goes with a held message, which no session has yet', () => {
    const held = guideDelivery(PROJECT, null, GUIDE, { id: null, reportsCompaction: true });
    held.delivered();
    expect(held.guide).toBe(GUIDE);
    expect(guideDelivery(PROJECT, null, GUIDE, { id: null, reportsCompaction: true }).guide).toBe(GUIDE);
  });

  it('goes again when the terminal moves to a new conversation, as a /clear does', () => {
    const session = newSession();
    expect([deliver(session, 'conversation-d'), deliver(session, 'conversation-e')]).toEqual([true, true]);
  });

  it('keeps a guide sent before the agent named its conversation, once it does', () => {
    const session = newSession();
    expect([deliver(session, null), deliver(session, 'conversation-f')]).toEqual([true, false]);
    expect(deliver(newSession(), 'conversation-f')).toBe(false);
  });

  it('is sent when its delivery cannot be read, and the failure is reported', () => {
    const session = newSession();
    expect(deliver(session, 'conversation-g')).toBe(true);
    database.close();
    expect(deliver(newSession(), 'conversation-g')).toBe(true);
    expect(state.reports).toContain('guide_read');
  });

  it('forgets a delivery past its keep the next time one is recorded', () => {
    const repository = new DesignGuideDeliveryRepository(database);
    const now = new Date('2026-12-13T00:00:00.000Z');
    repository.record('conversation-old', GUIDE, new Date(now.getTime() - GUIDE_DELIVERY_KEPT_MS - 1000));
    repository.record('conversation-new', GUIDE, now);
    expect(repository.guideHashFor('conversation-old')).toBeNull();
    expect(repository.guideHashFor('conversation-new')).not.toBeNull();
  });

  it('keeps its table when the migrations run again', () => {
    new DesignGuideDeliveryRepository(database).record('conversation-h', GUIDE);
    runProjectMigrations(database);
    expect(new DesignGuideDeliveryRepository(database).guideHashFor('conversation-h')).not.toBeNull();
  });
});
