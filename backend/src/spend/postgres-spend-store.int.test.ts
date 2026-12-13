import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { BackendSpendMeter } from "./meter.js";
import { PostgresSpendStore } from "./postgres-spend-store.js";
import type { SpendRow } from "./spend-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let n = 0;

const PRICES = { "test-model": { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };

function row(costMicroUsd: number, at: string): SpendRow {
  return {
    id: `row-${++n}`,
    recordedAt: new Date(at),
    costMicroUsd,
    model: "test-model",
    inputTokens: 3,
    outputTokens: 2,
    cacheReadInputTokens: 1,
    cacheCreationInputTokens: 0,
  };
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, join(import.meta.dirname, "..", "..", "migrations"));
  } finally {
    await client.end();
  }
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
});

beforeEach(async () => {
  await pool.query("DELETE FROM model_spend");
  await pool.query("DELETE FROM app_settings");
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("PostgresSpendStore", () => {
  // cites: ADR-035/C-023
  it("writes a model_spend row with its token counts and cost", async () => {
    const store = new PostgresSpendStore(pool, "UTC");
    await store.add(row(1234, "2026-12-05T10:00:00Z"));
    const found = await pool.query<{ cost_micro_usd: string; model: string; input_tokens: number; cache_read_input_tokens: number }>(
      "SELECT cost_micro_usd::text, model, input_tokens, cache_read_input_tokens FROM model_spend",
    );
    expect(found.rows).toEqual([{ cost_micro_usd: "1234", model: "test-model", input_tokens: 3, cache_read_input_tokens: 1 }]);
  });

  // cites: ADR-035/C-023
  it("gives the month total in a non-UTC zone", async () => {
    const store = new PostgresSpendStore(pool, "Pacific/Auckland");
    const meter = new BackendSpendMeter({
      store,
      prices: PRICES,
      model: "test-model",
      clock: () => new Date("2026-06-15T00:00:00Z"),
      newId: () => `id-${++n}`,
    });
    // 2026-05-31 12:30 UTC is 2026-06-01 00:30 in Auckland (+12:00): June there, May in UTC.
    await store.add(row(5000, "2026-05-31T12:30:00Z"));
    await store.add(row(700, "2026-06-20T01:00:00Z"));
    await store.add(row(900, "2026-05-31T11:30:00Z"));
    expect(await meter.monthTotalMicroUsd()).toBe(5700);
    expect(await store.totalBetween(new Date("2026-01-01T00:00:00Z"), new Date("2026-01-02T00:00:00Z"))).toBe(0);
  });

  // cites: ADR-035/C-026
  it("inserts the settings row with the default zone on the first read, and keeps it", async () => {
    const count = async (): Promise<string | undefined> =>
      (await pool.query<{ n: string }>("SELECT count(*) AS n FROM app_settings")).rows[0]?.n;
    expect(await count()).toBe("0");
    expect(await new PostgresSpendStore(pool, "Europe/Berlin").timeZone()).toBe("Europe/Berlin");
    expect(await count()).toBe("1");
    expect(await new PostgresSpendStore(pool, "UTC").timeZone()).toBe("Europe/Berlin");
    expect(await count()).toBe("1");
  });

  // cites: ADR-035/C-024
  it("sets warned_month, with or without an existing settings row", async () => {
    const store = new PostgresSpendStore(pool, "Europe/Berlin");
    expect(await store.warnedMonth()).toBeNull();
    await store.setWarnedMonth("2026-12");
    expect(await store.warnedMonth()).toBe("2026-12");
    expect(await store.timeZone()).toBe("Europe/Berlin");
    await store.setWarnedMonth("2027-01");
    expect(await store.warnedMonth()).toBe("2027-01");
  });
});
