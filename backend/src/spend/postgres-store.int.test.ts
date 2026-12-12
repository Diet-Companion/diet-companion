import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { monthWindow } from "./month.js";
import { PostgresSpendStore } from "./postgres-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let store: PostgresSpendStore;
let n = 0;

const ZONE = "Europe/Berlin";
const usage = { model: "test-model", inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 };
const row = (cost: number, at: string) => ({ id: `s-${++n}`, recordedAt: new Date(at), costMicroUsd: cost, usage });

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
  store = new PostgresSpendStore(pool);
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
  it("writes one model_spend row with its cost in micro-dollars and token counts", async () => {
    await store.add(row(1_234_567, "2026-12-05T10:00:00.000Z"));
    const found = await pool.query<{ cost_micro_usd: string; model: string; cache_creation_input_tokens: number }>(
      "SELECT cost_micro_usd::text, model, cache_creation_input_tokens FROM model_spend",
    );
    expect(found.rows).toEqual([{ cost_micro_usd: "1234567", model: "test-model", cache_creation_input_tokens: 4 }]);
  });

  // cites: ADR-035/C-023
  it("sums a month in a non-UTC zone: 2026-03-31 23:30 UTC is April in Europe/Berlin", async () => {
    await store.add(row(5, "2026-03-31T23:30:00.000Z"));
    await store.add(row(7, "2026-04-30T21:59:59.000Z"));
    await store.add(row(11, "2026-04-30T22:00:00.000Z"));
    const april = monthWindow(new Date("2026-04-15T10:00:00.000Z"), ZONE);
    expect(await store.total(april.from, april.to)).toBe(12);
  });

  // cites: ADR-035/C-026
  it("inserts the settings row with the Owner zone on the first read, and keeps it after", async () => {
    expect(await store.timeZone(ZONE)).toBe(ZONE);
    expect(await store.timeZone("UTC")).toBe(ZONE);
    const found = await pool.query<{ n: string }>("SELECT count(*) AS n FROM app_settings");
    expect(found.rows[0]?.n).toBe("1");
  });

  // cites: ADR-035/C-024
  it("sets warned_month once, only at or above the warn figure, and never moves it back", async () => {
    await store.timeZone(ZONE);
    const dec = monthWindow(new Date("2026-12-10T11:00:00.000Z"), ZONE);
    await store.add(row(79_990_000, "2026-12-05T10:00:00.000Z"));
    expect(await store.warnIfDue("2026-12", dec.from, dec.to, 80_000_000)).toBe(false);
    expect(await store.warnedMonth()).toBeNull();
    await store.add(row(10_000, "2026-12-06T10:00:00.000Z"));
    expect(await store.warnIfDue("2026-12", dec.from, dec.to, 80_000_000)).toBe(true);
    expect(await store.warnedMonth()).toBe("2026-12");
    expect(await store.warnIfDue("2026-12", dec.from, dec.to, 80_000_000)).toBe(false);
    expect(await store.warnIfDue("2026-11", dec.from, dec.to, 80_000_000)).toBe(false);
    expect(await store.warnedMonth()).toBe("2026-12");
  });
});
