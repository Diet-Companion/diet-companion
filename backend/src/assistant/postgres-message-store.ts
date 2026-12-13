import type pg from "pg";
import type { PlanTx } from "../plan-store.js";
import type { PostgresPlanStore } from "../postgres-plan-store.js";
import type { PostgresProductStore } from "../postgres-store.js";
import type { MessageHandle, MessageStore } from "./message-store.js";

/**
 * The handle on PostgreSQL (ADR-046/C-015): one client and one transaction for the plan entry operations and the
 * product operations. The day row is locked and checked only when the first entry operation asks for it, so a message
 * that only adds a product commits when today is closed (ADR-046/C-016). A throw rolls everything back.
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
        entries: () => {
          entries ??= this.plans.lockDay(client, day, at).then(() => this.plans.tx(client, day, at, "log"));
          return entries;
        },
        markEntry: async (entryId) => {
          await client.query("INSERT INTO assistant_marks (target_type, target_id) VALUES ('entry', $1::text)", [entryId]);
        },
        addProduct: (product) => this.products.addMarkedOn(client, product),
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
