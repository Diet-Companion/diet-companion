import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../migrate.js";
import { PostgresPlanStore } from "../postgres-plan-store.js";
import { PostgresProductStore } from "../postgres-store.js";
import { PostgresMessageStore } from "./postgres-message-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let messages: PostgresMessageStore;

const DAY = "2026-12-10";
const AT = new Date(Date.UTC(2026, 11, 10, 11, 0));
const KEY = "meal_skipped:brunch:sunday";
const PATTERN = "Brunch is usually skipped on Sundays";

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
  messages = new PostgresMessageStore(
    pool,
    new PostgresPlanStore(pool, randomUUID),
    new PostgresProductStore(pool, randomUUID),
  );
});

beforeEach(async () => {
  await pool.query("TRUNCATE memories, dismissed_patterns");
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const saveNoticed = (): Promise<string> =>
  messages.run(DAY, AT, async (handle) => (await handle.saveMemory(PATTERN, AT, "noticed", KEY)).id);

describe("dismissed noticed patterns on PostgreSQL", () => {
  // cites: R-037, ADR-056/C-002
  it("records the pattern key when a noticed memory is deleted on the memory page", async () => {
    const id = await saveNoticed();
    expect(await messages.removeMemory(id, AT)).toBe(true);
    expect(await messages.listDismissedPatterns()).toEqual([KEY]);
    expect(await messages.listMemories()).toEqual([]);
  });

  // cites: R-037, ADR-056/C-002
  it("records it when 'forget that' deletes the memory, and a write then a read in one request sees it", async () => {
    const id = await saveNoticed();
    const seen = await messages.run(DAY, AT, async (handle) => {
      await handle.deleteMemoryDismissing(id, AT);
      return handle.listDismissedPatterns();
    });
    expect(seen).toEqual([KEY]);
    expect(await messages.listDismissedPatterns()).toEqual([KEY]);
  });

  // cites: R-037, ADR-056/C-002
  it("records nothing when the request that deletes is refused", async () => {
    const id = await saveNoticed();
    await expect(
      messages.run(DAY, AT, async (handle) => {
        await handle.deleteMemoryDismissing(id, AT);
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await messages.listDismissedPatterns()).toEqual([]);
    expect((await messages.listMemories()).map((memory) => memory.id)).toEqual([id]);
  });

  // cites: ADR-056/C-002
  it("records nothing for a stated memory, for a memory with no key, or for a deletion by an undo", async () => {
    const stated = await messages.run(DAY, AT, async (handle) => (await handle.saveMemory("Likes oatmeal", AT)).id);
    const plain = await messages.run(DAY, AT, async (handle) => (await handle.saveMemory(PATTERN, AT, "noticed")).id);
    await messages.removeMemory(stated, AT);
    await messages.removeMemory(plain, AT);
    const keyed = await saveNoticed();
    await messages.run(DAY, AT, (handle) => handle.deleteMemory(keyed));
    expect(await messages.listDismissedPatterns()).toEqual([]);
  });

  // cites: ADR-056/C-002
  it("ignores a key that is already dismissed", async () => {
    await messages.removeMemory(await saveNoticed(), AT);
    await messages.removeMemory(await saveNoticed(), AT);
    expect(await messages.listDismissedPatterns()).toEqual([KEY]);
  });
});
