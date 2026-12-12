import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import type { EntryKind, PlanStore, PlanTx } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { ASSISTANT_INSTRUCTION, ASSISTANT_TOOLS } from "./instruction.js";
import type { After } from "./loop.js";

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1): the time of the send.
const START = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
const TEXT = "Lunch: 180 g chicken breast";
// The catalog is added in this order, so the ids are fixed.
const CHICKEN = "p-1";
const RICE = "p-2";
const APPLE = "p-3";

const plus = (seconds: number): Date => new Date(START.getTime() + seconds * 1000);
const item = (name: string): NewProduct => ({ name, shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" });
const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logChicken = (): FakeConverseReply =>
  ask(use("u1", "log_entries", { entries: [{ meal: "lunch", product_id: CHICKEN, grams: 180 }] }));

/** A timer the test fires by hand when it has moved the clock (ADR-044/C-008). */
function manualTimer() {
  const pending = new Set<() => void>();
  const asked: number[] = [];
  const after: After = (ms) => {
    asked.push(ms);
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
    asked,
    fire: (): void => {
      for (const entry of [...pending]) entry();
      pending.clear();
    },
  };
}

/** A store test double that fails the third save of the message (REQ-029 term Store test double). */
function failThirdSave(inner: InMemoryPlanStore): PlanStore {
  let saves = 0;
  return {
    read: (day, kind) => inner.read(day, kind),
    mutate: <T>(day: string, at: Date, work: (tx: PlanTx) => Promise<T>, kind?: EntryKind) =>
      inner.mutate(
        day,
        at,
        (tx) =>
          work({
            ...tx,
            add: async (entry) => {
              saves += 1;
              if (saves === 3) throw new Error("disk full");
              return tx.add(entry);
            },
          }),
        kind,
      ),
  };
}

async function setup(script: readonly FakeConverseTurn[], wrap: (inner: InMemoryPlanStore) => PlanStore = (inner) => inner) {
  let p = 0;
  let e = 0;
  let m = 0;
  const state = { now: START };
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const inner = new InMemoryPlanStore(() => `e-${++e}`);
  const fake = createFakeConversation(script);
  const timer = manualTimer();
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const logs: string[] = [];
  const app = buildApp({
    store: products,
    planStore: wrap(inner),
    dayCloser: inner,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: conversations,
    after: timer.after,
    assistantLog: (message) => logs.push(message),
  });
  await products.add(item("Chicken breast"));
  await products.add(item("Cooked rice"));
  await products.add(item("Apple"));
  return { app, state, products, inner, fake, timer, conversations, logs };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = async (ctx: Ctx, payload: object = { text: TEXT }) =>
  ctx.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload });
const count = async (ctx: Ctx): Promise<number> => (await ctx.inner.read(TODAY, "log")).entries.length;
const waitForCalls = (ctx: Ctx, n: number) => vi.waitFor(() => expect(ctx.fake.calls).toHaveLength(n));
const screenAdd = (ctx: Ctx, productId: string) =>
  ctx.app.inject({
    method: "POST",
    url: `/days/${TODAY}/log/entries`,
    payload: { meal: "dinner", product_id: productId, grams: 50 },
  });
const resultsOf = (ctx: Ctx, call: number) => {
  const messages = ctx.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

describe("sendAssistantMessage failures keep the day whole", () => {
  // cites: REQ-029/AC-004
  it("fails when the provider is unreachable, and a log entry added on the screen is saved", async () => {
    const c = await setup([{ code: "provider.unreachable" }]);
    expect((await send(c)).statusCode).toBe(502);
    expect((await screenAdd(c, CHICKEN)).statusCode).toBe(201);
    expect(await count(c)).toBe(1);
  });

  // cites: REQ-029/AC-004
  it("keeps a log entry saved on the screen while the message waits and then fails", async () => {
    const c = await setup([logChicken(), { held: true }]);
    const pending = send(c);
    await waitForCalls(c, 2);
    expect((await screenAdd(c, APPLE)).statusCode).toBe(201);
    c.fake.release({ code: "provider.unreachable" });
    expect((await pending).statusCode).toBe(502);
    expect((await c.inner.read(TODAY, "log")).entries.map((x) => x.product_id)).toEqual([APPLE]);
  });

  // cites: REQ-029/AC-016
  it("saves none of three entries when the third save fails", async () => {
    const entries = [
      { meal: "lunch", product_id: CHICKEN, grams: 180 },
      { meal: "lunch", product_id: RICE, grams: 150 },
      { meal: "lunch", product_id: APPLE, grams: 100 },
    ];
    const c = await setup([ask(use("u1", "log_entries", { entries })), say("Logged.")], failThirdSave);
    const before = await count(c);
    const res = await send(c, { text: "Lunch: 180 g chicken breast, 150 g cooked rice and 100 g apple" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "assistant.failed", outcome: "failed", failure_reason: "assistant.save_failed" });
    expect(await count(c)).toBe(before);
    expect(await c.conversations.turnsOf(TODAY)).toEqual([]);
  });

  // cites: REQ-029/AC-031
  it("leaves the entry count unchanged and sends one request when the provider is unreachable", async () => {
    const c = await setup([{ code: "provider.unreachable" }]);
    const res = await send(c, { text: "Lunch: 180 g chicken breast and 150 g cooked rice" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unavailable" });
    expect(await count(c)).toBe(0);
    expect(c.fake.calls).toHaveLength(1);
  });

  // cites: REQ-029/AC-032
  it("fails with assistant.unusable and saves nothing when the answer cannot be used", async () => {
    const c = await setup([{ code: "provider.malformed" }]);
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await count(c)).toBe(0);
  });

  // cites: REQ-029/AC-037
  it("fails with assistant.timeout when no answer has come 60 seconds after the send", async () => {
    const c = await setup([{ never: true }]);
    const pending = send(c);
    await waitForCalls(c, 1);
    c.state.now = plus(60);
    c.timer.fire();
    const res = await pending;
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.timeout" });
    expect(await count(c)).toBe(0);
    expect(c.fake.calls).toHaveLength(1);
    expect(c.fake.calls[0]!.deadlineMs).toBe(60000);
    expect(c.timer.asked).toEqual([60000]);
  });

  // cites: REQ-029/AC-038
  it("saves the entry when a held usable answer is released at 59 seconds", async () => {
    const c = await setup([{ held: true }, say("Logged the chicken.")]);
    const pending = send(c);
    await waitForCalls(c, 1);
    c.state.now = plus(59);
    c.fake.release(logChicken());
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "saved", screen_ref: `log:${TODAY}`, date: TODAY, reply_number: 1 });
    expect(res.json().saved_entry_ids).toHaveLength(1);
    expect(await count(c)).toBe(1);
  });

  // cites: REQ-029/AC-039
  it("fails and saves nothing when a held answer is released at 61 seconds, after the timer fired at 60", async () => {
    const c = await setup([{ held: true }]);
    const pending = send(c);
    await waitForCalls(c, 1);
    c.state.now = plus(60);
    c.timer.fire();
    c.state.now = plus(61);
    c.fake.release(logChicken());
    const res = await pending;
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.timeout" });
    expect(await count(c)).toBe(0);
    expect(c.fake.calls).toHaveLength(1);
  });
});

describe("the loop", () => {
  // cites: REQ-029/AC-032
  it("ends a stop reason other than tool_use and end_turn as assistant.unusable", async () => {
    const c = await setup([logChicken(), { content: [{ type: "text", text: "cut off" }], stopReason: "max_tokens" }]);
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await count(c)).toBe(0);
  });

  // cites: REQ-029/AC-032
  it("ends the message as assistant.unusable at the 21st tool call and saves nothing", async () => {
    const search = (i: number) => ask(use(`s${i}`, "find_products", { query: "apple" }));
    const c = await setup([logChicken(), ...Array.from({ length: 20 }, (_, i) => search(i))]);
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(c.fake.calls).toHaveLength(21);
    expect(await count(c)).toBe(0);
  });

  // cites: REQ-029/AC-032
  it("gives an unknown tool and an input that does not fit the schema back as is_error results", async () => {
    const c = await setup([
      ask(use("u1", "delete_everything", {}), use("u2", "find_products", { query: 5 })),
      say("I could not do that."),
    ]);
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", screen_ref: null, saved_entry_ids: [] });
    const results = resultsOf(c, 1);
    expect(results.map((r) => [r.tool_use_id, r.is_error])).toEqual([
      ["u1", true],
      ["u2", true],
    ]);
  });

  // cites: REQ-029/AC-016
  it("gives a refused entry and a closed today back as is_error results and the message goes on", async () => {
    const bad = ask(use("u1", "log_entries", { entries: [{ meal: "lunch", product_id: "nope", grams: 10 }] }));
    const c = await setup([bad, say("Done."), logChicken(), say("Done.")]);
    expect((await send(c)).json()).toMatchObject({ outcome: "answered" });
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 1)[0]!.content).toContain("entry.invalid");
    c.inner.seedClosed(TODAY);
    await send(c);
    expect(resultsOf(c, 3)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 3)[0]!.content).toContain("day.closed");
    expect(await count(c)).toBe(0);
  });

  // cites: REQ-029/AC-032
  it("sends back the first turn's blocks unchanged and never touches a request already recorded", async () => {
    const first = [{ type: "thinking", thinking: "Look it up first.", signature: "sig" }, use("u1", "find_products", { query: "rice" })];
    const c = await setup([ask(...first), say("Found the rice.")]);
    await send(c);
    expect(c.fake.calls).toHaveLength(2);
    expect(c.fake.calls[0]!.request.system).toBe(ASSISTANT_INSTRUCTION);
    expect(c.fake.calls[0]!.request.messages).toEqual([{ role: "user", content: TEXT }]);
    expect(c.fake.calls[1]!.request.messages[1]).toEqual({ role: "assistant", content: first });
    expect(c.fake.calls[1]!.request.messages).toHaveLength(3);
  });
});

describe("the request and the conversation", () => {
  // cites: REQ-029/AC-032
  it("refuses a body that is not {text} with request.invalid and stores nothing", async () => {
    const c = await setup([say("never used")]);
    for (const body of [{}, { text: "   " }, { text: 5 }, { text: "hi", extra: 1 }, ["hi"]]) {
      const res = await send(c, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect(c.fake.calls).toHaveLength(0);
    expect(await c.conversations.turnsOf(TODAY)).toEqual([]);
  });

  // cites: REQ-029/AC-031
  it("fails with assistant.unavailable when no provider is set, and refuses a request without an Owner", async () => {
    const open = buildApp({ isOwner: () => true, clock: () => START, timeZone: ZONE });
    const res = await open.inject({ method: "POST", url: "/assistant/messages", payload: { text: TEXT } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "assistant.failed", outcome: "failed", failure_reason: "assistant.unavailable" });
    const closed = buildApp({ timeZone: ZONE });
    expect((await closed.inject({ method: "POST", url: "/assistant/messages", payload: { text: TEXT } })).statusCode).toBe(401);
  });

  // cites: REQ-029/AC-031
  it("stores a completed reply with its Owner message, carries it into the next request, and stores nothing for a failed one", async () => {
    const c = await setup([say("First answer."), say("Second answer."), { code: "provider.unreachable" }]);
    expect((await send(c, { text: "One" })).json()).toMatchObject({ outcome: "answered", reply_number: 1 });
    expect((await send(c, { text: "Two" })).json()).toMatchObject({ reply_number: 2 });
    expect(c.fake.calls[1]!.request.messages).toEqual([
      { role: "user", content: "One" },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "Two" },
    ]);
    expect((await send(c, { text: "Three" })).statusCode).toBe(502);
    const turns = await c.conversations.turnsOf(TODAY);
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ["owner", "One"],
      ["assistant", "First answer."],
      ["owner", "Two"],
      ["assistant", "Second answer."],
    ]);
  });

  // cites: REQ-029/AC-016
  it("logs only the run id and an outcome code", async () => {
    const c = await setup([logChicken(), say("Logged chicken breast."), { code: "provider.unreachable" }]);
    await send(c);
    await send(c);
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=saved", "assistant run_id=run-1 outcome=assistant.unavailable"]);
  });

  // cites: REQ-029/AC-032
  it("matches the golden instruction and tool definitions", () => {
    const dir = join(import.meta.dirname, "..", "fixtures");
    expect(readFileSync(join(dir, "assistant-instruction.txt"), "utf8")).toBe(ASSISTANT_INSTRUCTION);
    expect(JSON.parse(readFileSync(join(dir, "assistant-tools.json"), "utf8"))).toEqual(ASSISTANT_TOOLS);
  });
});
