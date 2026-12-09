import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresShoppingPlanStore } from "./postgres-shopping-plan-store.js";
import { PostgresProductStore } from "./postgres-store.js";
import type { NewShoppingEntry, StoredShoppingPlan } from "./shopping-plan-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const WEEK = { starts_on: "2026-12-12", ends_on: "2026-12-18" };
let pool: pg.Pool;
let store: PostgresShoppingPlanStore;
let products: PostgresProductStore;

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, migrations);
  } finally {
    await client.end();
  }
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
  store = new PostgresShoppingPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const newProduct = (name: string) => ({ name, shop: "Shop A", calories: 100, protein: 10, fat: 5, source: "manual" as const });
const count = async (table: string): Promise<string | undefined> =>
  (await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n;

describe("PostgresShoppingPlanStore", () => {
  // cites: ADR-027/C-002, REQ-020/AC-002
  it("stores the first plan with its entries in order and reads it back", async () => {
    const a = await products.add(newProduct("Plan A"));
    const b = await products.add(newProduct("Plan B"));
    const entries: NewShoppingEntry[] = [
      { product_id: a.id, grams: 500, pieces: null },
      { product_id: b.id, grams: null, pieces: 3 },
    ];
    const saved = await store.replace(WEEK, async () => entries, new Date());
    expect(saved.entries.map((entry) => entry.position)).toEqual([0, 1]);
    expect(await store.read()).toEqual(saved);
  });

  // cites: ADR-027/C-002, ADR-028/C-001
  it("keeps the earlier plan and its entries when the suggestion throws", async () => {
    const earlier = await store.read();
    await expect(
      store.replace(
        { starts_on: "2026-12-19", ends_on: "2026-12-25" },
        async () => {
          throw new Error("suggestion failed");
        },
        new Date(),
      ),
    ).rejects.toThrow("suggestion failed");
    expect(await store.read()).toEqual(earlier);
  });

  // cites: ADR-027/C-002, ADR-028/C-001
  it("keeps the earlier plan and its entries when an insert fails after the old plan was deleted", async () => {
    const earlier = await store.read();
    const product = await products.add(newProduct("Plan C"));
    await expect(
      store.replace(
        { starts_on: "2026-12-19", ends_on: "2026-12-25" },
        async () => [
          { product_id: product.id, grams: 100, pieces: null },
          { product_id: "no-such-product", grams: 100, pieces: null },
        ],
        new Date(),
      ),
    ).rejects.toThrow();
    expect(await store.read()).toEqual(earlier);
    expect(await count("weekly_plan")).toBe("1");
    expect(await count("plan_entries")).toBe("2");
  });

  // cites: REQ-020/AC-002, ADR-027/C-002
  it("replaces the plan and its entries when a start succeeds", async () => {
    const earlier = (await store.read()) as StoredShoppingPlan;
    const product = await products.add(newProduct("Plan D"));
    const saved = await store.replace(
      { starts_on: "2026-12-19", ends_on: "2026-12-25" },
      async () => [{ product_id: product.id, grams: 250, pieces: null }],
      new Date(),
    );
    expect(saved.id).not.toBe(earlier.id);
    expect(await store.read()).toEqual(saved);
    expect(saved.starts_on).toBe("2026-12-19");
    expect(await count("weekly_plan")).toBe("1");
    expect(await count("plan_entries")).toBe("1");
  });
});
