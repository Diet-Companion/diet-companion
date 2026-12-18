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
const FACT = "No dairy after 6 pm";
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

interface Reply {
  memory_outcome: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
  asked_memory_ids: string[];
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

const rows = async () =>
  (await pool.query("SELECT id, text FROM memories ORDER BY created_at, id")).rows as Array<{ id: string; text: string }>;

/** Puts `count` memories in the table, as earlier conversations would have left them. */
async function seed(count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    await pool.query(
      "INSERT INTO memories (id, text, origin, created_at, updated_at, source_reply_id) VALUES ($1::text, $2::text, 'stated', $3::timestamptz, $3::timestamptz, NULL)",
      [`seed-${i}`, `Made-up fact ${i}`, new Date(Date.UTC(2026, 11, 8, 11, 0, i))],
    );
  }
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

describe("the limit of 100 memories on PostgreSQL", () => {
  // cites: REQ-032/AC-009
  it("counts a memory the same message just saved: the second save of a message at 99 is refused", async () => {
    await seed(99);
    const app = setup([
      ask(use("m1", "save_memory", { text: FACT })),
      ask(use("m2", "save_memory", { text: "Second made-up fact" })),
      say("Which memory should I drop?"),
    ]);
    const res = await post(app, "two facts", "run-1");
    expect(res.statusCode).toBe(200);
    expect(await rows()).toHaveLength(100);
    expect((res.json() as Reply).saved_memory_ids).toHaveLength(1);
  });

  // cites: REQ-032/AC-008
  it("saves nothing at 100 and asks which memory to drop", async () => {
    await seed(100);
    const app = setup([ask(use("m1", "save_memory", { text: FACT })), say("Which memory should I drop?")]);
    const body = (await post(app, "a new fact", "run-2")).json() as Reply;
    expect(body.memory_outcome).toBe("asked_memory_limit");
    expect(body.saved_memory_ids).toEqual([]);
    expect(await rows()).toHaveLength(100);
  });

  // cites: REQ-032/AC-008
  it("drops the named memory and saves the new one in one step, keeping 100", async () => {
    await seed(100);
    const app = setup([
      ask(use("m1", "save_memory", { text: FACT })),
      say("Which memory should I drop?"),
      ask(use("r1", "replace_memory", { text: FACT, old_memory_id: "seed-3" })),
      say("Done."),
    ]);
    await post(app, "a new fact", "run-3");
    const body = (await post(app, "drop the third one", "run-4")).json() as Reply;
    const stored = await rows();
    expect(stored).toHaveLength(100);
    expect(stored.some((row) => row.id === "seed-3")).toBe(false);
    expect(stored.some((row) => row.text === FACT)).toBe(true);
    expect(body.memory_outcome).toBe("replaced");
    expect(body.removed_memory_ids).toEqual(["seed-3"]);
  });
});
