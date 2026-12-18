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
const rice = (meal: string, grams: number) => ({ meal, product_id: riceId, grams });
/** The four open meals with the same amount of rice each. */
const fourMeals = (grams: number) => ["brunch", "lunch", "afternoon_snack", "dinner"].map((meal) => rice(meal, grams));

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
    payload: { text: "plan today" },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { outcome: string; text: string; saved_entry_ids: string[] };
}

const planRows = async (): Promise<number> =>
  (await pool.query("SELECT count(*)::int AS n FROM day_entries WHERE kind = 'plan'")).rows[0].n as number;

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
  // The undo rows have no foreign key, so they are not cleared with the messages: clear them, or a count sees earlier tests.
  await pool.query("TRUNCATE day_entries, days, conversations, messages, assistant_undo, assistant_marks CASCADE");
  await pool.query("TRUNCATE target_ranges CASCADE");
  await new PostgresTargetStore(pool).save({
    nutrient: "calories",
    minimum: 900,
    maximum: 1100,
    effective_from: "2026-01-01",
  });
  // Breakfast is logged: 400 g of rice, 520 kcal.
  await plan.mutate(
    TODAY,
    NOON,
    (tx) => tx.add({ meal: "breakfast", product_id: riceId, dish_id: null, grams: 400, pieces: null, from_dish_id: null }),
    "log",
  );
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("plan today in a message, on PostgreSQL", () => {
  // cites: REQ-028/AC-024, R-012
  it("counts the logged breakfast in the open transaction, saves the plan and reads it back in the reply", async () => {
    // Logged 520 kcal plus 4 x 130 kcal planned is 1040 kcal, inside 900 to 1100.
    const app = setup([ask(use("p", "plan_today", { items: fourMeals(100) })), say("Done.")]);

    const res = await send(app);

    expect(res.outcome).toBe("planned");
    expect(await planRows()).toBe(4);
    expect(res.saved_entry_ids).toHaveLength(4);
    expect(res.text).toContain("Calories: 1040 kcal, target 900 to 1100 kcal, within the range");
    const logged = (await pool.query("SELECT count(*)::int AS n FROM day_entries WHERE kind = 'log'")).rows[0].n as number;
    expect(logged).toBe(1);
  });

  // cites: REQ-028/AC-024, R-012
  it("saves nothing, and rolls the day back to what it was, when the plan does not fit", async () => {
    // Logged 520 kcal plus 4 x 13 kcal is 572 kcal, under the 900 minimum.
    const app = setup([ask(use("p", "plan_today", { items: fourMeals(10) })), say("No plan fits.")]);

    const res = await send(app);

    expect(res.outcome).toBe("no_plan_fits");
    expect(await planRows()).toBe(0);
    expect(res.saved_entry_ids).toEqual([]);
  });

  // cites: ADR-034/C-014, ADR-034/C-015
  it("stores an undo row per plan entry, and undo right after planning removes the plan and keeps the logged breakfast", async () => {
    const app = setup([
      ask(use("p", "plan_today", { items: fourMeals(100) })),
      say("Done."),
      ask(use("u", "undo_last", {})),
      say("Undone."),
    ]);

    const planned = await send(app);
    expect(planned.outcome).toBe("planned");
    const undoRows = (await pool.query("SELECT count(*)::int AS n FROM assistant_undo WHERE kind = 'entry_created'")).rows[0]
      .n as number;
    expect(undoRows).toBe(4);

    const undone = await send(app);

    expect(undone.outcome).toBe("removed");
    expect(await planRows()).toBe(0);
    const logged = (await pool.query("SELECT count(*)::int AS n FROM day_entries WHERE kind = 'log'")).rows[0].n as number;
    expect(logged).toBe(1);
  });
});
