import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresShoppingPlanStore } from "./postgres-shopping-plan-store.js";
import { PostgresProductStore } from "./postgres-store.js";
import { DuplicateProductError } from "./products.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const WEEK = { starts_on: "2026-12-12", ends_on: "2026-12-18" };
let pool: pg.Pool;
let plans: PostgresShoppingPlanStore;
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
  plans = new PostgresShoppingPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const newProduct = (name: string) => ({ name, shop: "Shop A", calories: 100, protein: 10, fat: 5, source: "manual" as const });
const planWith = (productId: string) =>
  plans.replace(WEEK, async () => [{ product_id: productId, grams: 100, pieces: null }], new Date());

describe("product changes and plan entries in one transaction", () => {
  // cites: ADR-027/C-003, REQ-020/AC-009
  it("leaves the product and its plan entry unchanged when a versioned edit fails", async () => {
    const a = await products.add(newProduct("Catalog A"));
    await products.add(newProduct("Catalog B"));
    await planWith(a.id);
    // The new version would take B's name and shop, so its insert fails after the entry was deleted.
    await expect(products.edit(a.id, { name: "Catalog B", protein: 20 })).rejects.toBeInstanceOf(DuplicateProductError);
    expect((await products.get(a.id))?.state).toEqual({ replaced_by: null, deleted_at: null });
    expect((await plans.read())?.entries.map((entry) => entry.product_id)).toEqual([a.id]);
  });

  // cites: ADR-027/C-003, REQ-020/AC-009
  it("removes the entry of the old product when a versioned edit commits", async () => {
    const a = await products.add(newProduct("Catalog C"));
    await planWith(a.id);
    const outcome = await products.edit(a.id, { protein: 20 });
    expect(outcome?.versioned).toBe(true);
    expect((await plans.read())?.entries).toEqual([]);
    expect((await products.get(a.id))?.state.replaced_by).toBe(outcome?.product.id);
  });

  // cites: ADR-027/C-003, REQ-020/AC-009
  it("removes the entry of a soft-deleted product, and a restore does not put it back", async () => {
    const a = await products.add(newProduct("Catalog D"));
    await planWith(a.id);
    const deleted = await products.softDelete(a.id, new Date());
    expect(deleted?.state.deleted_at).not.toBeNull();
    expect((await plans.read())?.entries).toEqual([]);
    await products.restore(a.id);
    expect((await plans.read())?.entries).toEqual([]);
  });

  // cites: REQ-018/AC-006, REQ-018/AC-007, REQ-018/AC-008
  it("adds after the last position, changes an amount and removes an entry", async () => {
    const a = await products.add(newProduct("Catalog E"));
    const b = await products.add(newProduct("Catalog F"));
    await planWith(a.id);
    const added = await plans.addEntry({ product_id: b.id, grams: null, pieces: 2 });
    expect(added?.entries.map((entry) => entry.position)).toEqual([0, 1]);
    const first = added?.entries[0];
    const changed = await plans.changeEntry(first?.id ?? "", { grams: 250, pieces: null });
    expect(changed?.entries[0]).toMatchObject({ grams: 250, pieces: null, mark: null });
    const removed = await plans.removeEntry(first?.id ?? "");
    expect(removed?.entries.map((entry) => entry.product_id)).toEqual([b.id]);
    expect(await plans.removeEntry("no-such-entry")).toBeUndefined();
  });
});
