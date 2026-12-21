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
const apps: Array<ReturnType<typeof buildApp>> = [];

// Made up.
const TUNA = "Tuna at most twice a week";
const SKIP_BRUNCH = "I skip brunch on Sundays";
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

interface Reply {
  memory_outcome: string | null;
  memory_refusal: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
}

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

const post = (app: ReturnType<typeof buildApp>, text: string, runId: string) =>
  app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": runId }, payload: { text } });

const texts = async (): Promise<string[]> =>
  ((await pool.query("SELECT text FROM memories ORDER BY created_at, id")).rows as Array<{ text: string }>).map((row) => row.text);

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
});

beforeEach(async () => {
  await pool.query("TRUNCATE memories");
  await pool.query("TRUNCATE day_entries, days, conversations, messages CASCADE");
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("one memory change per message on PostgreSQL", () => {
  // cites: REQ-032/AC-031, ADR-058/C-003
  it("commits the kept save, stores no second memory and stores memory_refusal with the reply", async () => {
    const app = setup([ask(use("s1", "save_memory", { text: TUNA }), use("s2", "save_memory", { text: SKIP_BRUNCH })), say("Only one change.")]);
    const res = await post(app, "tuna twice a week, and I skip brunch on Sundays", "run-1");
    expect(res.statusCode).toBe(200);
    const body = res.json() as Reply;
    expect(await texts()).toEqual([TUNA]);
    expect(body.memory_outcome).toBe("stated_saved");
    expect(body.memory_refusal).toBe("one_change_per_message");
    const stored = await pool.query("SELECT role, memory_refusal FROM messages ORDER BY sequence");
    expect(stored.rows).toEqual([
      { role: "owner", memory_refusal: null },
      { role: "assistant", memory_refusal: "one_change_per_message" },
    ]);
    const day = await app.inject({ method: "GET", url: "/assistant/conversations/2026-12-10" });
    const messages = (day.json() as { messages: Array<{ role: string; memory_refusal?: string }> }).messages;
    expect(messages.map((message) => message.memory_refusal)).toEqual([undefined, "one_change_per_message"]);
  });

  // cites: REQ-032/AC-033, ADR-058/C-003
  it("deletes the saved memory on forget that and saves no fact stated in the same message", async () => {
    const app = setup([
      ask(use("s1", "save_memory", { text: TUNA })),
      say("Noted."),
      ask(use("f1", "forget_memory", {}), use("s2", "save_memory", { text: SKIP_BRUNCH })),
      say("Only one change."),
    ]);
    await post(app, "I eat tuna at most twice a week", "run-2");
    const res = await post(app, "forget that, and I skip brunch on Sundays", "run-3");
    expect(res.statusCode).toBe(200);
    const body = res.json() as Reply;
    expect(await texts()).toEqual([]);
    expect(body.memory_outcome).toBe("forgotten");
    expect(body.memory_refusal).toBe("one_change_per_message");
    const stored = await pool.query("SELECT memory_refusal FROM messages WHERE role = 'assistant' ORDER BY sequence");
    expect(stored.rows).toEqual([{ memory_refusal: null }, { memory_refusal: "one_change_per_message" }]);
  });
});
