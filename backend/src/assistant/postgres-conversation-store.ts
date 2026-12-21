import type pg from "pg";
import type { ConversationStore, StoredTurn } from "./conversation-store.js";

/**
 * ConversationStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). Only CMP-002 reaches these tables (ADR-003/C-002).
 * Reads are plain queries. The lock test and the message transaction of ADR-034 come in a later slice.
 */
export class PostgresConversationStore implements ConversationStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly newId: () => string,
  ) {}

  async turnsOf(day: string): Promise<StoredTurn[]> {
    const found = await this.pool.query<StoredTurn>(
      `SELECT m.id, m.sequence, m.role, m.content AS text, m.outcome, m.screen_ref, m.created_at, m.photo_read, m.memory_refusal
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.day = $1::date ORDER BY m.sequence`,
      [day],
    );
    return found.rows;
  }

  async listDays(): Promise<Array<{ date: string; message_count: number }>> {
    const found = await this.pool.query<{ date: string; message_count: number }>(
      `SELECT to_char(c.day, 'YYYY-MM-DD') AS date, count(m.id)::integer AS message_count
       FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
       GROUP BY c.id, c.day ORDER BY c.day DESC`,
    );
    return found.rows;
  }

  /** One transaction: the undo rows of every stored reply, then every conversation (its messages cascade). */
  async deleteAll(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM assistant_undo WHERE reply_id IN (SELECT id FROM messages)");
      await client.query("DELETE FROM conversations");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  reserveIds(): { owner: string; reply: string } {
    return { owner: this.newId(), reply: this.newId() };
  }

  /** One idempotent transaction: undo rows of the replies, then the conversations (messages cascade) (ADR-043/C-001). */
  async deleteBefore(firstKeptDay: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `DELETE FROM assistant_undo WHERE reply_id IN (
           SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.day < $1::date)`,
        [firstKeptDay],
      );
      const removed = await client.query("DELETE FROM conversations WHERE day < $1::date", [firstKeptDay]);
      await client.query("COMMIT");
      return removed.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** One short transaction: the day's conversation is created when missing, then the two messages get the next sequences. */
  async append(
    day: string,
    owner: { text: string; at: Date; id?: string | undefined; photo_read?: string | undefined },
    reply: {
      text: string;
      outcome: string;
      screen_ref: string | null;
      at: Date;
      id?: string | undefined;
      memory_refusal?: string | null | undefined;
    },
  ): Promise<{ replyNumber: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const conversation = await client.query<{ id: string }>(
        `INSERT INTO conversations (id, day) VALUES ($1::text, $2::date)
         ON CONFLICT (day) DO UPDATE SET day = EXCLUDED.day RETURNING id`,
        [this.newId(), day],
      );
      const conversationId = conversation.rows[0]!.id;
      const last = await client.query<{ n: number }>(
        "SELECT coalesce(max(sequence), 0)::integer AS n FROM messages WHERE conversation_id = $1::text",
        [conversationId],
      );
      const next = last.rows[0]!.n + 1;
      const insert = `INSERT INTO messages (id, conversation_id, sequence, role, content, outcome, screen_ref, created_at, photo_read, memory_refusal)
         VALUES ($1::text, $2::text, $3::integer, $4::text, $5::text, $6::text, $7::text, $8::timestamptz, $9::text, $10::text)`;
      await client.query(insert, [
        owner.id ?? this.newId(),
        conversationId,
        next,
        "owner",
        owner.text,
        null,
        null,
        owner.at,
        owner.photo_read ?? null,
        null,
      ]);
      await client.query(insert, [
        reply.id ?? this.newId(),
        conversationId,
        next + 1,
        "assistant",
        reply.text,
        reply.outcome,
        reply.screen_ref,
        reply.at,
        null,
        reply.memory_refusal ?? null,
      ]);
      const replies = await client.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM messages WHERE conversation_id = $1::text AND role = 'assistant'",
        [conversationId],
      );
      await client.query("COMMIT");
      return { replyNumber: replies.rows[0]!.n };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
