import {
  createFakeConversation,
  createFakeLabelProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { BackendSpendMeter, type PriceTable } from "../spend/meter.js";
import { InMemorySpendStore } from "../spend/spend-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
const MODEL = "test-model";
// One input token costs one micro-dollar at this price, so a call of N dollars reports N million input tokens.
const PRICES: PriceTable = { [MODEL]: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
const micro = (dollars: number): number => Math.round(dollars * 1_000_000);
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOON = "2026-12-10T11:00:00.000Z";
const EARLIER = "2026-12-05T09:00:00.000Z";
const TEXT = "Lunch: 180 g chicken breast";

const answered = (dollars: number): FakeConverseReply => ({
  content: [{ type: "text", text: "Hello." }],
  stopReason: "end_turn",
  usage: { inputTokens: micro(dollars) },
});

interface Seed {
  at: string;
  dollars: number;
}

interface Options {
  seed?: Seed[];
  warned?: string;
  labelDollars?: number;
}

async function setup(now: string, script: readonly FakeConverseTurn[], options: Options = {}) {
  const state = { now: new Date(now) };
  const store = new InMemorySpendStore(ZONE);
  let rowNo = 0;
  const meter = new BackendSpendMeter({
    store,
    prices: PRICES,
    model: MODEL,
    clock: () => state.now,
    newId: () => `row-${++rowNo}`,
  });
  for (const [i, seed] of (options.seed ?? []).entries()) {
    await store.add({
      id: `seed-${i}`,
      recordedAt: new Date(seed.at),
      costMicroUsd: micro(seed.dollars),
      model: MODEL,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
  }
  if (options.warned !== undefined) await store.setWarnedMonth(options.warned);
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const inner = new InMemoryPlanStore(() => `e-${++e}`);
  const fake = createFakeConversation(script, { meter });
  const label = createFakeLabelProvider(
    { name: "Label oats", shop: "Shop A", calories: 100, protein: 1, fat: 1 },
    { meter, usage: { inputTokens: micro(options.labelDollars ?? 0) } },
  );
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const logs: string[] = [];
  const app = buildApp({
    store: products,
    planStore: inner,
    dayCloser: inner,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: conversations,
    labelProvider: label,
    spendMeter: meter,
    assistantLog: (message) => logs.push(message),
  });
  await app.ready();
  const item: NewProduct = { name: "Chicken breast", shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" };
  await products.add(item);
  return { app, store, meter, fake, label, inner, conversations, logs };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text: TEXT } });

/** A label photo through the real route (REQ-029/AC-049 setup step label-call). */
function labelPhoto(c: Ctx) {
  const boundary = "----spend-stop-test";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="label.png"\r\nContent-Type: image/png\r\n\r\n`,
  );
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  return c.app.inject({
    method: "POST",
    url: "/products/label-photo",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([head, Buffer.from(png), Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

const month = (dollars: number): Seed[] => [{ at: EARLIER, dollars }];

describe("the spend stop of sendAssistantMessage", () => {
  // cites: REQ-029/AC-034
  it("refuses at 23:59:59 on the last day of the month with 429 limit_reached and the end date 2027-01-01", async () => {
    const c = await setup("2026-12-31T22:59:59.000Z", [answered(0)], { seed: month(95) });
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ code: "assistant.limit_reached", outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.fake.calls).toHaveLength(0);
    expect(await c.conversations.listDays()).toEqual([]);
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=limit_reached"]);
  });

  it("refuses a later loop turn, answers 429 limit_reached and saves nothing from the message", async () => {
    const logChicken = {
      content: [
        {
          type: "tool_use",
          id: "u1",
          name: "log_entries",
          input: { entries: [{ meal: "lunch", product_id: "p-1", grams: 180 }] },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: micro(5) },
    };
    const c = await setup(NOON, [logChicken, answered(0)], { seed: month(90) });
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.fake.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(95));
    expect((await c.inner.read("2026-12-10", "log")).entries).toHaveLength(0);
    expect(await c.conversations.listDays()).toEqual([]);
  });

  it("records the spend of a failed message, saves nothing and leaves the month unwarned", async () => {
    const unusable: FakeConverseReply = {
      content: [{ type: "text", text: "cut off" }],
      stopReason: "max_tokens",
      usage: { inputTokens: micro(2) },
    };
    const c = await setup(NOON, [unusable], { seed: month(79) });
    const res = await send(c);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(81));
    expect(await c.conversations.listDays()).toEqual([]);
    expect(await c.store.warnedMonth()).toBeNull();
  });
});

describe("the $80 warning of sendAssistantMessage", () => {
  // cites: REQ-029/AC-040
  it("warns at $80.00 and marks the month warned", async () => {
    const c = await setup(NOON, [answered(0)], { seed: month(80) });
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: true });
    expect(await c.store.warnedMonth()).toBe("2026-12");
  });

  // cites: REQ-029/AC-041
  it("does not warn at $79.99 and leaves the month unwarned", async () => {
    const c = await setup(NOON, [answered(0)], { seed: month(79.99) });
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: false });
    expect(await c.store.warnedMonth()).toBeNull();
  });

  // cites: REQ-029/AC-042
  it("does not warn again when the month is already warned", async () => {
    const c = await setup(NOON, [answered(0)], { seed: month(85), warned: "2026-12" });
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: false });
  });

  // cites: REQ-029/AC-044
  it("processes a message at 00:00 on 2027-01-01 after a stop in December and counts from $0.00", async () => {
    const c = await setup("2026-12-31T23:00:00.000Z", [answered(0)], { seed: month(95), warned: "2026-12" });
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: false });
    expect(c.fake.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: REQ-029/AC-045
  it("processes a message at 00:30 Berlin on 2027-01-01 when it is 23:30 UTC, and counts from $0.00", async () => {
    const c = await setup("2026-12-31T23:30:00.000Z", [answered(0)], { seed: month(95) });
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(c.fake.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: REQ-029/AC-046
  it("warns again in a new month that starts unwarned and leaves the 2026-12 flag as it was", async () => {
    const c = await setup("2026-12-31T23:00:00.000Z", [answered(0)], {
      seed: [
        { at: EARLIER, dollars: 85 },
        { at: "2026-12-31T23:00:00.000Z", dollars: 80 },
      ],
      warned: "2026-12",
    });
    expect(await c.meter.warnedFor("2027-01")).toBe(false);
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: true });
    expect(await c.meter.warnedFor("2027-01")).toBe(true);
    expect(await c.meter.warnedFor("2026-12")).toBe(true);
    expect(await c.store.warnedMonth()).toBe("2027-01");
  });

  // cites: REQ-029/AC-049
  it("warns on the next answered reply after a label reading takes the month to $80.50", async () => {
    const c = await setup(NOON, [answered(0)], { seed: month(79.5), labelDollars: 1 });
    await labelPhoto(c);
    expect(c.label.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(80.5));
    expect(await c.store.warnedMonth()).toBeNull();
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: true });
    expect(await c.store.warnedMonth()).toBe("2026-12");
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(80.5));
  });
});
