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
const TUNA = "tuna at most twice a week";
const BRUNCH = "brunch is usually skipped on Sundays";
const at = new Date(Date.UTC(2026, 11, 8, 11, 0));

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

interface Reply {
  text: string;
  memory_outcome: string | null;
  removed_memory_ids: string[];
  used_memory_ids: string[];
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

async function post(app: ReturnType<typeof buildApp>, text: string): Promise<Reply> {
  const res = await app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

async function seed(text: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO memories (id, text, origin, created_at, updated_at, source_reply_id) VALUES ($1::text, $2::text, 'stated', $3, $3, NULL)",
    [id, text, at],
  );
  return id;
}

const memoryTexts = async (): Promise<string[]> =>
  ((await pool.query("SELECT text FROM memories ORDER BY created_at, text")).rows as Array<{ text: string }>).map((row) => row.text);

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
  await pool.query("TRUNCATE memories, assistant_reply_used_memories, assistant_undo");
  await pool.query("TRUNCATE day_entries, days, conversations, messages CASCADE");
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("the memories a reply used, on PostgreSQL", () => {
  // cites: REQ-032/AC-019, IF-001@2.7.0#used_memory_ids
  it("stores the used memories with the reply and names them on forget that", async () => {
    const tuna = await seed(TUNA);
    const brunch = await seed(BRUNCH);
    const app = setup([
      ask(use("r1", "report_used_memories", { memory_ids: [tuna, brunch] })),
      say("Here is a plan."),
      ask(use("f1", "forget_memory", {})),
      say("Done."),
    ]);
    const first = await post(app, "what could I eat tomorrow");
    expect(first.used_memory_ids.sort()).toEqual([tuna, brunch].sort());
    const stored = await pool.query("SELECT memory_id FROM assistant_reply_used_memories");
    expect(stored.rows).toHaveLength(2);

    const res = await post(app, "forget that");
    expect(res.memory_outcome).toBe("only_used_memories");
    expect(res.used_memory_ids.sort()).toEqual([tuna, brunch].sort());
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.text).toContain(TUNA);
    expect(res.text).toContain(BRUNCH);
    expect(await memoryTexts()).toEqual([TUNA, BRUNCH]);
  });

  // cites: REQ-032/AC-019
  it("stores no used row when the reply is refused for an unknown memory", async () => {
    const tuna = await seed(TUNA);
    const app = setup([ask(use("r1", "report_used_memories", { memory_ids: [tuna, randomUUID()] })), say("Plan.")]);
    const first = await post(app, "plan");
    expect(first.used_memory_ids).toEqual([]);
    const stored = await pool.query("SELECT memory_id FROM assistant_reply_used_memories");
    expect(stored.rows).toHaveLength(0);
  });

  // cites: REQ-032/AC-019, decision on Diet-Companion/diet-companion#570 (TR-5)
  it("names only the used memories that still exist", async () => {
    const tuna = await seed(TUNA);
    const brunch = await seed(BRUNCH);
    const app = setup([
      ask(use("r1", "report_used_memories", { memory_ids: [tuna, brunch] })),
      say("Here is a plan."),
      ask(use("f1", "forget_memory", {})),
      say("Done."),
    ]);
    await post(app, "what could I eat tomorrow");
    await pool.query("DELETE FROM memories WHERE id = $1::text", [tuna]);
    const res = await post(app, "forget that");
    expect(res.memory_outcome).toBe("only_used_memories");
    expect(res.used_memory_ids).toEqual([brunch]);
    expect(res.text).not.toContain(TUNA);
    expect(await memoryTexts()).toEqual([BRUNCH]);
  });
});
