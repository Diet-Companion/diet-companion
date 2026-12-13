import {
  createFakeCompleter,
  createFakeConversation,
  createFakeLabelProvider,
  createFakeLookupProvider,
  type FakeConverseReply,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { ANY_SHOP } from "../product-lookup.js";
import { InMemoryProductStore } from "../products.js";
import { BackendSpendMeter, type PriceTable } from "../spend/meter.js";
import { InMemorySpendStore } from "../spend/spend-store.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
const MODEL = "test-model";
// One input token costs one micro-dollar at this price, so a call of N dollars reports N million input tokens.
const PRICES: PriceTable = { [MODEL]: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
const micro = (dollars: number): number => Math.round(dollars * 1_000_000);
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOON = "2026-12-10T11:00:00.000Z";
const EARLIER = "2026-12-05T09:00:00.000Z";
const TODAY = "2026-12-10";
const TOMORROW = "2026-12-11";
const TEXT = "Lunch: 180 g chicken breast";
const PEAR = "Made-up pear";

const answered = (dollars: number): FakeConverseReply => ({
  content: [{ type: "text", text: "Hello." }],
  stopReason: "end_turn",
  usage: { inputTokens: micro(dollars) },
});

interface Options {
  /** The 2026-12 'warned' flag is set. */
  warned?: boolean;
  /** What every fake call charges, in dollars. Default 0. */
  callDollars?: number;
}

/** The real meter over the in-memory store, seeded with the month's spend, and every fake behind it. */
async function setup(seedDollars: number, options: Options = {}) {
  const state = { now: new Date(NOON) };
  const store = new InMemorySpendStore(ZONE);
  let rowNo = 0;
  const meter = new BackendSpendMeter({
    store,
    prices: PRICES,
    model: MODEL,
    clock: () => state.now,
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
  if (options.warned) await store.setWarnedMonth("2026-12");
  const callDollars = options.callDollars ?? 0;
  const usage = { inputTokens: micro(callDollars) };
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const targets = new InMemoryTargetStore();
  const chicken = await products.add({
    name: "Chicken breast",
    shop: "Shop A",
    calories: 100,
    protein: 1,
    fat: 1,
    source: "manual",
  });
  const conversation = createFakeConversation([answered(callDollars), answered(callDollars)], { meter });
  const label = createFakeLabelProvider(
    { name: "Label oats", shop: "Shop A", calories: 100, protein: 1, fat: 1 },
    { meter, usage },
  );
  const lookup = createFakeLookupProvider(
    { [PEAR]: { calories: 57, protein: 0.4, fat: 0.2 } },
    { meter, usage },
  );
  const meals = [{ meal: "breakfast", items: [{ product_id: chicken.id, grams: 100 }] }];
  const completer = createFakeCompleter([{ text: JSON.stringify({ meals }) }], { meter, usage });
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: conversation,
    conversationStore: conversations,
    labelProvider: label,
    lookupProvider: lookup,
    completeProvider: completer,
    spendMeter: meter,
  });
  await app.ready();
  await targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
  return { app, meter, products, plans, chicken, conversation, conversations, label, lookup, completer };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text: TEXT } });

const suggest = (c: Ctx) =>
  c.app.inject({ method: "POST", url: "/plan/suggestions/tomorrow", headers: { "x-run-id": "run-1" } });

const lookupPear = (c: Ctx) =>
  c.app.inject({ method: "POST", url: "/products/lookup", headers: { "x-run-id": "run-1" }, payload: { name: PEAR } });

/** A label photo through the real route. */
function labelPhoto(c: Ctx) {
  const boundary = "----spend-stop-features-test";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="label.png"\r\nContent-Type: image/png\r\n\r\n`,
  );
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  return c.app.inject({
    method: "POST",
    url: "/products/label-photo",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-run-id": "run-1" },
    payload: Buffer.concat([head, Buffer.from(png), Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

describe("the spend stop of every feature", () => {
  // cites: REQ-029/AC-020
  it("stops an assistant message at $95.00: no model call, 429 limit_reached with the end date 2027-01-01, nothing saved", async () => {
    const c = await setup(95);
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.conversation.calls).toHaveLength(0);
    expect((await c.plans.read(TODAY, "log")).entries).toHaveLength(0);
    expect((await c.plans.read(TODAY)).entries).toHaveLength(0);
    expect(await c.conversations.listDays()).toEqual([]);
  });

  // cites: REQ-029/AC-021
  it("stops Suggest tomorrow at $95.00 with suggestion.unavailable and no model call", async () => {
    const c = await setup(95);
    const res = await suggest(c);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "suggestion.unavailable" });
    expect(c.completer.calls).toHaveLength(0);
    expect((await c.plans.read(TOMORROW)).entries).toHaveLength(0);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(95));
  });

  // cites: REQ-029/AC-022
  it("stops label reading at $95.00 with recognition.unavailable, no model call and nothing saved", async () => {
    const c = await setup(95);
    const res = await labelPhoto(c);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "recognition.unavailable" });
    expect(c.label.calls).toHaveLength(0);
    expect(await c.products.findSelectable("Label oats", "Shop A")).toBeFalsy();
  });

  // cites: REQ-029/AC-023
  it("stops lookup at $95.00 with lookup.unavailable, no model call and nothing saved", async () => {
    const c = await setup(95);
    const res = await lookupPear(c);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "lookup.unavailable" });
    expect(c.lookup.calls).toHaveLength(0);
    expect(await c.products.findSelectable(PEAR, ANY_SHOP)).toBeFalsy();
  });

  // cites: REQ-029/AC-024
  it("saves a log entry edit through its route with the month at $95.00", async () => {
    const c = await setup(95);
    const added = await c.app.inject({
      method: "POST",
      url: `/days/${TODAY}/log/entries`,
      payload: { meal: "lunch", product_id: c.chicken.id, grams: 100 },
    });
    expect(added.statusCode).toBe(201);
    const entryId = added.json().id as string;
    const edited = await c.app.inject({
      method: "PATCH",
      url: `/days/${TODAY}/log/entries/${entryId}`,
      payload: { grams: 80 },
    });
    expect(edited.statusCode).toBe(200);
    const saved = (await c.plans.read(TODAY, "log")).entries;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.grams).toBe(80);
  });

  // cites: REQ-029/AC-043
  it("processes an assistant message at $94.99 normally with one model call", async () => {
    const c = await setup(94.99, { warned: true });
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered" });
    expect(c.conversation.calls).toHaveLength(1);
  });

  // cites: REQ-029/AC-048
  it("stops the next message after one call takes the month from $90.00 to $97.00, and spend stays $97.00", async () => {
    const c = await setup(90, { warned: true, callDollars: 7 });
    // Named setup step first-call: an assistant message through the real route (its reply is not asserted).
    await send(c);
    expect(c.conversation.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(97));
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.conversation.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(97));
  });

  // cites: REQ-029/AC-050
  it("stops the next message after one lookup takes the month from $94.50 to $95.50, and spend stays $95.50", async () => {
    const c = await setup(94.5, { warned: true, callDollars: 1 });
    // Named setup step lookup-call: a lookup through the real route, answered.
    const looked = await lookupPear(c);
    expect(looked.statusCode).toBe(201);
    expect(c.lookup.calls).toHaveLength(1);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(95.5));
    const res = await send(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.conversation.calls).toHaveLength(0);
    expect(await c.meter.monthTotalMicroUsd()).toBe(micro(95.5));
  });
});
