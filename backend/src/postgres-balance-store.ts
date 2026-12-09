import type pg from "pg";
import { BALANCE_NUTRIENTS, type BalanceNutrient, type BalanceStore, type ShareSet, type StoredBalance } from "./balance-store.js";
import { MEALS } from "./plan-store.js";

/** BalanceStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). */
export class PostgresBalanceStore implements BalanceStore {
  constructor(private readonly pool: pg.Pool) {}

  async read(): Promise<StoredBalance> {
    const found = await this.pool.query<{ nutrient: BalanceNutrient; meal: keyof ShareSet; share: number }>(
      "SELECT nutrient, meal, share FROM daily_balance",
    );
    const result: StoredBalance = { calories: null, protein: null, fat: null };
    for (const nutrient of BALANCE_NUTRIENTS) {
      const rows = found.rows.filter((row) => row.nutrient === nutrient);
      if (rows.length !== MEALS.length) continue;
      const shares = {} as ShareSet;
      for (const row of rows) shares[row.meal] = row.share;
      result[nutrient] = shares;
    }
    return result;
  }

  /** The five rows of one nutrient are written in one transaction; a failure leaves the earlier balance (ADR-027/C-007). */
  async save(nutrient: BalanceNutrient, shares: ShareSet): Promise<ShareSet> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const meal of MEALS) {
        await client.query(
          `INSERT INTO daily_balance (nutrient, meal, share) VALUES ($1, $2, $3)
           ON CONFLICT (nutrient, meal) DO UPDATE SET share = EXCLUDED.share`,
          [nutrient, meal, shares[meal]],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return { ...shares };
  }
}
