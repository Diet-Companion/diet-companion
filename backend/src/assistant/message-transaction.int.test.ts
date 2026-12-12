import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { runMigrations } from "../migrate.js";
import type { EntryKind, NewStoredEntry, PlanStore, PlanTx } from "../plan-store.js";
import { PostgresPlanStore } from "../postgres-plan-store.js";
import { PostgresProductStore } from "../postgres-store.js";
import { PostgresConversationStore } from "./postgres-conversation-store.js";
import type { After } from "./loop.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must point at a test database");

const schema = `t_${randomUUID().replace(/-/g, "")}`;
const options = `-c search_path=${schema}`;
const POOL_SIZE = 4;
const admin = new pg.Pool({ connectionString: url, max: 1 });
let pool: pg.Pool;
let plan: PostgresPlanStore;
let products: PostgresProductStore;
let failing: FailingPlanStore;
const ids = { chicken: "", rice: "", apple: "" };
const apps: Array<ReturnType<typeof buildApp>> = [];

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const START = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
const plus = (seconds: number): Date => new Date(START.getTime() + seconds * 1000);
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logChicken = (): FakeConverseReply =>
  ask(use("u1", "log_entries", { entries: [{ meal: "lunch", product_id: ids.chicken, grams: 180 }] }));

/** The real store, except that the add number `failOn` of a message throws (0: never). */
class FailingPlanStore implements PlanStore {
  failOn = 0;
  constructor(private readonly inner: PlanStore) {}

  read(day: string, kind?: EntryKind) {
    return this.inner.read(day, kind);
  }

  mutate<T>(day: string, when: Date, work: (tx: PlanTx) => Promise<T>, kind?: EntryKind): Promise<T> {
    return this.inner.mutate(
      day,
      when,
      (tx) => {
        let adds = 0;
        const wrapped: PlanTx = {
          ...tx,
          add: async (entry: NewStoredEntry) => {
            adds += 1;
            if (this.failOn > 0 && adds === this.failOn) throw new Error("forced failure of a save");
            return tx.add(entry);
          },
        };
        return work(wrapped);
      },
      kind,
    );
  }
}

/** A timer the test fires by hand when it has moved the clock (ADR-044/C-008). */
function manualTimer() {
  const pending = new Set<() => void>();
  const after: After = () => {
    let fire = (): void => undefined;
    const fired = new Promise<void>((resolve) => {
      fire = resolve;
    });
    const entry = (): void => fire();
    pending.add(entry);
    return {
      fired,
      cancel: () => {
        pending.delete(entry);
      },
    };
  };
  return {
    after,
    fire: (): void => {
      for (const entry of [...pending]) entry();
      pending.clear();
    },
  };
}

function setup(script: readonly FakeConverseTurn[], failOn = 0) {
  failing.failOn = failOn;
  const state = { now: START };
  const fake = createFakeConversation(script);
  const timer = manualTimer();
  const app = buildApp({
    store: products,
    planStore: failing,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    after: timer.after,
    assistantLog: () => undefined,
  });
  apps.push(app);
  return { app, state, fake, timer };
}

type Ctx = ReturnType<typeof setup>;

const send = (ctx: Ctx, text = "Lunch: 180 g chicken breast") =>
  ctx.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const screenAdd = (ctx: Ctx, productId: string, day = TODAY) =>
  ctx.app.inject({
    method: "POST",
    url: `/days/${day}/log/entries`,
    payload: { meal: "dinner", product_id: productId, grams: 50 },
  });
const waitForCalls = (ctx: Ctx, n: number) => vi.waitFor(() => expect(ctx.fake.calls).toHaveLength(n));
const logged = async (day = TODAY) => (await plan.read(day, "log")).entries.map((entry) => entry.product_id);
const checkedOut = (): number => pool.totalCount - pool.idleCount;
const lockWaiters = async (): Promise<number> =>
  (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).rows[0]!.n;

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await runMigrations(client, join(import.meta.dirname, "..", "..", "migrations"));
  } finally {
    await client.end();
  }
  pool = new pg.Pool({ connectionString: url, options, max: POOL_SIZE });
  plan = new PostgresPlanStore(pool, randomUUID);
  products = new PostgresProductStore(pool, randomUUID);
  failing = new FailingPlanStore(plan);
  const item = (name: string) => ({ name, shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" as const });
  ids.chicken = (await products.add(item("Chicken breast"))).id;
  ids.rice = (await products.add(item("Cooked rice"))).id;
  ids.apple = (await products.add(item("Apple"))).id;
});

beforeEach(async () => {
  await pool.query("TRUNCATE day_entries, days, conversations, messages CASCADE");
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const THREE = (): FakeConverseReply =>
  ask(
    use("u1", "log_entries", {
      entries: [
        { meal: "lunch", product_id: ids.chicken, grams: 180 },
        { meal: "lunch", product_id: ids.rice, grams: 150 },
        { meal: "lunch", product_id: ids.apple, grams: 100 },
      ],
    }),
  );

describe("the message transaction on PostgreSQL", () => {
  // cites: REQ-029/AC-016
  it("saves none of three entries when the third save throws", async () => {
    const c = setup([THREE(), say("Logged.")], 3);
    const res = await send(c, "Lunch: 180 g chicken breast, 150 g cooked rice and 100 g apple");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.save_failed" });
    expect(await logged()).toEqual([]);
  });

  // cites: REQ-029/AC-016
  it("shows both entries only after the final answer, seen from a second connection", async () => {
    const two = ask(
      use("u1", "log_entries", {
        entries: [
          { meal: "lunch", product_id: ids.chicken, grams: 180 },
          { meal: "lunch", product_id: ids.rice, grams: 150 },
        ],
      }),
    );
    const c = setup([two, { held: true }]);
    const pending = send(c);
    await waitForCalls(c, 2);
    expect(await logged()).toEqual([]);
    c.fake.release(say("Logged both."));
    expect((await pending).statusCode).toBe(200);
    expect(await logged()).toEqual([ids.chicken, ids.rice]);
  });

  // cites: REQ-029/AC-016
  it("saves nothing when the timer fires while a saved entry waits on a held answer", async () => {
    const c = setup([logChicken(), { held: true }]);
    const pending = send(c);
    await waitForCalls(c, 2);
    c.state.now = plus(60);
    c.timer.fire();
    const res = await pending;
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.timeout" });
    expect(await logged()).toEqual([]);
  });
});

describe("screen writes during a message on PostgreSQL", () => {
  /** Starts a message that has saved one entry and waits on a held turn, then starts a screen add that must wait. */
  async function holdAndAdd() {
    const c = setup([logChicken(), { held: true }]);
    const pending = send(c);
    await waitForCalls(c, 2);
    let done = false;
    const screen = screenAdd(c, ids.apple).then((res) => {
      done = true;
      return res;
    });
    await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0));
    expect(done).toBe(false);
    return { c, pending, screen };
  }

  // cites: REQ-029/AC-004
  it("keeps the screen entry and drops the message entry when the held answer is unusable", async () => {
    const { c, pending, screen } = await holdAndAdd();
    c.fake.release({ code: "provider.malformed" });
    expect((await pending).json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect((await screen).statusCode).toBe(201);
    expect(await logged()).toEqual([ids.apple]);
  });

  // cites: REQ-029/AC-004
  it("saves both entries when the held answer is usable", async () => {
    const { c, pending, screen } = await holdAndAdd();
    c.fake.release(say("Logged the chicken."));
    expect((await pending).statusCode).toBe(200);
    expect((await screen).statusCode).toBe(201);
    expect([...(await logged())].sort()).toEqual([ids.apple, ids.chicken].sort());
  });

  // cites: REQ-029/AC-004
  it("saves a screen entry at once after a message that failed with an unreachable provider", async () => {
    const c = setup([{ code: "provider.unreachable" }]);
    expect((await send(c)).statusCode).toBe(502);
    expect((await screenAdd(c, ids.apple)).statusCode).toBe(201);
    expect(await logged()).toEqual([ids.apple]);
    expect(checkedOut()).toBe(0);
  });

  // cites: REQ-029/AC-004
  it("does not make a write to another day wait", async () => {
    const c = setup([logChicken(), { held: true }]);
    const pending = send(c);
    await waitForCalls(c, 2);
    expect((await screenAdd(c, ids.apple, YESTERDAY)).statusCode).toBe(201);
    expect(await logged(YESTERDAY)).toEqual([ids.apple]);
    c.fake.release(say("Logged."));
    expect((await pending).statusCode).toBe(200);
  });
});

describe("the held connection is released", () => {
  const rounds = POOL_SIZE + 2;

  // cites: REQ-029/AC-004, REQ-029/AC-016
  it("leaves no client checked out after more failed messages than the pool size", async () => {
    const script: FakeConverseTurn[] = [];
    for (let i = 0; i < rounds; i += 1) script.push(logChicken(), { code: "provider.malformed" });
    const c = setup(script);
    for (let i = 0; i < rounds; i += 1) expect((await send(c)).statusCode).toBe(502);
    await vi.waitFor(() => expect(checkedOut()).toBe(0));
    expect(await logged()).toEqual([]);
  });

  // cites: REQ-029/AC-004, REQ-029/AC-016
  it("leaves no client checked out after more successful messages than the pool size", async () => {
    const script: FakeConverseTurn[] = [];
    for (let i = 0; i < rounds; i += 1) script.push(logChicken(), say("Logged."));
    const c = setup(script);
    for (let i = 0; i < rounds; i += 1) expect((await send(c)).statusCode).toBe(200);
    await vi.waitFor(() => expect(checkedOut()).toBe(0));
    expect(await logged()).toHaveLength(rounds);
  });

  // cites: REQ-029/AC-016
  it("leaves no client checked out after a store that throws during the message", async () => {
    // A save that throws ends the message after its first turn, so each round uses one scripted turn only.
    const script: FakeConverseTurn[] = [];
    for (let i = 0; i < rounds; i += 1) script.push(logChicken());
    const c = setup(script, 1);
    for (let i = 0; i < rounds; i += 1) {
      const res = await send(c);
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.save_failed" });
    }
    await vi.waitFor(() => expect(checkedOut()).toBe(0));
    expect(await logged()).toEqual([]);
  });
});
