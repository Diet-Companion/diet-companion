import type pg from "pg";
import type {
  NewShoppingEntry,
  NewShoppingPlan,
  ShoppingAmount,
  ShoppingPlanStore,
  StoredShoppingEntry,
  StoredShoppingPlan,
} from "./shopping-plan-store.js";

const ENTRY_COLUMNS = "id, position, product_id, grams, pieces, mark, alternative_entry_id";

/**
 * The one repository function that takes a product off the plan (ADR-027/C-003). A versioned editProduct and
 * deleteProduct both call it on their own transaction, so the product change and the removal commit or roll back
 * together. It deletes plan_entries rows only; product rows are never deleted (ADR-010/C-002).
 */
export async function removePlanEntriesOfProduct(client: pg.PoolClient, productId: string): Promise<void> {
  await client.query("DELETE FROM plan_entries WHERE product_id = $1::text", [productId]);
}

/** ShoppingPlanStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). One weekly_plan row at most (ADR-027/C-001). */
export class PostgresShoppingPlanStore implements ShoppingPlanStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly newId: () => string,
  ) {}

  async read(): Promise<StoredShoppingPlan | undefined> {
    const plan = await this.pool.query<{ id: string; starts_on: string; ends_on: string }>(
      "SELECT id, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on FROM weekly_plan",
    );
    const row = plan.rows[0];
    if (!row) return undefined;
    const entries = await this.pool.query<StoredShoppingEntry>(
      `SELECT ${ENTRY_COLUMNS} FROM plan_entries WHERE plan_id = $1::text ORDER BY position`,
      [row.id],
    );
    return { id: row.id, starts_on: row.starts_on, ends_on: row.ends_on, entries: entries.rows };
  }

  /**
   * One transaction (ADR-027/C-002, ADR-028/C-001): lock the weekly_plan row, compute the suggestion, delete the old
   * plan (its entries go by cascade), insert the new plan and its entries. A throw rolls everything back.
   */
  async replace(plan: NewShoppingPlan, suggest: () => Promise<NewShoppingEntry[]>, at: Date): Promise<StoredShoppingPlan> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM weekly_plan FOR UPDATE");
      const entries = await suggest();
      await client.query("DELETE FROM weekly_plan");
      const planId = this.newId();
      await client.query(
        "INSERT INTO weekly_plan (id, starts_on, ends_on, created_at) VALUES ($1::text, $2::date, $3::date, $4::timestamptz)",
        [planId, plan.starts_on, plan.ends_on, at],
      );
      const saved: StoredShoppingEntry[] = [];
      for (const [position, entry] of entries.entries()) {
        const id = this.newId();
        await client.query(
          `INSERT INTO plan_entries (id, plan_id, position, product_id, grams, pieces)
           VALUES ($1::text, $2::text, $3::integer, $4::text, $5::integer, $6::integer)`,
          [id, planId, position, entry.product_id, entry.grams, entry.pieces],
        );
        saved.push({
          id,
          position,
          product_id: entry.product_id,
          grams: entry.grams,
          pieces: entry.pieces,
          mark: null,
          alternative_entry_id: null,
        });
      }
      await client.query("COMMIT");
      return { id: planId, starts_on: plan.starts_on, ends_on: plan.ends_on, entries: saved };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Locks the plan row, then inserts after the last position. Undefined when no plan exists. */
  async addEntry(entry: NewShoppingEntry): Promise<StoredShoppingPlan | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query<{ id: string }>("SELECT id FROM weekly_plan FOR UPDATE");
      const planId = locked.rows[0]?.id;
      if (planId === undefined) {
        await client.query("ROLLBACK");
        return undefined;
      }
      await client.query(
        `INSERT INTO plan_entries (id, plan_id, position, product_id, grams, pieces)
         SELECT $1::text, $2::text, COALESCE(MAX(position) + 1, 0), $3::text, $4::integer, $5::integer
         FROM plan_entries WHERE plan_id = $2::text`,
        [this.newId(), planId, entry.product_id, entry.grams, entry.pieces],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return this.read();
  }

  /** Sets grams and pieces only, so the mark and the alternative pointer stay as they were. */
  async changeEntry(entryId: string, amount: ShoppingAmount): Promise<StoredShoppingPlan | undefined> {
    const result = await this.pool.query(
      "UPDATE plan_entries SET grams = $2::integer, pieces = $3::integer WHERE id = $1::text",
      [entryId, amount.grams, amount.pieces],
    );
    return result.rowCount === 1 ? this.read() : undefined;
  }

  /** An alternative that named the entry has its pointer cleared by the foreign key (ON DELETE SET NULL). */
  async removeEntry(entryId: string): Promise<StoredShoppingPlan | undefined> {
    const result = await this.pool.query("DELETE FROM plan_entries WHERE id = $1::text", [entryId]);
    return result.rowCount === 1 ? this.read() : undefined;
  }
}
