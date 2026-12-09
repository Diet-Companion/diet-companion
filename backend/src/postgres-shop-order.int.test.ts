import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { PostgresProductStore } from "./postgres-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const admin = new pg.Pool({ connectionString: url, max: 1 });
const migrations = join(import.meta.dirname, "..", "migrations");
const before009 = mkdtempSync(join(tmpdir(), "migrations-before-009-"));
let pool: pg.Pool;
let n = 0;

async function migrate(dir: string): Promise<void> {
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, dir);
  } finally {
    await client.end();
  }
}

async function insertOld(name: string, shop: string): Promise<void> {
  await pool.query(
    "INSERT INTO products (id, name, shop, calories, protein, fat, source) VALUES ($1, $2, $3, 100, 1, 1, 'manual')",
    [`old-${++n}`, name, shop],
  );
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of readdirSync(migrations).filter((f) => f < "009")) {
    copyFileSync(join(migrations, file), join(before009, file));
  }
  await migrate(before009);
  pool = new pg.Pool({ connectionString: url, options, max: 4 });
  await insertOld("P1", "Zeta  Shop");
  await insertOld("P2", "alpha");
  await insertOld("P3", "ALPHA ");
  await insertOld("P4", "Conad");
  await insertOld("P5", "Lidl");
  await insertOld("P6", "любой");
  await insertOld("P7", "Beta");
  await migrate(migrations);
});

afterAll(async () => {
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  rmSync(before009, { recursive: true, force: true });
});

describe("migration 009: product type and shop order", () => {
  // cites: REQ-002/AC-021
  it("leaves every existing product with no type", async () => {
    const res = await pool.query<{ total: string; typed: string }>(
      "SELECT count(*) AS total, count(type) AS typed FROM products",
    );
    expect(res.rows[0]).toEqual({ total: "7", typed: "0" });
  });

  // cites: ADR-027/C-001, ADR-027/C-006
  it("seeds shop_order in order of normalised name, without Conad, Eurospin, Lidl and любой", async () => {
    const res = await pool.query<{ shop_key: string }>("SELECT shop_key FROM shop_order ORDER BY added_seq");
    expect(res.rows.map((r) => r.shop_key)).toEqual(["alpha", "beta", "zeta shop"]);
  });

  // cites: REQ-002/AC-022
  it("refuses a bad type on insert and on update", async () => {
    await expect(
      pool.query(
        "INSERT INTO products (id, name, shop, calories, protein, fat, source, type) VALUES ('bad-1', 'Bad', 'S', 1, 1, 1, 'manual', 'snacks')",
      ),
    ).rejects.toThrow();
    await expect(pool.query("UPDATE products SET type = 'snacks' WHERE id = 'old-1'")).rejects.toThrow();
    await pool.query("UPDATE products SET type = 'fish' WHERE id = 'old-1'");
    await pool.query("UPDATE products SET type = NULL WHERE id = 'old-1'");
  });

  // cites: REQ-002/AC-020, REQ-019/AC-006, ADR-027/C-006
  it("saves the type and adds a new shop once through the store", async () => {
    const store = new PostgresProductStore(pool, () => `new-${++n}`);
    const base = { calories: 100, protein: 1, fat: 1, source: "manual" as const };
    const saved = await store.add({ ...base, name: "Fresh", shop: "Omega", type: "fish" });
    await store.add({ ...base, name: "Fresh two", shop: "OMEGA" });
    expect((await store.get(saved.id))?.product.type).toBe("fish");
    const res = await pool.query<{ shop_key: string }>("SELECT shop_key FROM shop_order ORDER BY added_seq");
    expect(res.rows.map((r) => r.shop_key)).toEqual(["alpha", "beta", "zeta shop", "omega"]);
  });
});
