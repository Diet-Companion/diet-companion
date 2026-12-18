import type pg from "pg";
import type { EntryKind, PlanTx } from "../plan-store.js";
import type { PostgresPlanStore } from "../postgres-plan-store.js";
import { removePlanEntriesOfProduct } from "../postgres-shopping-plan-store.js";
import type { PostgresProductStore } from "../postgres-store.js";
import type { MessageHandle, MessageStore, UndoRecord } from "./message-store.js";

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
  ) {}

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
