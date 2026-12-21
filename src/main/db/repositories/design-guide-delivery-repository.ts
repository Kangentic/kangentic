import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { writeTransaction } from '../transaction';

/** How long a delivery is remembered. A conversation left that long costs one more copy of the guide. */
export const GUIDE_DELIVERY_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** The key a guide's text is recorded under: a SHA-256 of the text as sent. */
export function designGuideKey(guide: string): string {
  return createHash('sha256').update(guide.trim()).digest('hex');
}

/**
 * Which agent conversations have the design guide (#1370), so a restart does
 * not paste it again into a conversation that carries on. Keyed by the agent's
 * own conversation id. Nothing here reads the hash since a changed guide stopped
 * going again (#1510). It is still written: 0.73.x compares it on the same
 * database, and the column is NOT NULL.
 */
export class DesignGuideDeliveryRepository {
  constructor(private db: Database.Database) {}

  /** Whether the conversation has a guide, whichever text it was. */
  hasGuide(conversationId: string): boolean {
    return this.db
      .prepare('SELECT 1 FROM design_guide_deliveries WHERE conversation_id = ?')
      .get(conversationId) !== undefined;
  }

  /** The conversation has this guide now. Prunes deliveries past their keep. */
  record(conversationId: string, guide: string, now: Date = new Date()): void {
    const cutoff = new Date(now.getTime() - GUIDE_DELIVERY_KEPT_MS).toISOString();
    writeTransaction(this.db, () => {
      this.db.prepare(`
        INSERT INTO design_guide_deliveries (conversation_id, guide_hash, sent_at) VALUES (?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET guide_hash = excluded.guide_hash, sent_at = excluded.sent_at
      `).run(conversationId, designGuideKey(guide), now.toISOString());
      this.db.prepare('DELETE FROM design_guide_deliveries WHERE sent_at < ?').run(cutoff);
    })();
  }

  /** The conversation does not hold the guide: it compacted, or the message that carried it never went in. */
  forget(conversationId: string): void {
    this.db.prepare('DELETE FROM design_guide_deliveries WHERE conversation_id = ?').run(conversationId);
  }
}
