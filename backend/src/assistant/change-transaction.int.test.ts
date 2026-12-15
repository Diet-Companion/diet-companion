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

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
/** A time on 2026-12-10 in Berlin (UTC+1). */
const berlin = (hour: number, minute: number): Date => new Date(Date.UTC(2026, 11, 10, hour - 1, minute));
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const changeCall = (name: string, grams: number): FakeConverseReply => ask(use("c1", "change_entry", { product_name: name, grams }));

function setup(script: readonly FakeConverseTurn[]) {
  const state = { now: berlin(12, 0) };
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plan,
    dayCloser: plan,
    messageStore: new PostgresMessageStore(pool, plan, products),
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    assistantLog: () => undefined,
  });
  apps.push(app);
  return { app, state };
}

type Ctx = ReturnType<typeof setup>;

const send = (c: Ctx, text: string) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const amounts = async () =>
  Object.fromEntries((await plan.read(TODAY, "log")).entries.map((entry) => [entry.id, entry.grams]));

/** Saves an entry on the log screen with the clock at `when`, and returns its id. */
async function saveAt(c: Ctx, when: Date, meal: string, grams: number): Promise<string> {
  c.state.now = when;
  const res = await c.app.inject({
    method: "POST",
    url: `/days/${TODAY}/log/entries`,
    payload: { meal, product_id: riceId, grams },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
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
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("change an amount by talking on PostgreSQL", () => {
  // cites: REQ-027/AC-029
  it("changes the lunch entry saved at 19:10, not the dinner entry saved at 13:05", async () => {
    const c = setup([changeCall("rice", 120), say("Changed.")]);
    const dinner = await saveAt(c, berlin(13, 5), "dinner", 150);
    const lunch = await saveAt(c, berlin(19, 10), "lunch", 150);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: lunch });
    expect(await amounts()).toEqual({ [dinner]: 150, [lunch]: 120 });
    expect(JSON.stringify(res.json())).not.toContain("created_at");
  });

  // cites: REQ-029/AC-016
  it("leaves the old amount when the answer after the change is unusable", async () => {
    const c = setup([changeCall("rice", 120), { code: "provider.malformed" }]);
    const rice = await saveAt(c, berlin(11, 0), "lunch", 150);
    c.state.now = berlin(12, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.statusCode).toBe(502);
    expect(await amounts()).toEqual({ [rice]: 150 });
  });
});
