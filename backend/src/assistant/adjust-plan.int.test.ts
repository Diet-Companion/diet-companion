import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { runMigrations } from "../migrate.js";
import type { Meal } from "../plan-store.js";
import { PostgresPlanStore } from "../postgres-plan-store.js";
import { PostgresTargetStore } from "../postgres-target-store.js";
import { PostgresProductStore } from "../postgres-store.js";
import { PostgresConversationStore } from "./postgres-conversation-store.js";
import { PostgresMessageStore } from "./postgres-message-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let plan: PostgresPlanStore;
let products: PostgresProductStore;
let riceId = "";
const apps: Array<ReturnType<typeof buildApp>> = [];

const TODAY = "2026-12-10";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

function setup(script: readonly FakeConverseTurn[]) {
  const app = buildApp({
    store: products,
    planStore: plan,
    dayCloser: plan,
    targetStore: new PostgresTargetStore(pool),
    messageStore: new PostgresMessageStore(pool, plan, products),
    isOwner: () => true,
    clock: () => NOON,
    timeZone: "Europe/Berlin",
    conversationProvider: createFakeConversation(script),
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    assistantLog: () => undefined,
  });
  apps.push(app);
  return app;
}

async function send(app: ReturnType<typeof buildApp>) {
  const res = await app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text: "adjust the plan" },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { outcome: string; text: string; saved_entry_ids: string[] };
}

/** The grams of the plan rows of today, by meal, in a stable order. */
const planRows = async (): Promise<Array<[string, number]>> =>
  (await pool.query("SELECT meal, grams FROM day_entries WHERE kind = 'plan' ORDER BY meal, grams")).rows.map(
    (row: { meal: string; grams: number }) => [row.meal, row.grams] as [string, number],
  );

const addPlanned = (meal: Meal, grams: number) =>
  plan.mutate(
    TODAY,
    NOON,
    (tx) => tx.add({ meal, product_id: riceId, dish_id: null, grams, pieces: null, from_dish_id: null }),
    "plan",
  );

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
  plan = new PostgresPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
  riceId = (await products.add({ name: "Cooked rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" })).id;
});

beforeEach(async () => {
  await pool.query("TRUNCATE day_entries, days, conversations, messages, assistant_undo, assistant_marks CASCADE");
  await pool.query("TRUNCATE target_ranges CASCADE");
  await new PostgresTargetStore(pool).save({
    nutrient: "calories",
    minimum: 900,
    maximum: 1100,
    effective_from: "2026-01-01",
  });
  // Breakfast is logged: 400 g of rice, 520 kcal. Lunch and dinner are planned with 100 g of rice each, 130 kcal each.
  await plan.mutate(
    TODAY,
    NOON,
    (tx) => tx.add({ meal: "breakfast", product_id: riceId, dish_id: null, grams: 400, pieces: null, from_dish_id: null }),
    "log",
  );
  await addPlanned("lunch", 100);
  await addPlanned("dinner", 100);
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("adjust a planned day in a message, on PostgreSQL", () => {
  // cites: REQ-028/AC-027, R-012
  it("removes the lunch entry and adds the dinner entry in the open transaction, and reads the new totals back", async () => {
    // Logged 520 kcal, planned dinner 130 kcal kept, and 300 g of rice at dinner, 390 kcal: 1040 kcal, inside 900 to 1100.
    const app = setup([
      ask(
        use("a", "adjust_plan", {
          remove: [{ product_name: "rice", meal: "lunch" }],
          add: [{ meal: "dinner", product_id: riceId, grams: 300 }],
        }),
      ),
      say("Done."),
    ]);

    const res = await send(app);

    expect(res.outcome).toBe("adjusted");
    expect(await planRows()).toEqual([
      ["dinner", 100],
      ["dinner", 300],
    ]);
    expect(res.saved_entry_ids).toHaveLength(1);
    expect(res.text).toContain("Calories: 1040 kcal, target 900 to 1100 kcal, within the range");
  });

  // cites: REQ-028/AC-027
  it("changes nothing, not even the removal, when an added entry is refused", async () => {
    // Breakfast is logged, so nothing is added to it; the lunch entry named for removal stays.
    const app = setup([
      ask(
        use("a", "adjust_plan", {
          remove: [{ product_name: "rice", meal: "lunch" }],
          add: [{ meal: "breakfast", product_id: riceId, grams: 100 }],
        }),
      ),
      say("Could not adjust."),
    ]);

    const res = await send(app);

    expect(res.outcome).toBe("answered");
    expect(await planRows()).toEqual([
      ["dinner", 100],
      ["lunch", 100],
    ]);
  });
});
