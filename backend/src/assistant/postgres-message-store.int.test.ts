import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createFakeConversation, createFakeLookupProvider, type FakeConverseReply } from "@diet-companion/label-reader/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { runMigrations } from "../migrate.js";
import { PostgresPlanStore } from "../postgres-plan-store.js";
import { PostgresProductStore } from "../postgres-store.js";
import {
  AT,
  CONTRACT_PRODUCT,
  DAY,
  messageStoreContract,
  type ContractFixture,
  type UndoSummary,
} from "./message-store-contract.test.js";
import { MessageTransaction } from "./message-transaction.js";
import { PostgresConversationStore } from "./postgres-conversation-store.js";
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
  await pool.query(
    "TRUNCATE products, shop_order, assistant_marks, assistant_undo, day_entries, days, day_ranges, weekly_plan, conversations, messages CASCADE",
  );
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
    undoRows: async () =>
      (await pool.query<UndoSummary>("SELECT reply_id, seq, kind FROM assistant_undo ORDER BY reply_id, seq")).rows,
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

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

describe("the undo of a reply on PostgreSQL", () => {
  // cites: REQ-027/AC-030
  it("stores the undo rows under the stored reply's id and takes an undone product out of the shopping plan", async () => {
    const rice = await products.add({ ...CONTRACT_PRODUCT, name: "Cooked rice", source: "manual" });
    const script = [
      ask(use("l1", "log_entries", { entries: [{ meal: "lunch", product_id: rice.id, grams: 150 }] })),
      ask(use("a1", "add_product_from_lookup", { name: "Corn flakes", shop: "Shop Alpha" })),
      say("Saved."),
    ];
    const app = buildApp({
      store: products,
      planStore: plans,
      isOwner: () => true,
      clock: () => AT,
      timeZone: "Europe/Berlin",
      conversationProvider: createFakeConversation(script),
      conversationStore: new PostgresConversationStore(pool, randomUUID),
      lookupProvider: createFakeLookupProvider({ "Corn flakes": { calories: 370, protein: 7, fat: 1 } }),
      messageStore: messages,
      assistantLog: () => undefined,
    });
    try {
      await app.ready();
      const res = await app.inject({
        method: "POST",
        url: "/assistant/messages",
        headers: { "x-run-id": "run-1" },
        payload: { text: "Lunch: 150 g cooked rice, and add corn flakes from Shop Alpha" },
      });
      expect(res.statusCode).toBe(200);
      const replyId = (await pool.query<{ id: string }>("SELECT id FROM messages WHERE role = 'assistant'")).rows[0]!.id;
      const flakesId = (await pool.query<{ id: string }>("SELECT id FROM products WHERE name = 'Corn flakes'")).rows[0]!.id;
      const rows = await pool.query<UndoSummary>("SELECT reply_id, seq, kind FROM assistant_undo ORDER BY seq");
      expect(rows.rows).toEqual([
        { reply_id: replyId, seq: 1, kind: "entry_created" },
        { reply_id: replyId, seq: 2, kind: "product_created" },
      ]);
      await pool.query("INSERT INTO weekly_plan (id, starts_on, ends_on) VALUES ('w-1', '2026-12-07', '2026-12-13')");
      await pool.query(
        "INSERT INTO plan_entries (id, plan_id, position, product_id, grams) VALUES ('pe-1', 'w-1', 0, $1::text, 200)",
        [flakesId],
      );

      const tx = new MessageTransaction(messages, DAY, AT);
      tx.undoReplyIds = [replyId];
      const answer = await tx.undoLast();
      await tx.flushUndo(randomUUID());
      await tx.commit();

      expect(answer).toMatchObject({ done: { outcome: "removed", productIds: [flakesId] } });
      const count = async (table: string): Promise<number> =>
        (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
      expect(await count("plan_entries")).toBe(0);
      expect(await count("day_entries")).toBe(0);
      const gone = await pool.query<{ gone: boolean }>(
        "SELECT deleted_at IS NOT NULL AS gone FROM products WHERE id = $1::text",
        [flakesId],
      );
      expect(gone.rows[0]!.gone).toBe(true);
    } finally {
      await app.close();
    }
  });
});
