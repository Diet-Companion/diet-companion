import type pg from "pg";
import type { SpendRow, SpendStore } from "./spend-store.js";

/**
 * SpendStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). Only CMP-002 reaches these tables (ADR-003/C-002).
 * app_settings holds one row at most (id 1). It is inserted on first use with the deployment Owner zone (ADR-035/C-026).
 */
export class PostgresSpendStore implements SpendStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly defaultTimeZone: string,
  ) {}

  async add(row: SpendRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO model_spend (id, recorded_at, cost_micro_usd, model, input_tokens, output_tokens,
         cache_read_input_tokens, cache_creation_input_tokens)
       VALUES ($1::text, $2::timestamptz, $3::bigint, $4::text, $5::integer, $6::integer, $7::integer, $8::integer)`,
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

  async monthTotal(from: Date, to: Date): Promise<number> {
    const found = await this.pool.query<{ total: string }>(
      `SELECT coalesce(sum(cost_micro_usd), 0)::text AS total FROM model_spend
       WHERE recorded_at >= $1::timestamptz AND recorded_at < $2::timestamptz`,
      [from, to],
    );
    return Number(found.rows[0]!.total);
  }

  private async ensureSettings(): Promise<void> {
    await this.pool.query("INSERT INTO app_settings (id, time_zone) VALUES (1, $1::text) ON CONFLICT (id) DO NOTHING", [
      this.defaultTimeZone,
    ]);
  }

  async timeZone(): Promise<string> {
    await this.ensureSettings();
    const found = await this.pool.query<{ time_zone: string }>("SELECT time_zone FROM app_settings WHERE id = 1");
    return found.rows[0]!.time_zone;
  }

  async warnedMonth(): Promise<string | null> {
    await this.ensureSettings();
    const found = await this.pool.query<{ warned_month: string | null }>(
      "SELECT warned_month FROM app_settings WHERE id = 1",
    );
    return found.rows[0]!.warned_month;
  }

  async setWarnedMonth(month: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (id, time_zone, warned_month) VALUES (1, $1::text, $2::text)
       ON CONFLICT (id) DO UPDATE SET warned_month = EXCLUDED.warned_month`,
      [this.defaultTimeZone, month],
    );
  }
}
