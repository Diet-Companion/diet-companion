import {
  createFakeCompleter,
  createFakeConversation,
  createFakeLabelProvider,
  createFakeLookupProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { ConfigError } from "../server-config.js";
import { AppSpendMeter } from "./meter.js";
import { monthWindow } from "./month.js";
import { loadModelPrices, parseModelPrices } from "./prices.js";
import { InMemorySpendStore } from "./store.js";

const ZONE = "Europe/Berlin";
const MODEL = "fake-model";
// One input token costs one micro-dollar, so a usage of N input tokens is a cost of N micro-dollars.
const PRICES = { [MODEL]: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usd = (amount: number): number => Math.round(amount * 1_000_000);
const answer: FakeConverseReply = { content: [{ type: "text", text: "Noted." }], stopReason: "end_turn" };
// 12:00 in Berlin on 2026-12-10.
const NOON = "2026-12-10T11:00:00.000Z";
const LABEL = { name: "Made-up product", shop: "Shop A", calories: 100, protein: 1, fat: 1 };

interface Options {
  now?: string;
  script?: readonly FakeConverseTurn[];
  /** Dollars every assistant call charges. */
  charge?: number;
  /** Dollars every label reading call charges. */
  labelCharge?: number;
}

function setup(options: Options = {}) {
  let n = 0;
  const state = { now: new Date(options.now ?? NOON) };
  const store = new InMemorySpendStore();
  const spend = new AppSpendMeter({ store, prices: PRICES, clock: () => state.now, ownerZone: ZONE, newId: () => `s-${++n}` });
  const fake = createFakeConversation(options.script ?? [answer, answer], {
    meter: spend,
    usage: { inputTokens: usd(options.charge ?? 0) },
  });
  const label = createFakeLabelProvider(LABEL, { meter: spend, usage: { inputTokens: usd(options.labelCharge ?? 0) } });
  const plans = new InMemoryPlanStore(() => `e-${++n}`);
  const app = buildApp({
    store: new InMemoryProductStore(() => `p-${++n}`),
    planStore: plans,
    dayCloser: plans,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    labelProvider: label,
    spendMeter: spend,
  });
  return { app, state, store, spend, fake, plans };
}

type Ctx = ReturnType<typeof setup>;

/** Seeds one model_spend row of `amount` dollars. The default time is inside December 2026 in Berlin. */
const seed = (store: InMemorySpendStore, amount: number, at = "2026-12-05T10:00:00.000Z", id = `seed-${at}`) =>
  store.add({
    id,
    recordedAt: new Date(at),
    costMicroUsd: usd(amount),
    usage: { model: MODEL, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  });

async function send(ctx: Ctx) {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text: "Lunch: 180 g chicken breast" },
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

async function total(ctx: Ctx): Promise<number> {
  const w = monthWindow(ctx.state.now, ZONE);
  return ctx.store.total(w.from, w.to);
}

/** How many days the conversation store holds: a refused or failed message stores none. */
async function stored(ctx: Ctx): Promise<number> {
  const res = await ctx.app.inject({ method: "GET", url: "/assistant/conversations" });
  return (res.json() as { items: unknown[] }).items.length;
}

async function uploadLabel(ctx: Ctx) {
  const boundary = "----testboundary";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="label.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`;
  return ctx.app.inject({
    method: "POST",
    url: "/products/label-photo",
    payload: Buffer.from(`${head}synthetic-label-bytes\r\n--${boundary}--\r\n`),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
}

describe("the spend stop", () => {
  // cites: REQ-029/AC-034
  it("refuses at $95.00 on the last second of the month, with no model call and the end date", async () => {
    const c = setup({ now: "2026-12-31T22:59:59.000Z" });
    await seed(c.store, 95);
    const r = await send(c);
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ code: "assistant.limit_reached", outcome: "limit_reached", end_date: "2027-01-01" });
    expect(c.fake.calls).toHaveLength(0);
    expect(await stored(c)).toBe(0);
    expect((await c.plans.read("2026-12-31", "log")).entries).toHaveLength(0);
  });

  // cites: REQ-029/AC-044
  it("counts a new month from $0.00 at 00:00 on the 1st in the setting's zone", async () => {
    const c = setup({ now: "2026-12-31T23:00:00.000Z" });
    await seed(c.store, 95);
    c.store.seedWarnedMonth("2026-12");
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(c.fake.calls).toHaveLength(1);
    expect(await total(c)).toBe(0);
  });

  // cites: REQ-029/AC-045
  it("counts January from $0.00 at 00:30 on 2027-01-01 in Europe/Berlin", async () => {
    const c = setup({ now: "2026-12-31T23:30:00.000Z" });
    await seed(c.store, 95);
    c.store.seedWarnedMonth("2026-12");
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(c.fake.calls).toHaveLength(1);
    expect(await total(c)).toBe(0);
  });
});

describe("the spend warning", () => {
  // cites: REQ-029/AC-040
  it("warns once when the month's spend is $80.00 and sets the warned month", async () => {
    const c = setup();
    await seed(c.store, 80);
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(r.body.spend_warning).toBe(true);
    expect(await c.store.warnedMonth()).toBe("2026-12");
  });

  // cites: REQ-029/AC-041
  it("does not warn at $79.99 and leaves the warned month unset", async () => {
    const c = setup();
    await seed(c.store, 79.99);
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(r.body.spend_warning).toBe(false);
    expect(await c.store.warnedMonth()).toBeNull();
  });

  // cites: REQ-029/AC-042
  it("does not warn again in a month that is already warned", async () => {
    const c = setup();
    await seed(c.store, 85);
    c.store.seedWarnedMonth("2026-12");
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(r.body.spend_warning).toBe(false);
  });

  // cites: REQ-029/AC-046
  it("warns again in January and sets the January month; December counts as warned", async () => {
    const c = setup({ now: "2026-12-31T23:00:00.000Z" });
    await seed(c.store, 85);
    c.store.seedWarnedMonth("2026-12");
    await seed(c.store, 80, "2026-12-31T23:00:00.000Z", "seed-january");
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(r.body.spend_warning).toBe(true);
    const warned = await c.store.warnedMonth();
    expect(warned).toBe("2027-01");
    expect(warned! >= "2026-12").toBe(true);
  });

  // cites: REQ-029/AC-049
  it("warns on the next answered reply after a label reading crossed $80, without adding cost", async () => {
    const c = setup({ labelCharge: 1 });
    await seed(c.store, 79.5);
    expect((await uploadLabel(c)).statusCode).toBe(201);
    expect(await total(c)).toBe(usd(80.5));
    expect(await c.store.warnedMonth()).toBeNull();
    const r = await send(c);
    expect(r.status).toBe(200);
    expect(r.body.spend_warning).toBe(true);
    expect(await c.store.warnedMonth()).toBe("2026-12");
    expect(await total(c)).toBe(usd(80.5));
  });
});

describe("recording spend", () => {
  // cites: ADR-035/C-021, ADR-035/C-023
  it("records a failed message's spend and saves nothing else", async () => {
    const c = setup({ script: [{ code: "provider.malformed", usage: { inputTokens: usd(3) } }] });
    await seed(c.store, 10);
    const r = await send(c);
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await total(c)).toBe(usd(13));
    expect(await stored(c)).toBe(0);
    expect((await c.plans.read("2026-12-10", "log")).entries).toHaveLength(0);
  });

  // cites: ADR-035/C-021
  it("adds one row with the set cost for each of the label, lookup, complete and converse fakes", async () => {
    let n = 0;
    const store = new InMemorySpendStore();
    const spend = new AppSpendMeter({ store, prices: PRICES, clock: () => new Date(NOON), ownerZone: ZONE, newId: () => `s-${++n}` });
    const options = { meter: spend, usage: { inputTokens: usd(2) } };
    await createFakeConversation([answer], options).converse({ system: "s", tools: [], messages: [] }, "run-1", 1000);
    await createFakeCompleter([{ text: "{}" }], options).complete("i", "p", "run-1", 1000);
    await createFakeLookupProvider({}, options).lookupProduct("Made-up product", "run-1");
    await createFakeLabelProvider({}, options).readLabel(new Uint8Array(4), "run-1");
    expect(store.rows.map((r) => r.costMicroUsd)).toEqual([usd(2), usd(2), usd(2), usd(2)]);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-03-31 23:30 UTC in April for Europe/Berlin", async () => {
    const store = new InMemorySpendStore();
    await seed(store, 5, "2026-03-31T23:30:00.000Z");
    const april = monthWindow(new Date("2026-04-15T10:00:00.000Z"), ZONE);
    const march = monthWindow(new Date("2026-03-15T10:00:00.000Z"), ZONE);
    expect(await store.total(april.from, april.to)).toBe(usd(5));
    expect(await store.total(march.from, march.to)).toBe(0);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-10-31 23:30 UTC in November for Europe/Berlin", async () => {
    const store = new InMemorySpendStore();
    await seed(store, 5, "2026-10-31T23:30:00.000Z");
    const november = monthWindow(new Date("2026-11-15T10:00:00.000Z"), ZONE);
    const october = monthWindow(new Date("2026-10-15T10:00:00.000Z"), ZONE);
    expect(await store.total(november.from, november.to)).toBe(usd(5));
    expect(await store.total(october.from, october.to)).toBe(0);
  });
});

describe("the price table in configuration", () => {
  const KEY = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: "test-model" };
  const VALID = JSON.stringify({ "test-model": { input: 3, output: 15, cache_read: 1, cache_write: 4 } });

  // cites: ADR-035/C-025
  it("fails start-up naming only the variable when MODEL_PRICES is missing and a key is set", () => {
    expect(() => loadModelPrices(KEY)).toThrow(ConfigError);
    expect(() => loadModelPrices(KEY)).toThrow("MODEL_PRICES");
  });

  // cites: ADR-035/C-025
  it("fails start-up naming only the variable when MODEL_PRICES is invalid, without echoing it", () => {
    for (const bad of ["not-json-text", "[]", "{}", '{"test-model":{"input":-1,"output":1,"cache_read":1,"cache_write":1}}']) {
      let message = "";
      try {
        loadModelPrices({ ...KEY, MODEL_PRICES: bad });
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message).toContain("MODEL_PRICES");
      expect(message).not.toContain(bad);
    }
  });

  // cites: ADR-035/C-025
  it("fails start-up when the configured model is missing from the table", () => {
    expect(() => loadModelPrices({ ...KEY, ANTHROPIC_MODEL: "other-model", MODEL_PRICES: VALID })).toThrow(ConfigError);
  });

  // cites: ADR-035/C-025
  it("reads a valid table, and reads nothing without a key", () => {
    expect(loadModelPrices({ ...KEY, MODEL_PRICES: VALID })).toEqual({
      "test-model": { input: 3, output: 15, cacheRead: 1, cacheWrite: 4 },
    });
    expect(loadModelPrices({})).toEqual({});
    expect(parseModelPrices(VALID)["test-model"]?.cacheWrite).toBe(4);
  });
});
