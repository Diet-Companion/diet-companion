import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { EntryKind, PlanTx } from "../plan-store.js";
import type { PostgresPlanStore } from "../postgres-plan-store.js";
import { removePlanEntriesOfProduct } from "../postgres-shopping-plan-store.js";
import type { PostgresProductStore } from "../postgres-store.js";
import type { MessageHandle, MessageStore, StoredMemory, UndoRecord } from "./message-store.js";

/** Every memory, oldest first, on a pool or on the client of an open transaction. */
async function readMemories(db: pg.Pool | pg.PoolClient): Promise<StoredMemory[]> {
  const found = await db.query<{
    id: string;
    text: string;
    origin: "stated" | "noticed";
    created_at: Date;
    pattern_key: string | null;
  }>("SELECT id, text, origin, created_at, pattern_key FROM memories ORDER BY created_at, id");
  return found.rows;
}

/** The dismissed pattern keys, on a pool or on the client of an open transaction (ADR-056/C-003). */
async function readDismissed(db: pg.Pool | pg.PoolClient): Promise<string[]> {
  const found = await db.query<{ pattern_key: string }>("SELECT pattern_key FROM dismissed_patterns ORDER BY pattern_key");
  return found.rows.map((row) => row.pattern_key);
}

/**
 * Deletes a memory and, when it has a pattern key, records the key as dismissed on the same client, ignoring a key
 * already there (ADR-056/C-002). True when the memory was there.
 */
async function deleteDismissing(client: pg.PoolClient, id: string, at: Date): Promise<boolean> {
  const gone = await client.query<{ pattern_key: string | null }>(
    "DELETE FROM memories WHERE id = $1::text RETURNING pattern_key",
    [id],
  );
  const key = gone.rows[0]?.pattern_key;
  if (key) {
    await client.query(
      "INSERT INTO dismissed_patterns (pattern_key, dismissed_at) VALUES ($1::text, $2::timestamptz) ON CONFLICT DO NOTHING",
      [key, at],
    );
  }
  return gone.rows.length === 1;
}

interface UndoRowRecord {
  reply_id: string;
  seq: number;
  kind: string;
  before: Record<string, unknown>;
}

/**
 * The handle on PostgreSQL (ADR-046/C-015): one client and one transaction for the plan entry operations and the
 * product operations. The day row is locked and checked only when the first entry operation asks for it (for the day
 * that call names, else the run's day), so a message that only adds a product commits when today is closed
 * (ADR-046/C-016). A throw rolls everything back. The undo rows are written and read on the same client, so they
 * commit or roll back with the message (ADR-034/C-013, C-014).
 */
export class PostgresMessageStore implements MessageStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly plans: PostgresPlanStore,
    private readonly products: PostgresProductStore,
    private readonly newId: () => string = randomUUID,
  ) {}

  listMemories(): Promise<StoredMemory[]> {
    return readMemories(this.pool);
  }

  async editMemory(id: string, text: string, at: Date): Promise<StoredMemory | undefined> {
    const changed = await this.pool.query<StoredMemory>(
      "UPDATE memories SET text = $2::text, updated_at = $3 WHERE id = $1::text RETURNING id, text, origin, created_at",
      [id, text, at],
    );
    return changed.rows[0];
  }

  async removeMemory(id: string, at: Date = new Date()): Promise<boolean> {
    // The memory page (ADR-056/C-002): the delete and the dismissal are one transaction.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const gone = await deleteDismissing(client, id, at);
      await client.query("COMMIT");
      return gone;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  listDismissedPatterns(): Promise<string[]> {
    return readDismissed(this.pool);
  }

  async run<T>(day: string, at: Date, work: (handle: MessageHandle) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let entries: Promise<PlanTx> | undefined;
      const handle: MessageHandle = {
        entries: (forDay = day, kind: EntryKind = "log") => {
          entries ??= this.plans.lockDay(client, forDay, at).then(() => this.plans.tx(client, forDay, at, kind));
          return entries;
        },
        markEntry: async (entryId) => {
          await client.query("INSERT INTO assistant_marks (target_type, target_id) VALUES ('entry', $1::text)", [entryId]);
        },
        addProduct: (product) => this.products.addMarkedOn(client, product),
        writeUndo: async (replyId, records) => {
          for (const [index, record] of records.entries()) {
            const { kind, ...before } = record;
            await client.query(
              `INSERT INTO assistant_undo (reply_id, seq, kind, "before") VALUES ($1::text, $2::integer, $3::text, $4::jsonb)`,
              [replyId, index + 1, kind, JSON.stringify(before)],
            );
          }
        },
        readUndo: async (replyIds) => {
          // The lock lasts until COMMIT or ROLLBACK: a second undo waits here, then reads the first one's undid row.
          await client.query("SELECT pg_advisory_xact_lock(hashtext('assistant_undo'))");
          const ids = [...replyIds];
          const found = await client.query<UndoRowRecord>(
            `SELECT reply_id, seq, kind, "before" FROM assistant_undo
             WHERE reply_id = ANY($1::text[]) AND kind <> 'undid' ORDER BY reply_id, seq`,
            [ids],
          );
          const named = await client.query<{ id: string }>(
            `SELECT DISTINCT "before"->>'reply_id' AS id FROM assistant_undo
             WHERE kind = 'undid' AND "before"->>'reply_id' = ANY($1::text[])`,
            [ids],
          );
          return {
            rows: found.rows.map((row) => ({
              reply_id: row.reply_id,
              seq: row.seq,
              record: { kind: row.kind, ...row.before } as unknown as UndoRecord,
            })),
            undone: named.rows.map((row) => row.id),
          };
        },
        writeUsedMemories: async (replyId, memoryIds) => {
          for (const memoryId of memoryIds) {
            await client.query(
              "INSERT INTO assistant_reply_used_memories (reply_id, memory_id) VALUES ($1::text, $2::text) ON CONFLICT DO NOTHING",
              [replyId, memoryId],
            );
          }
        },
        readUsedMemories: async (replyId) => {
          const found = await client.query<{ memory_id: string }>(
            "SELECT memory_id FROM assistant_reply_used_memories WHERE reply_id = $1::text ORDER BY memory_id",
            [replyId],
          );
          return found.rows.map((row) => row.memory_id);
        },
        softDeleteProduct: async (id, deletedAt) => {
          // As PostgresProductStore.softDelete does, on this client: a deleted or replaced product changes nothing.
          const changed = await client.query(
            "UPDATE products SET deleted_at = $2::timestamptz WHERE id = $1::text AND replaced_by IS NULL AND deleted_at IS NULL",
            [id, deletedAt],
          );
          if (changed.rowCount !== 1) return false;
          await removePlanEntriesOfProduct(client, id);
          return true;
        },
        saveMemory: async (text, savedAt, origin = "stated", patternKey) => {
          const id = this.newId();
          await client.query(
            `INSERT INTO memories (id, text, origin, created_at, updated_at, source_reply_id, pattern_key)
             VALUES ($1::text, $2::text, $4::text, $3::timestamptz, $3::timestamptz, NULL, $5::text)`,
            [id, text, savedAt, origin, patternKey ?? null],
          );
          return { id, text, origin, created_at: savedAt, pattern_key: patternKey ?? null };
        },
        lockMemories: async () => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext('memories'))");
        },
        // On this client, so a memory saved earlier in the same transaction is seen.
        listMemories: () => readMemories(client),
        deleteMemory: async (id) => {
          const gone = await client.query("DELETE FROM memories WHERE id = $1::text", [id]);
          return gone.rowCount === 1;
        },
        deleteMemoryDismissing: (id) => deleteDismissing(client, id, at),
        listDismissedPatterns: () => readDismissed(client),
        restoreMemory: async (memory) => {
          await client.query(
            `INSERT INTO memories (id, text, origin, created_at, updated_at, source_reply_id, pattern_key)
             VALUES ($1::text, $2::text, $3::text, $4::timestamptz, $4::timestamptz, NULL, $5::text)`,
            [memory.id, memory.text, memory.origin, memory.created_at, memory.pattern_key ?? null],
          );
        },
      };
      const result = await work(handle);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
