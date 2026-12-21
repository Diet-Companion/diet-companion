import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { PostgresConversationStore } from "./postgres-conversation-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let n = 0;
const newId = (): string => `id-${++n}`;

const TABLES = ["app_settings", "assistant_marks", "assistant_undo", "conversations", "memories", "messages", "model_spend"];
const AT = new Date("2026-11-20T10:00:00.000Z");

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
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const refused = (sql: string, params: unknown[] = []) => expect(pool.query(sql, params)).rejects.toThrow();
const addMessage =
  "INSERT INTO messages (id, conversation_id, sequence, role, content, created_at) VALUES ($1, $2, $3, $4, 'text', now())";
const addSpend =
  "INSERT INTO model_spend (id, recorded_at, cost_micro_usd, model, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens) VALUES ('s-1', now(), -1, 'test-model', 1, 1, 0, 0)";

describe("migration 012: assistant tables", () => {
  // cites: ADR-043/C-001, ADR-034/C-012, ADR-035/C-023, ADR-051/C-001
  it("creates the seven tables, and app_settings holds no row", async () => {
    const found = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[]) ORDER BY table_name",
      [schema, TABLES],
    );
    expect(found.rows.map((r) => r.table_name)).toEqual(TABLES);
    expect((await pool.query<{ n: string }>("SELECT count(*) AS n FROM app_settings")).rows[0]?.n).toBe("0");
  });

  // cites: ADR-043/C-001
  it("refuses a second conversation for a day, a bad role and a repeated sequence", async () => {
    await pool.query("INSERT INTO conversations (id, day) VALUES ('c-check', '2026-12-01')");
    await refused("INSERT INTO conversations (id, day) VALUES ('c-other', '2026-12-01')");
    await pool.query(addMessage, ["k-1", "c-check", 1, "owner"]);
    await refused(addMessage, ["k-2", "c-check", 1, "assistant"]);
    await refused(addMessage, ["k-3", "c-check", 2, "robot"]);
  });

  // cites: ADR-051/C-001, ADR-034/C-012, ADR-035/C-023, ADR-035/C-024
  it("refuses a bad origin, a bad target type, a negative cost and a second settings row", async () => {
    await refused(
      "INSERT INTO memories (id, text, origin, created_at, updated_at) VALUES ('mem-1', 'x', 'guessed', now(), now())",
    );
    await refused("INSERT INTO assistant_marks (target_type, target_id) VALUES ('dish', 'd-1')");
    await refused(addSpend);
    await refused("INSERT INTO app_settings (id, time_zone) VALUES (2, 'Europe/Berlin')");
  });
});

describe("PostgresConversationStore", () => {
  // cites: REQ-033/AC-025, REQ-033/AC-026
  it("appends, lists newest first with counts, and reads in order", async () => {
    await pool.query("DELETE FROM conversations");
    const store = new PostgresConversationStore(pool, newId);
    const reply = (text: string, outcome: string, screen_ref: string | null) => ({ text, outcome, screen_ref, at: AT });
    const first = await store.append("2026-11-20", { text: "one", at: AT }, reply("first", "answered", null));
    const second = await store.append("2026-11-20", { text: "two", at: AT }, reply("second", "saved", "log:2026-11-20"));
    const third = await store.append("2026-11-22", { text: "three", at: AT }, reply("third", "answered", null));
    expect([first, second, third]).toEqual([{ replyNumber: 1 }, { replyNumber: 2 }, { replyNumber: 1 }]);
    expect(await store.listDays()).toEqual([
      { date: "2026-11-22", message_count: 2 },
      { date: "2026-11-20", message_count: 4 },
    ]);
    const turns = await store.turnsOf("2026-11-20");
    expect(turns.map((t) => [t.sequence, t.role, t.text, t.outcome, t.screen_ref])).toEqual([
      [1, "owner", "one", null, null],
      [2, "assistant", "first", "answered", null],
      [3, "owner", "two", null, null],
      [4, "assistant", "second", "saved", "log:2026-11-20"],
    ]);
    expect(turns[0]?.created_at.toISOString()).toBe(AT.toISOString());
    expect(await store.turnsOf("2026-11-21")).toEqual([]);
  });

  // cites: ADR-043/C-001
  it("deletes the messages of a conversation with its row", async () => {
    const store = new PostgresConversationStore(pool, newId);
    await store.append("2026-11-25", { text: "gone", at: AT }, { text: "soon", outcome: "answered", screen_ref: null, at: AT });
    await pool.query("DELETE FROM conversations WHERE day = '2026-11-25'");
    expect(await store.turnsOf("2026-11-25")).toEqual([]);
    const left = await pool.query<{ n: string }>("SELECT count(*) AS n FROM messages WHERE content IN ('gone', 'soon')");
    expect(left.rows[0]?.n).toBe("0");
  });

  // cites: REQ-033/AC-018, ADR-043/C-004
  it("deleteAll removes every conversation, its messages and undo rows, and keeps memories", async () => {
    const store = new PostgresConversationStore(pool, newId);
    await pool.query("DELETE FROM conversations");
    await pool.query("DELETE FROM memories");
    await store.append("2026-12-08", { text: "a", at: AT, id: "del-o1" }, { text: "b", outcome: "saved", screen_ref: null, at: AT, id: "del-r1" });
    await store.append("2026-12-10", { text: "c", at: AT, id: "del-o2" }, { text: "d", outcome: "answered", screen_ref: null, at: AT, id: "del-r2" });
    await pool.query("INSERT INTO assistant_undo (reply_id, seq, kind, \"before\") VALUES ('del-r1', 1, 'entry', '{}'::jsonb)");
    await pool.query("INSERT INTO assistant_undo (reply_id, seq, kind, \"before\") VALUES ('other-reply', 1, 'entry', '{}'::jsonb)");
    await pool.query(
      "INSERT INTO memories (id, text, origin, created_at, updated_at) VALUES ('mem-a', 'one', 'stated', now(), now()), ('mem-b', 'two', 'stated', now(), now())",
    );
    await store.deleteAll();
    expect(await store.listDays()).toEqual([]);
    expect((await pool.query<{ n: string }>("SELECT count(*) AS n FROM messages")).rows[0]?.n).toBe("0");
    const undo = await pool.query<{ reply_id: string }>("SELECT reply_id FROM assistant_undo");
    expect(undo.rows.map((r) => r.reply_id)).toEqual(["other-reply"]);
    expect((await pool.query<{ n: string }>("SELECT count(*) AS n FROM memories")).rows[0]?.n).toBe("2");
    await store.deleteAll();
    expect(await store.listDays()).toEqual([]);
  });
});
