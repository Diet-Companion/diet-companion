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
    clock: () => new Date(Date.UTC(2026, 11, 10, 11, 0)),
    timeZone: "Europe/Berlin",
    conversationProvider: createFakeConversation(script),
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    assistantLog: () => undefined,
  });
  apps.push(app);
  return app;
}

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
  await pool.query("TRUNCATE day_entries, days, conversations, messages CASCADE");
  await pool.query("TRUNCATE target_ranges CASCADE");
  await new PostgresTargetStore(pool).save({
    nutrient: "calories",
    minimum: 900,
    maximum: 1100,
    effective_from: "2026-01-01",
  });
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("suggest a dinner in a message that also logs, on PostgreSQL", () => {
  // cites: REQ-030/AC-008, REQ-030/AC-007
  it("counts the lunch the same message just logged when it checks the dinners", async () => {
    const dinner = (grams: number) => ask(use("d", "suggest_dinner", { items: [{ product_id: riceId, grams }] }));
    const app = setup([
      ask(use("l", "log_entries", { entries: [{ meal: "lunch", product_id: riceId, grams: 600 }] })),
      ask(use("o", "dinner_options", {})),
      dinner(750),
      dinner(200),
      say("Done."),
    ]);
    const res = await app.inject({
      method: "POST",
      url: "/assistant/messages",
      headers: { "x-run-id": "run-1" },
      payload: { text: "log my lunch and suggest a dinner" },
    });
    expect(res.statusCode).toBe(200);
    const text = (res.json() as { text: string }).text;
    // Lunch 780 kcal plus 200 g of rice (260 kcal) is inside 900 to 1100; 750 g would be 655 over the maximum.
    expect(text).toContain("Calories: 1040 kcal, target 900 to 1100 kcal, within the range");
    expect(text).toContain("Dinner: Cooked rice, 200 g");
    expect(text).not.toContain("750 g");
    expect(text).not.toContain("does not fit");
  });

  // cites: REQ-030/AC-008
  it("still suggests when a refused log on a closed today comes first in the same message", async () => {
    await plan.closeDay(TODAY, new Date(Date.UTC(2026, 11, 10, 10, 0)), async () => [
      { nutrient: "calories", minimum: 900, maximum: 1100 },
    ]);
    const countBefore = (await pool.query("SELECT count(*)::int AS n FROM day_entries")).rows[0].n as number;
    const app = setup([
      ask(use("l", "log_entries", { entries: [{ meal: "lunch", product_id: riceId, grams: 600 }] })),
      ask(use("o", "dinner_options", {})),
      ask(use("d", "suggest_dinner", { items: [{ product_id: riceId, grams: 750 }] })),
      say("Done."),
    ]);
    const res = await app.inject({
      method: "POST",
      url: "/assistant/messages",
      headers: { "x-run-id": "run-2" },
      payload: { text: "log my lunch and suggest a dinner" },
    });
    expect(res.statusCode).toBe(200);
    const text = (res.json() as { text: string }).text;
    expect(text).toContain("Dinner: Cooked rice, 750 g");
    expect(text.toLowerCase()).toContain("closed");
    const countAfter = (await pool.query("SELECT count(*)::int AS n FROM day_entries")).rows[0].n as number;
    expect(countAfter).toBe(countBefore);
  });
});
