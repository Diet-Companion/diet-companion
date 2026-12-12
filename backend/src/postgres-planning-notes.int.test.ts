import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresPlanningNotesStore } from "./postgres-planning-notes-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const before011 = mkdtempSync(join(tmpdir(), "migrations-before-011-"));
let pool: pg.Pool;
let appliedOn010: string[] = [];

const NOW = new Date("2026-12-10T08:30:00.000Z");

async function migrate(dir: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    return await runMigrations(client, dir);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of readdirSync(migrations).filter((f) => f < "011")) {
    copyFileSync(join(migrations, file), join(before011, file));
  }
  appliedOn010 = await migrate(before011);
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  rmSync(before011, { recursive: true, force: true });
});

describe("migration 011: planning notes", () => {
  // cites: ADR-032/C-001
  it("applies on top of 010 and creates both tables empty", async () => {
    expect(appliedOn010[appliedOn010.length - 1]).toMatch(/^010_/);
    // Apply 011 alone on top of 010: later migrations (012 on) are not part of this check.
    for (const file of readdirSync(migrations).filter((f) => f.startsWith("011_"))) {
      copyFileSync(join(migrations, file), join(before011, file));
    }
    expect(await migrate(before011)).toEqual([expect.stringMatching(/^011_/)]);
    for (const table of ["planning_notes", "suggested_entries"]) {
      const count = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
      expect(count.rows[0]?.n).toBe("0");
    }
  });

  // cites: REQ-023/AC-001, REQ-023/AC-002
  it("keeps the saved notes for a new store instance and replaces them on a second save", async () => {
    expect(await new PostgresPlanningNotesStore(pool).read()).toEqual({ text: "", updated_at: null });
    await new PostgresPlanningNotesStore(pool).save("  creatine with the afternoon snack ", NOW);
    const reopened = new PostgresPlanningNotesStore(pool);
    expect(await reopened.read()).toEqual({ text: "  creatine with the afternoon snack ", updated_at: NOW.toISOString() });
    await reopened.save("no more than two fish meals a week", NOW);
    expect((await new PostgresPlanningNotesStore(pool).read()).text).toBe("no more than two fish meals a week");
    const rows = await pool.query<{ n: string }>("SELECT count(*) AS n FROM planning_notes");
    expect(rows.rows[0]?.n).toBe("1");
  });

  // cites: REQ-023/AC-003
  it("accepts 5000 code points and the database check refuses 5001 written directly", async () => {
    const store = new PostgresPlanningNotesStore(pool);
    const full = "\u{1F600}".repeat(5000);
    await store.save(full, NOW);
    expect((await store.read()).text).toBe(full);
    await expect(
      pool.query("UPDATE planning_notes SET text = $1 WHERE id = 1", ["\u{1F600}".repeat(5001)]),
    ).rejects.toThrow();
    expect((await store.read()).text).toBe(full);
  });

  // cites: ADR-032/C-001
  it("removes the planning_notes row on reset", async () => {
    const store = new PostgresPlanningNotesStore(pool);
    await store.reset();
    expect(await store.read()).toEqual({ text: "", updated_at: null });
  });
});
