import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresPlanStore } from "./postgres-plan-store.js";
import { PostgresProductStore } from "./postgres-store.js";
import { DayClosedError, type NewStoredEntry } from "./plan-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let plan: PostgresPlanStore;
let products: PostgresProductStore;
const at = new Date("2026-03-10T10:00:00Z");

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, join(import.meta.dirname, "..", "migrations"));
  } finally {
    await client.end();
  }
  pool = new pg.Pool({ connectionString: url, options, max: 6 });
  plan = new PostgresPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function newProductId(): Promise<string> {
  const added = await products.add({
    name: `Test product ${randomUUID()}`,
    shop: "Test shop",
    calories: 100,
    protein: 10,
    fat: 5,
    source: "manual",
  });
  return added.id;
}

const entryOf = (productId: string, meal: NewStoredEntry["meal"] = "lunch", grams = 100): NewStoredEntry => ({
  meal,
  product_id: productId,
  dish_id: null,
  grams,
  pieces: null,
  from_dish_id: null,
});

const trackingOf = async (day: string): Promise<{ entry_id: string; edited: boolean }[]> =>
  (
    await pool.query<{ entry_id: string; edited: boolean }>(
      "SELECT s.entry_id, s.edited FROM suggested_entries s JOIN day_entries d ON d.id = s.entry_id WHERE d.day = $1::date",
      [day],
    )
  ).rows;

describe("suggested entries in the Postgres plan store", () => {
  // cites: ADR-032/C-002
  it("writes one tracking row per suggested entry and none for an Owner entry", async () => {
    const p = await newProductId();
    const day = "2026-04-01";
    const ids = await plan.mutate(day, at, async (tx) => {
      const suggested = await tx.addSuggested(entryOf(p, "lunch"));
      const owner = await tx.add(entryOf(p, "dinner"));
      return { suggested: suggested.id, owner: owner.id };
    });
    expect(await trackingOf(day)).toEqual([{ entry_id: ids.suggested, edited: false }]);
    const read = await plan.read(day);
    expect(read.entries).toHaveLength(2);
    expect(read.suggested).toEqual({ [ids.suggested]: false });
    expect((await plan.read(day, "log")).suggested).toBeUndefined();
  });

  // cites: ADR-032/C-003, REQ-024/AC-002
  it("sets edited in the same change as the amount, also for the same amount, and never back", async () => {
    const p = await newProductId();
    const day = "2026-04-02";
    const ids = await plan.mutate(day, at, async (tx) => ({
      first: (await tx.addSuggested(entryOf(p, "lunch"))).id,
      second: (await tx.addSuggested(entryOf(p, "dinner"))).id,
      owner: (await tx.add(entryOf(p, "brunch"))).id,
    }));
    await plan.mutate(day, at, async (tx) => {
      await tx.setAmount(ids.first, { grams: 150, pieces: null });
      await tx.setAmount(ids.second, { grams: 100, pieces: null });
      await tx.setAmount(ids.owner, { grams: 90, pieces: null });
    });
    const flags = (await plan.read(day)).suggested;
    expect(flags).toEqual({ [ids.first]: true, [ids.second]: true });
    await plan.mutate(day, at, async (tx) => {
      await tx.setAmount(ids.first, { grams: 100, pieces: null });
    });
    expect((await plan.read(day)).suggested?.[ids.first]).toBe(true);
  });

  // cites: ADR-032/C-002, REQ-024/AC-019
  it("leaves no tracking row after a rollback, and removes the row with its entry", async () => {
    const p = await newProductId();
    const day = "2026-04-03";
    await expect(
      plan.mutate(day, at, async (tx) => {
        await tx.addSuggested(entryOf(p));
        throw new Error("forced failure");
      }),
    ).rejects.toThrow("forced failure");
    expect((await plan.read(day)).entries).toEqual([]);
    expect(await trackingOf(day)).toEqual([]);
    const kept = await plan.mutate(day, at, async (tx) => (await tx.addSuggested(entryOf(p))).id);
    await plan.mutate(day, at, async (tx) => {
      await tx.remove(kept);
    });
    expect(await trackingOf(day)).toEqual([]);
    const orphans = await pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM suggested_entries s LEFT JOIN day_entries d ON d.id = s.entry_id WHERE d.id IS NULL",
    );
    expect(orphans.rows[0]?.n).toBe("0");
  });

  // cites: ADR-032/C-002, ADR-019/C-004
  it("refuses a suggested log entry, and never updates a closed day's rows", async () => {
    const p = await newProductId();
    const day = "2026-04-04";
    await expect(plan.mutate(day, at, (tx) => tx.addSuggested(entryOf(p)), "log")).rejects.toThrow();
    const id = await plan.mutate(day, at, async (tx) => (await tx.addSuggested(entryOf(p))).id);
    await plan.closeDay(day, at, async () => []);
    await expect(
      plan.mutate(day, at, async (tx) => {
        await tx.setAmount(id, { grams: 150, pieces: null });
      }),
    ).rejects.toBeInstanceOf(DayClosedError);
    expect(await trackingOf(day)).toEqual([{ entry_id: id, edited: false }]);
  });
});
