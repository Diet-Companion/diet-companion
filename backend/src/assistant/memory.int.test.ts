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

const FACT = "Tuna at most twice a week";
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

interface Reply {
  outcome: string;
  text: string;
  memory_outcome: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
}

function setup(script: readonly FakeConverseTurn[]) {
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plan,
    dayCloser: plan,
    targetStore: new PostgresTargetStore(pool),
    messageStore: new PostgresMessageStore(pool, plan, products),
    isOwner: () => true,
    clock: () => new Date(Date.UTC(2026, 11, 10, 11, 0)),
    timeZone: "Europe/Berlin",
    conversationProvider: fake,
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    assistantLog: () => undefined,
  });
  apps.push(app);
  return { app, fake };
}

const post = (app: ReturnType<typeof buildApp>, text: string, runId: string) =>
  app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": runId }, payload: { text } });

const rows = async () => (await pool.query("SELECT id, text, origin FROM memories ORDER BY created_at, id")).rows as Array<{
  id: string;
  text: string;
  origin: string;
}>;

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

describe("the memory store on PostgreSQL", () => {
  // cites: REQ-032/AC-001, REQ-032/AC-015
  it("lists a memory the same message just saved when it reads the planning options", async () => {
    const { app, fake } = setup([
      ask(use("m1", "save_memory", { text: FACT })),
      ask(use("o1", "plan_options", {})),
      say("Noted."),
    ]);
    const res = await post(app, "I can't eat tuna more than twice a week", "run-1");
    expect(res.statusCode).toBe(200);
    const body = res.json() as Reply;
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.text).toBe(FACT);
    expect(stored[0]?.origin).toBe("stated");
    expect(body.text).toContain(`Remembered: ${FACT}`);
    expect(body.memory_outcome).toBe("stated_saved");
    expect(body.saved_memory_ids).toEqual([stored[0]?.id]);
    const messages = fake.calls[2]!.request.messages as Array<{ content: unknown }>;
    const results = messages[messages.length - 1]!.content as Array<{ content: string }>;
    expect(results[0]!.content).toContain(`<data kind="memories">["${FACT}"]</data>`);
  });

  // cites: REQ-032/AC-001
  it("leaves no memory row when the message fails after the save", async () => {
    const { app } = setup([ask(use("m1", "save_memory", { text: FACT })), { content: [], stopReason: "max_tokens" }]);
    const res = await post(app, "I can't eat tuna more than twice a week", "run-2");
    expect(res.statusCode).toBe(502);
    expect(await rows()).toEqual([]);
  });

  // cites: REQ-032/AC-001
  it("deletes the row on undo right after the saving reply and lists its id", async () => {
    const { app } = setup([
      ask(use("m1", "save_memory", { text: FACT })),
      say("Noted."),
      ask(use("u1", "undo_last", {})),
      say("Undone."),
    ]);
    const saved = (await post(app, "I can't eat tuna more than twice a week", "run-3")).json() as Reply;
    expect(await rows()).toHaveLength(1);
    const undone = (await post(app, "undo that", "run-4")).json() as Reply;
    expect(await rows()).toEqual([]);
    expect(undone.removed_memory_ids).toEqual(saved.saved_memory_ids);
  });
});
