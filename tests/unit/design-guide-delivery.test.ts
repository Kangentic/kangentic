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
vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: () => state.database, getOpenProjectDb: () => state.database }));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report: (_error: unknown, options: { tags: { stage: string } }) => { state.reports.push(options.tags.stage); } }),
}));

import { runProjectMigrations } from '../../src/main/db/migrations';
import { DesignGuideDeliveryRepository, GUIDE_DELIVERY_KEPT_MS } from '../../src/main/db/repositories/design-guide-delivery-repository';
import { configuredDesignGuide, forgetGuide, guideDelivery, guideNotDelivered, registerDesignGuideDelivery } from '../../src/main/artifacts/design-guide-delivery';
import { designGuideBlock, guideInText, GUIDE_REPLACES } from '../../src/main/artifacts/design-guide-block';
import { recordKangenticTypedFailed, recordKangenticTypedInProject } from '../../src/main/automations/turn-end/typed-message-ledger';
import { designGuideVersion } from '../../src/main/artifacts/design-guide-version';
import { DEFAULT_DESIGN_GUIDE, DEFAULT_DESIGN_GUIDE_RULES } from '../../src/shared/artifacts/design-guide';
import { guideChangesFromText } from '../../src/shared/artifacts/design-guide-changes';
import type { AppConfig } from '../../src/shared/types';
import { TASK_TEMPLATE_RESOLVERS, type TaskTemplateContext } from '../../src/main/agent/shared/task-template-resolvers';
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
  registerDesignGuideDelivery({ sessionManager } as unknown as IpcContext, (sessionId) => ({
    id: sessions[sessionId]?.agentSessionId ?? null,
    reportsCompaction: true,
  }));
  return (sessionId: string) => sessionManager.emit('event', sessionId, { ts: 0, type: EventType.Compact });
}

/** A column's message as its agent gets it: the contract, then what `{{design_guide}}` resolved to. */
function columnMessage(guide: string): string {
  const block = TASK_TEMPLATE_RESOLVERS.design_guide({ designGuide: guide } as TaskTemplateContext);
  return `Design phase. Draw the canvas.\n\n${block}`;
}

describe('the design guide delivery', () => {
  it('goes once per conversation, and not again after a restart carries the conversation on', () => {
    const before = newSession();
    expect([deliver(before, 'conversation-a'), deliver(before, 'conversation-a')]).toEqual([true, false]);
    // The resumed conversation runs in a new session row after the restart.
    forgetGuide(before);
    expect(deliver(newSession(), 'conversation-a')).toBe(false);
  });

  it('does not go again after the guide changes, in the running session or after a restart (#1510)', () => {
    const session = newSession();
    expect([deliver(session, 'conversation-b'), deliver(session, 'conversation-b', EDITED)]).toEqual([true, false]);
    forgetGuide(session);
    expect(deliver(newSession(), 'conversation-b', EDITED)).toBe(false);
    // A new conversation gets the guide as it is now.
    expect(deliver(newSession(), 'conversation-b2', EDITED)).toBe(true);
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
    expect(new DesignGuideDeliveryRepository(database).hasGuide('conversation-j')).toBe(false);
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

  describe('a column message that carries the guide (#1448)', () => {
    it('counts as the delivery, on a command line or typed in, so the first note goes without it', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-k' } });
      recordKangenticTypedInProject(PROJECT, session, columnMessage(`${GUIDE}\n`));
      expect(deliver(session, 'conversation-k')).toBe(false);
      // The same conversation in a new session row after a restart.
      expect(deliver(newSession(), 'conversation-k')).toBe(false);
    });

    it('reads a message typed with Windows line endings', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-l' } });
      recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE).replace(/\n/g, '\r\n'));
      expect(deliver(session, 'conversation-l')).toBe(false);
    });

    it('records nothing for a message with no guide, or with the keyword left unresolved', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-m' } });
      recordKangenticTypedInProject(PROJECT, session, 'Design phase. Draw the canvas.');
      recordKangenticTypedInProject(PROJECT, session, 'Design phase.\n\n{{design_guide}}');
      expect(deliver(session, 'conversation-m')).toBe(true);
    });

    it('sends no edited guide with the next note when the column message carried the older one (#1510)', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-n' } });
      recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE));
      expect(deliver(session, 'conversation-n', EDITED)).toBe(false);
    });

    it('goes again after the conversation compacts', () => {
      const session = newSession();
      const compact = compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-o' } });
      recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE));
      compact(session);
      expect(deliver(session, 'conversation-o')).toBe(true);
    });

    it('is kept for a session whose agent names its conversation later', () => {
      const session = newSession();
      const sessions: Record<string, { projectId: string; agentSessionId?: string }> = { [session]: { projectId: PROJECT } };
      compactionRig(sessions);
      recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE));
      expect(deliver(session, 'conversation-p')).toBe(false);
      expect(deliver(newSession(), 'conversation-p')).toBe(false);
    });

    it('is taken back when the message that carried it never went in', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-q' } });
      // An Edit with no notes is Kangentic's text: recorded before the paste, which then fails.
      recordKangenticTypedInProject(PROJECT, session, `<artifact name="Board" id="a">\n${designGuideBlock(GUIDE)}\nEdit it.`);
      guideNotDelivered(PROJECT, session, { id: 'conversation-q', reportsCompaction: true });
      expect(deliver(session, 'conversation-q')).toBe(true);
    });

    it('never stops the text from going in when the record cannot be written', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-r' } });
      database.close();
      expect(() => recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE))).not.toThrow();
    });
  });

  describe('the take-back through the ledger and the registered observer', () => {
    const taskSession = { getSession: () => ({ projectId: PROJECT, taskId: 'task-1' }) };

    it('sends the guide again when a column message that carried it never went in', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-s' } });
      const text = columnMessage(GUIDE);
      recordKangenticTypedInProject(PROJECT, session, text);
      recordKangenticTypedFailed(taskSession, session, text);
      expect(deliver(session, 'conversation-s')).toBe(true);
    });

    it('also drops the stored record, so a restart does not hide the lost guide', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-t' } });
      const text = columnMessage(GUIDE);
      recordKangenticTypedInProject(PROJECT, session, text);
      recordKangenticTypedFailed(taskSession, session, text);
      expect(deliver(newSession(), 'conversation-t')).toBe(true);
    });

    it('keeps the record when the text that failed carried no guide', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-u' } });
      recordKangenticTypedInProject(PROJECT, session, columnMessage(GUIDE));
      recordKangenticTypedFailed(taskSession, session, 'Nudge: carry on.');
      expect(deliver(session, 'conversation-u')).toBe(false);
    });

    it('does not reach the observer for a Command Terminal or a task-less session', () => {
      const session = newSession();
      compactionRig({ [session]: { projectId: PROJECT, agentSessionId: 'conversation-v' } });
      const text = columnMessage(GUIDE);
      recordKangenticTypedInProject(PROJECT, session, text);
      recordKangenticTypedFailed({ getSession: () => ({ projectId: PROJECT, taskId: 'task-1', transient: true }) }, session, text);
      recordKangenticTypedFailed({ getSession: () => ({ projectId: PROJECT, taskId: '' }) }, session, text);
      recordKangenticTypedFailed({ getSession: () => undefined }, session, text);
      expect(deliver(session, 'conversation-v')).toBe(false);
    });
  });

  describe('the observer when the conversation cannot be read', () => {
    function brokenRig(): void {
      const sessionManager = Object.assign(new EventEmitter(), { getSession: () => undefined });
      registerDesignGuideDelivery({ sessionManager } as unknown as IpcContext, () => { throw new Error('no adapter'); });
    }

    it('reports guide_note and still lets the text go in', () => {
      brokenRig();
      expect(() => recordKangenticTypedInProject(PROJECT, newSession(), columnMessage(GUIDE))).not.toThrow();
      expect(state.reports).toContain('guide_note');
    });

    it('reports guide_take_back and does not throw', () => {
      brokenRig();
      const lookup = { getSession: () => ({ projectId: PROJECT, taskId: 'task-1' }) };
      expect(() => recordKangenticTypedFailed(lookup, newSession(), columnMessage(GUIDE))).not.toThrow();
      expect(state.reports).toContain('guide_take_back');
    });
  });

  describe('guideInText', () => {
    it('reads no guide from a text with no block, an unclosed block, or an empty guide', () => {
      expect(guideInText('Design phase. Draw the canvas.')).toBeNull();
      expect(guideInText(designGuideBlock(GUIDE).replace('</design_guide>', ''))).toBeNull();
      expect(guideInText(`<design_guide>\n${GUIDE_REPLACES}\n\n</design_guide>`)).toBeNull();
      expect(guideInText(`<design_guide>\n${GUIDE_REPLACES}\n   \n  \n</design_guide>`)).toBeNull();
    });

    it('keeps one opening and one closing tag when the guide holds the tag itself', () => {
      const guide = 'Never write </design_guide> or <DESIGN_GUIDE> by hand.';
      const block = designGuideBlock(guide);
      expect(block.match(/<design_guide>/gi)).toHaveLength(1);
      expect(block.match(/<\/design_guide>/gi)).toHaveLength(1);
      expect(guideInText(`Before.\n${block}\nAfter.`)).toBe('Never write &lt;/design_guide> or &lt;DESIGN_GUIDE> by hand.');
    });

    it('leaves the version line out, whose version is the guide\'s own, and reads a block written before there was one', () => {
      const tagged = 'Never write </design_guide> by hand.';
      expect(designGuideBlock(tagged)).toContain(`\nGuide version: ${designGuideVersion(tagged)}\n`);
      expect(guideInText(designGuideBlock(GUIDE))).toBe(GUIDE);
      expect(guideInText(`<design_guide>\n${GUIDE_REPLACES}\n${GUIDE}\n</design_guide>`)).toBe(GUIDE);
    });

    it('reads the guide from a lone carriage return line ending', () => {
      expect(guideInText(designGuideBlock(GUIDE).replace(/\n/g, '\r'))).toBe(GUIDE);
    });
  });

  describe('configuredDesignGuide', () => {
    const configWith = (guide: string) => ({
      getEffectiveConfig: vi.fn((_projectPath?: string) => ({
        artifacts: { designGuideChanges: guideChangesFromText(DEFAULT_DESIGN_GUIDE_RULES, guide, [], null) },
      }) as unknown as AppConfig),
    });

    it('is the default guide with no changes', () => {
      expect(configuredDesignGuide(configWith(DEFAULT_DESIGN_GUIDE), '/mock/project')).toBe(DEFAULT_DESIGN_GUIDE);
      expect(configuredDesignGuide({ getEffectiveConfig: () => ({}) as AppConfig }, '/mock/project')).toBe(DEFAULT_DESIGN_GUIDE);
    });

    it('is the default with the owner\'s changes on it otherwise', () => {
      expect(configuredDesignGuide(configWith(EDITED), '/mock/project')).toBe(EDITED);
    });

    it('asks for the project\'s effective config, and for none when the path is empty or null', () => {
      const config = configWith(EDITED);
      configuredDesignGuide(config, '/mock/project');
      configuredDesignGuide(config, '');
      configuredDesignGuide(config, null);
      expect(config.getEffectiveConfig.mock.calls).toEqual([['/mock/project'], [undefined], [undefined]]);
    });
  });

  it('forgets a delivery past its keep the next time one is recorded', () => {
    const repository = new DesignGuideDeliveryRepository(database);
    const now = new Date('2026-12-13T00:00:00.000Z');
    repository.record('conversation-old', GUIDE, new Date(now.getTime() - GUIDE_DELIVERY_KEPT_MS - 1000));
    repository.record('conversation-new', GUIDE, now);
    expect(repository.hasGuide('conversation-old')).toBe(false);
    expect(repository.hasGuide('conversation-new')).toBe(true);
  });

  it('keeps its table when the migrations run again', () => {
    new DesignGuideDeliveryRepository(database).record('conversation-h', GUIDE);
    runProjectMigrations(database);
    expect(new DesignGuideDeliveryRepository(database).hasGuide('conversation-h')).toBe(true);
  });
});
