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
 * Which agent conversations have the design guide (#1370), and which text, so
 * a restart does not paste it again into a conversation that carries on. Keyed
 * by the agent's own conversation id. Only a hash is kept, never the text.
 */
export class DesignGuideDeliveryRepository {
  constructor(private db: Database.Database) {}

  /** The hash of the guide the conversation has, or null when it has none. */
  guideHashFor(conversationId: string): string | null {
    const row = this.db
      .prepare('SELECT guide_hash FROM design_guide_deliveries WHERE conversation_id = ?')
      .get(conversationId) as { guide_hash: string } | undefined;
    return row?.guide_hash ?? null;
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
