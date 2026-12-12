import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { PostgresSpendStore } from "./postgres-spend-store.js";
import { parsePriceTable } from "./prices.js";
import { SpendMeter } from "./spend-meter.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
const PRICES = parsePriceTable(
  JSON.stringify({ "test-model": { input: 1000000, output: 0, cache_read: 0, cache_write: 0 } }),
)!;
const USAGE = { model: "test-model", inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 };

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

const settingsCount = async (): Promise<string | undefined> =>
  (await pool.query<{ n: string }>("SELECT count(*) AS n FROM app_settings")).rows[0]?.n;

describe("PostgresSpendStore", () => {
  // cites: ADR-035/C-023
  it("writes one model_spend row with the cost and the token counts", async () => {
    const store = new PostgresSpendStore(pool, "Europe/Berlin");
    await store.add({ id: "row-1", recordedAt: new Date("2026-12-05T10:00:00Z"), costMicroUsd: 2_500_000, usage: USAGE });
    const found = await pool.query("SELECT * FROM model_spend");
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({
      id: "row-1",
      cost_micro_usd: "2500000",
      model: "test-model",
      input_tokens: 7,
      output_tokens: 3,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 1,
    });
  });

  // cites: ADR-035/C-023
  it("sums the month in a non-UTC zone, across the daylight saving change", async () => {
    const store = new PostgresSpendStore(pool, "Europe/Berlin");
    let now = new Date("2026-04-15T10:00:00Z");
    const meter = new SpendMeter({ store, prices: PRICES, clock: () => now, newId: randomUUID });
    await store.add({ id: "in-april", recordedAt: new Date("2026-03-31T23:30:00Z"), costMicroUsd: 5_000_000, usage: USAGE });
    await store.add({ id: "in-march", recordedAt: new Date("2026-03-31T21:30:00Z"), costMicroUsd: 3_000_000, usage: USAGE });
    expect(await meter.monthTotalMicroUsd()).toBe(5_000_000);
    now = new Date("2026-03-15T10:00:00Z");
    expect(await meter.monthTotalMicroUsd()).toBe(3_000_000);
  });

  // cites: ADR-035/C-026
  it("inserts the settings row with the Owner zone on the first read, and keeps it", async () => {
    expect(await settingsCount()).toBe("0");
    expect(await new PostgresSpendStore(pool, "Europe/Berlin").timeZone()).toBe("Europe/Berlin");
    expect(await settingsCount()).toBe("1");
    expect(await new PostgresSpendStore(pool, "Asia/Tokyo").timeZone()).toBe("Europe/Berlin");
    expect(await settingsCount()).toBe("1");
  });

  // cites: ADR-035/C-024
  it("sets warned_month, creating the settings row when none exists, and a later month leaves an earlier one warned", async () => {
    const store = new PostgresSpendStore(pool, "Europe/Berlin");
    const clock = (): Date => new Date("2026-12-10T11:00:00Z");
    const meter = new SpendMeter({ store, prices: PRICES, clock, newId: randomUUID });
    expect(await meter.warnedFor("2026-12")).toBe(false);
    await meter.markWarned("2026-12");
    const row = await pool.query("SELECT time_zone, warned_month FROM app_settings");
    expect(row.rows).toEqual([{ time_zone: "Europe/Berlin", warned_month: "2026-12" }]);
    await meter.markWarned("2027-01");
    expect(await meter.warnedFor("2026-12")).toBe(true);
    expect(await meter.warnedFor("2027-02")).toBe(false);
  });
});
