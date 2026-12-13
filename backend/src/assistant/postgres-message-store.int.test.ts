import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { PostgresPlanStore } from "../postgres-plan-store.js";
import { PostgresProductStore } from "../postgres-store.js";
import {
  AT,
  CONTRACT_PRODUCT,
  DAY,
  messageStoreContract,
  type ContractFixture,
} from "./message-store-contract.test.js";
import { PostgresMessageStore } from "./postgres-message-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let plans: PostgresPlanStore;
let products: PostgresProductStore;
let messages: PostgresMessageStore;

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
  plans = new PostgresPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
  messages = new PostgresMessageStore(pool, plans, products);
});

beforeEach(async () => {
  await pool.query("TRUNCATE products, shop_order, assistant_marks, day_entries, days, day_ranges CASCADE");
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const names = async (sql: string): Promise<string[]> => (await pool.query<{ v: string }>(sql)).rows.map((row) => row.v);

async function postgres(): Promise<ContractFixture> {
  return {
    store: messages,
    closeDay: (day) => plans.closeDay(day, AT, async () => []),
    snapshot: async () => ({
      products: await names("SELECT name AS v FROM products ORDER BY name"),
      marked: await names(
        "SELECT p.name AS v FROM products p JOIN assistant_marks m ON m.target_type = 'product' AND m.target_id = p.id ORDER BY p.name",
      ),
      shops: await names("SELECT shop_key AS v FROM shop_order ORDER BY shop_key"),
      entries: (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM day_entries")).rows[0]!.n,
    }),
  };
}

messageStoreContract("PostgreSQL", postgres);

describe("the by_assistant read on PostgreSQL", () => {
  // cites: REQ-031/AC-017
  it("reads by_assistant true from get and listByState only for a product the handle added", async () => {
    const marked = await messages.run(DAY, AT, (handle) => handle.addProduct(CONTRACT_PRODUCT));
    const plain = await products.add({ ...CONTRACT_PRODUCT, name: "Product A", source: "manual" });
    expect((await products.get(marked.id))?.by_assistant).toBe(true);
    expect((await products.get(plain.id))?.by_assistant).toBeUndefined();
    const listed = await products.listByState("selectable");
    expect(listed.filter((r) => r.by_assistant === true).map((r) => r.product.id)).toEqual([marked.id]);
  });
});
