import type pg from "pg";
import type { SpendRow, SpendStore } from "./store.js";

/**
 * SpendStore on PostgreSQL: parameterised SQL over model_spend and app_settings (ADR-008, ADR-035/C-023, C-026).
 * It uses the pool directly, never a message transaction, so a failed message keeps its spend.
 */
export class PostgresSpendStore implements SpendStore {
  constructor(private readonly pool: pg.Pool) {}

  async add(row: SpendRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO model_spend (id, recorded_at, cost_micro_usd, model, input_tokens, output_tokens,
         cache_read_input_tokens, cache_creation_input_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        row.id,
        row.recordedAt,
        row.costMicroUsd,
        row.usage.model,
        row.usage.inputTokens,
        row.usage.outputTokens,
        row.usage.cacheReadInputTokens,
        row.usage.cacheCreationInputTokens,
      ],
    );
  }

  async total(from: Date, to: Date): Promise<number> {
    const found = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(cost_micro_usd), 0)::text AS total FROM model_spend
       WHERE recorded_at >= $1 AND recorded_at < $2`,
      [from, to],
    );
    return Number(found.rows[0]?.total ?? "0");
  }

  async timeZone(initial: string): Promise<string> {
    await this.pool.query("INSERT INTO app_settings (id, time_zone) VALUES (1, $1) ON CONFLICT (id) DO NOTHING", [initial]);
    const found = await this.pool.query<{ time_zone: string }>("SELECT time_zone FROM app_settings WHERE id = 1");
    return found.rows[0]?.time_zone ?? initial;
  }

  async warnedMonth(): Promise<string | null> {
    const found = await this.pool.query<{ warned_month: string | null }>("SELECT warned_month FROM app_settings WHERE id = 1");
    return found.rows[0]?.warned_month ?? null;
  }

  async warnIfDue(month: string, from: Date, to: Date, warnAt: number): Promise<boolean> {
    const done = await this.pool.query(
      `UPDATE app_settings SET warned_month = $1::text
       WHERE id = 1 AND (warned_month IS NULL OR warned_month < $1::text)
         AND (SELECT COALESCE(SUM(cost_micro_usd), 0) FROM model_spend
              WHERE recorded_at >= $2 AND recorded_at < $3) >= $4::bigint`,
      [month, from, to, warnAt],
    );
    return done.rowCount === 1;
  }
}
