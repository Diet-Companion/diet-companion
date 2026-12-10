import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import type { ShareSet } from "./balance-store.js";
import { runMigrations } from "./migrate.js";
import { PostgresBalanceStore } from "./postgres-balance-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const before010 = mkdtempSync(join(tmpdir(), "migrations-before-010-"));
let pool: pg.Pool;
let store: PostgresBalanceStore;
let appliedOn009: string[] = [];

const EVEN: ShareSet = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };

async function migrate(dir: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    return await runMigrations(client, dir);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of readdirSync(migrations).filter((f) => f < "010")) {
    copyFileSync(join(migrations, file), join(before010, file));
  }
  appliedOn009 = await migrate(before010);
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
  store = new PostgresBalanceStore(pool);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  rmSync(before010, { recursive: true, force: true });
});

describe("migration 010: daily balance", () => {
  // cites: ADR-027/C-001
  it("applies on top of 009 and creates the balance and plan tables empty", async () => {
    expect(appliedOn009[appliedOn009.length - 1]).toMatch(/^009_/);
    // Apply 010 alone on top of 009: later migrations (011 on) are not part of this check.
    for (const file of readdirSync(migrations).filter((f) => f.startsWith("010_"))) {
      copyFileSync(join(migrations, file), join(before010, file));
    }
    expect(await migrate(before010)).toEqual([expect.stringMatching(/^010_/)]);
    for (const table of ["daily_balance", "weekly_plan", "plan_entries"]) {
      const count = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
      expect(count.rows[0]?.n).toBe("0");
    }
  });

  // cites: REQ-018/AC-011
  it("saves and reads back protein 20% for each of the 5 meals", async () => {
    await store.save("protein", EVEN);
    expect(await store.read()).toEqual({ calories: null, protein: EVEN, fat: null });
  });

  // cites: REQ-018/AC-011, ADR-027/C-007
  it("leaves the earlier balance when a store save fails on its last meal", async () => {
    await expect(store.save("protein", { ...EVEN, breakfast: 30, brunch: 30, lunch: 30, afternoon_snack: 30, dinner: 101 })).rejects.toThrow();
    expect((await store.read()).protein).toEqual(EVEN);
  });

  // cites: REQ-018/AC-011, ADR-027/C-007
  it("leaves the earlier balance when the route refuses a save", async () => {
    const app = buildApp({ balanceStore: store, isOwner: () => true });
    const res = await app.inject({
      method: "PUT",
      url: "/shopping/balance/protein",
      payload: { shares: { ...EVEN, dinner: 10 } },
    });
    expect(res.statusCode).toBe(400);
    const read = await app.inject({ method: "GET", url: "/shopping/balance" });
    expect(read.json().protein).toEqual(EVEN);
  });

  // cites: REQ-018/AC-011
  it("replaces a nutrient's shares and keeps the other nutrients", async () => {
    const fat: ShareSet = { breakfast: 10, brunch: 10, lunch: 40, afternoon_snack: 0, dinner: 40 };
    const second: ShareSet = { breakfast: 30, brunch: 10, lunch: 30, afternoon_snack: 0, dinner: 30 };
    await store.save("fat", fat);
    await store.save("protein", second);
    expect(await store.read()).toEqual({ calories: null, protein: second, fat });
  });
});
