import {
  createFakeConversation,
  createFakeLabelProvider,
  type FakeConverseReply,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore } from "../products.js";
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

/** The app over the real meter and an in-memory store seeded with one row of the month and a call price. */
async function setup(seedDollars: number, callDollars: number) {
  const store = new InMemorySpendStore(ZONE);
  let rowNo = 0;
  const meter = new BackendSpendMeter({
    store,
    prices: PRICES,
    model: MODEL,
    clock: () => new Date(NOON),
    newId: () => `row-${++rowNo}`,
  });
  await store.add({
    id: "seed-0",
    recordedAt: new Date(EARLIER),
    costMicroUsd: micro(seedDollars),
    model: MODEL,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  });
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const inner = new InMemoryPlanStore(() => `e-${++e}`);
  // A single scripted reply: a second model call would find the script used up and show in fake.calls.
  const fake = createFakeConversation([answered(callDollars)], { meter });
  const label = createFakeLabelProvider(
    { name: "Label oats", shop: "Shop A", calories: 100, protein: 1, fat: 1 },
    { meter, usage: { inputTokens: 0 } },
  );
  const app = buildApp({
    store: products,
    planStore: inner,
    dayCloser: inner,
    isOwner: () => true,
    clock: () => new Date(NOON),
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    labelProvider: label,
    spendMeter: meter,
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, store, meter, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text: TEXT } });

describe("the $80 warning on the reply whose own call crosses the line", () => {
  // cites: REQ-029/AC-051
  it("warns on the reply of a $2.00 call that takes $79.00 to $81.00 and marks the month warned", async () => {
    const c = await setup(79, 2);
    expect(await c.store.warnedMonth()).toBeNull();
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: true });
    expect(await c.store.warnedMonth()).toBe("2026-12");
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(81));
  });

  // cites: REQ-029/AC-052
  it("warns on the reply of a $17.00 call that takes $79.00 past $80 and $95 to $96.00", async () => {
    const c = await setup(79, 17);
    expect(await c.store.warnedMonth()).toBeNull();
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", spend_warning: true });
    expect(await c.store.warnedMonth()).toBe("2026-12");
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(96));
  });

  // cites: REQ-029/AC-053
  it("stops the next message after the big call: no further call, limit_reached, end date 2027-01-01, spend stays $96.00", async () => {
    const c = await setup(79, 17);
    const bigCall = await send(c);
    expect(bigCall.statusCode).toBe(200);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(96));
    expect(await c.store.warnedMonth()).toBe("2026-12");
    expect(c.fake.calls).toHaveLength(1);
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.fake.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(96));
  });
});
