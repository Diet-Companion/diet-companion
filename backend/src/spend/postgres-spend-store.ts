import type pg from "pg";
import type { SpendRow, SpendStore } from "./spend-store.js";

/** SpendStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). Only CMP-002 reaches these tables (ADR-003/C-002). */
export class PostgresSpendStore implements SpendStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly defaultZone: string,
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
        row.model,
        row.inputTokens,
        row.outputTokens,
        row.cacheReadInputTokens,
        row.cacheCreationInputTokens,
      ],
    );
  }

  async totalBetween(from: Date, to: Date): Promise<number> {
    const found = await this.pool.query<{ total: string }>(
      `SELECT coalesce(sum(cost_micro_usd), 0)::text AS total FROM model_spend
       WHERE recorded_at >= $1::timestamptz AND recorded_at < $2::timestamptz`,
      [from, to],
    );
    return Number(found.rows[0]?.total ?? "0");
  }

  async timeZone(): Promise<string> {
    const read = "SELECT time_zone FROM app_settings WHERE id = 1";
    const found = await this.pool.query<{ time_zone: string }>(read);
    if (found.rows[0]) return found.rows[0].time_zone;
    await this.pool.query("INSERT INTO app_settings (id, time_zone) VALUES (1, $1::text) ON CONFLICT (id) DO NOTHING", [
      this.defaultZone,
    ]);
    const again = await this.pool.query<{ time_zone: string }>(read);
    return again.rows[0]?.time_zone ?? this.defaultZone;
  }

  async warnedMonth(): Promise<string | null> {
    const found = await this.pool.query<{ warned_month: string | null }>(
      "SELECT warned_month FROM app_settings WHERE id = 1",
    );
    return found.rows[0]?.warned_month ?? null;
  }

  async setWarnedMonth(month: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (id, time_zone, warned_month) VALUES (1, $1::text, $2::text)
       ON CONFLICT (id) DO UPDATE SET warned_month = EXCLUDED.warned_month`,
      [this.defaultZone, month],
    );
  }
}
