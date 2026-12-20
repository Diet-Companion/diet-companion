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
const newId = (): string => `photo-id-${++n}`;
const AT = new Date("2026-12-10T11:00:00.000Z");

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, join(import.meta.dirname, "..", "..", "migrations"));
  } finally {
    await client.end();
  }
  pool = new pg.Pool({ connectionString: url, options, max: 2 });
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

describe("messages.photo_read (migration 014)", () => {
  // characterization: ADR-055/C-003 is the only source
  it("keeps the read values on the Owner message of a photo message and null on every other message", async () => {
    const store = new PostgresConversationStore(pool, newId);
    const reply = { text: "Saved.", outcome: "saved", screen_ref: null, at: AT };
    const block = '<data kind="label_read">{"name":"Corn flakes","calories":370}</data>';
    await store.append("2026-12-10", { text: "with photo", at: AT, photo_read: block }, reply);
    await store.append("2026-12-10", { text: "without photo", at: AT }, reply);
    const turns = await store.turnsOf("2026-12-10");
    expect(turns.map((turn) => [turn.sequence, turn.role, turn.photo_read ?? null])).toEqual([
      [1, "owner", block],
      [2, "assistant", null],
      [3, "owner", null],
      [4, "assistant", null],
    ]);
  });

  // characterization: ADR-055/C-003 is the only source
  it("goes with its conversation when the conversation is deleted", async () => {
    const store = new PostgresConversationStore(pool, newId);
    await store.append(
      "2026-12-11",
      { text: "photo", at: AT, photo_read: "values" },
      { text: "ok", outcome: "answered", screen_ref: null, at: AT },
    );
    await store.deleteAll();
    expect(await store.turnsOf("2026-12-11")).toEqual([]);
    const left = await pool.query<{ n: string }>("SELECT count(*) AS n FROM messages WHERE photo_read IS NOT NULL");
    expect(left.rows[0]?.n).toBe("0");
  });
});
