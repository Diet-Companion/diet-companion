import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { readShopOrder } from "./postgres-shop-order.js";
import { PostgresShoppingPlanStore } from "./postgres-shopping-plan-store.js";
import { PostgresProductStore } from "./postgres-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const before009 = mkdtempSync(join(tmpdir(), "migrations-before-009-marks-"));
const WEEK = { starts_on: "2026-12-12", ends_on: "2026-12-18" };
let pool: pg.Pool;
let store: PostgresShoppingPlanStore;
let products: PostgresProductStore;

async function migrate(dir: string): Promise<void> {
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, dir);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of readdirSync(migrations).filter((f) => f < "009")) {
    copyFileSync(join(migrations, file), join(before009, file));
  }
  await migrate(before009);
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
  // Shops that exist before migration 009: they are the seeded shops, ordered by normalised name.
  await pool.query(
    "INSERT INTO products (id, name, shop, calories, protein, fat, source) VALUES ('old-1', 'Old 1', 'Zeta', 100, 1, 1, 'manual'), ('old-2', 'Old 2', 'Alpha', 100, 1, 1, 'manual')",
  );
  await migrate(migrations);
  store = new PostgresShoppingPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  rmSync(before009, { recursive: true, force: true });
});

const newProduct = (name: string, shop = "Shop A") => ({ name, shop, calories: 100, protein: 10, fat: 5, source: "manual" as const });

/** A plan of two entries, the first for the product `A`, the second for `B`. */
async function twoEntryPlan() {
  const a = await products.add(newProduct(`Mark A ${randomUUID()}`));
  const b = await products.add(newProduct(`Mark B ${randomUUID()}`));
  const saved = await store.replace(
    WEEK,
    async () => [
      { product_id: a.id, grams: 600, pieces: null },
      { product_id: b.id, grams: 100, pieces: null },
    ],
    new Date(),
  );
  const [first, second] = saved.entries;
  if (!first || !second) throw new Error("entries missing");
  return { first, second };
}

const storedMarks = async (): Promise<(string | null)[]> =>
  (await pool.query<{ mark: string | null }>("SELECT mark FROM plan_entries ORDER BY position")).rows.map((row) => row.mark);

describe("PostgresShoppingPlanStore.setMark", () => {
  // cites: REQ-020/AC-003, REQ-020/AC-004, REQ-020/AC-006
  it("stores bought, then cancelled, then null on undo, read back from plan_entries.mark", async () => {
    const { first } = await twoEntryPlan();
    expect(await storedMarks()).toEqual([null, null]);
    const bought = await store.setMark(first.id, "bought");
    expect(bought?.entries[0]?.mark).toBe("bought");
    expect(await storedMarks()).toEqual(["bought", null]);
    const cancelled = await store.setMark(first.id, "cancelled");
    expect(cancelled?.entries[0]?.mark).toBe("cancelled");
    expect(await storedMarks()).toEqual(["cancelled", null]);
    const undone = await store.setMark(first.id, null);
    expect(undone?.entries[0]?.mark).toBeNull();
    expect(await storedMarks()).toEqual([null, null]);
  });

  // cites: REQ-020/AC-005, REQ-020/AC-003
  it("leaves the mark of the partner as it was when one entry of a pair is marked", async () => {
    const { first, second } = await twoEntryPlan();
    await store.pairEntries(first.id, second.id, { grams: 800, pieces: null });
    await store.setMark(first.id, "bought");
    expect(await storedMarks()).toEqual(["bought", null]);
    await store.setMark(second.id, "cancelled");
    await store.setMark(first.id, null);
    expect(await storedMarks()).toEqual([null, "cancelled"]);
    const after = await store.read();
    expect(after?.entries.map((entry) => entry.alternative_entry_id)).toEqual([second.id, first.id]);
  });

  // cites: REQ-020/AC-003
  it("changes nothing and answers undefined for an unknown entry id", async () => {
    const { first } = await twoEntryPlan();
    await store.setMark(first.id, "bought");
    const before = await store.read();
    expect(await store.setMark("no-such-entry", "cancelled")).toBeUndefined();
    expect(await store.setMark("no-such-entry", null)).toBeUndefined();
    expect(await store.read()).toEqual(before);
    expect(await storedMarks()).toEqual(["bought", null]);
  });
});

describe("readShopOrder", () => {
  // cites: REQ-019/AC-009, ADR-027/C-006
  it("returns the shops seeded by migration 009 first, then two new shops in the order they were added", async () => {
    // Other tests of this file may already have added shops; only what this test adds is asserted as new.
    const existing = (await readShopOrder(pool)).map((row) => row.shop_key);
    expect(existing.slice(0, 2)).toEqual(["alpha", "zeta"]);
    await products.add(newProduct("Order 1", "Omega Shop"));
    await products.add(newProduct("Order 2", "Delta Shop"));
    // Same shop as Order 1 once normalised: it adds no row.
    await products.add(newProduct("Order 3", "OMEGA  shop"));
    const rows = await readShopOrder(pool);
    expect(rows.map((row) => row.shop_key)).toEqual([...existing, "omega shop", "delta shop"]);
    expect(rows.slice(-2).map((row) => row.shop)).toEqual(["Omega Shop", "Delta Shop"]);
  });
});
