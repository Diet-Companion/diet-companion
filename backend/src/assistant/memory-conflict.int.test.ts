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
const OLD_FACT = "Tuna at most twice a week";
const NEW_FACT = "Tuna up to three times a week";
const OLD_ID = "memory-old";
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

interface Reply {
  text: string;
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

const texts = async () =>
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
  await pool.query("TRUNCATE day_entries, days, conversations, messages, assistant_undo CASCADE");
  await pool.query(
    "INSERT INTO memories (id, text, origin, created_at, updated_at, source_reply_id) VALUES ($1, $2, 'stated', now(), now(), NULL)",
    [OLD_ID, OLD_FACT],
  );
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("the memory conflict on PostgreSQL", () => {
  // cites: REQ-032/AC-005, REQ-032/AC-006
  it("keeps the old memory when asked, then swaps it for the new one in the next message", async () => {
    const asked = (
      await post(
        setup([ask(use("a1", "ask_conflict", { memory_ids: [OLD_ID] })), say("Which do you want to keep?")]),
        "I can eat tuna three times a week now",
        "run-1",
      )
    ).json() as Reply;
    expect(asked.memory_outcome).toBe("asked_memory_conflict");
    expect(asked.asked_memory_ids).toEqual([OLD_ID]);
    expect(await texts()).toEqual([OLD_FACT]);

    const kept = (
      await post(
        setup([ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })), say("Done.")]),
        "keep the new one",
        "run-2",
      )
    ).json() as Reply;
    expect(await texts()).toEqual([NEW_FACT]);
    expect(kept.memory_outcome).toBe("replaced");
    expect(kept.removed_memory_ids).toEqual([OLD_ID]);
    expect(kept.saved_memory_ids).toHaveLength(1);
    expect(kept.text).toContain(OLD_FACT);
  });

  // cites: REQ-032/AC-006
  it("leaves the old memory and saves no new one when the message fails after the replace", async () => {
    await post(setup([ask(use("a1", "ask_conflict", { memory_ids: [OLD_ID] })), say("Which?")]), "tuna three times", "run-3");
    const res = await post(
      setup([ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })), { content: [], stopReason: "max_tokens" }]),
      "keep the new one",
      "run-4",
    );
    expect(res.statusCode).toBe(502);
    expect(await texts()).toEqual([OLD_FACT]);
  });

  // characterization
  it("refuses a replace when the newest reply asked nothing", async () => {
    await post(setup([ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })), say("Sorry.")]), "keep the new one", "run-5");
    expect(await texts()).toEqual([OLD_FACT]);
  });
});
