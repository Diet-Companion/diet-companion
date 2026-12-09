import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresShoppingPlanStore } from "./postgres-shopping-plan-store.js";
import { PostgresProductStore } from "./postgres-store.js";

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

async function twoEntryPlan() {
  const a = await products.add(newProduct(`Pair A ${randomUUID()}`));
  const b = await products.add(newProduct(`Pair B ${randomUUID()}`));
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
  return { saved, first, second };
}

describe("PostgresShoppingPlanStore pairs", () => {
  // cites: ADR-027/C-005, REQ-018/AC-013
  it("sets both pointers and the partner amount, and unpair clears both", async () => {
    const { first, second } = await twoEntryPlan();
    const paired = await store.pairEntries(first.id, second.id, { grams: 800, pieces: null });
    expect(paired?.entries.map((entry) => [entry.alternative_entry_id, entry.grams])).toEqual([
      [second.id, 600],
      [first.id, 800],
    ]);
    const unpaired = await store.unpairEntries(second.id);
    expect(unpaired?.entries.map((entry) => [entry.alternative_entry_id, entry.grams])).toEqual([
      [null, 600],
      [null, 800],
    ]);
  });

  // cites: ADR-027/C-005, REQ-018/AC-035
  it("clears the partner pointer when an entry is removed", async () => {
    const { first, second } = await twoEntryPlan();
    await store.pairEntries(first.id, second.id, { grams: 800, pieces: null });
    const removed = await store.removeEntry(second.id);
    expect(removed?.entries.map((entry) => [entry.id, entry.alternative_entry_id, entry.grams])).toEqual([[first.id, null, 600]]);
  });

  // cites: ADR-027/C-005
  it("leaves neither pointer set when the second pointer write fails", async () => {
    const { saved, first, second } = await twoEntryPlan();
    await pool.query(
      `CREATE FUNCTION fail_second_pointer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'second pointer write failed'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER fail_second_pointer BEFORE UPDATE ON plan_entries FOR EACH ROW
       WHEN (NEW.id = '${second.id}' AND NEW.alternative_entry_id IS NOT NULL) EXECUTE FUNCTION fail_second_pointer()`,
    );
    try {
      await expect(store.pairEntries(first.id, second.id, { grams: 800, pieces: null })).rejects.toThrow(
        "second pointer write failed",
      );
    } finally {
      await pool.query("DROP TRIGGER fail_second_pointer ON plan_entries");
      await pool.query("DROP FUNCTION fail_second_pointer()");
    }
    const after = await store.read();
    expect(after).toEqual(saved);
    expect(after?.entries.every((entry) => entry.alternative_entry_id === null)).toBe(true);
  });
});
