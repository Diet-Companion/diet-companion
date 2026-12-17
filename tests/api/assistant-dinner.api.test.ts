// API tests for the dinner question of the assistant (S-QA-004): REQ-030/AC-007, AC-008, AC-010, AC-011, AC-012, AC-013
// and AC-014 through sendAssistantMessage of IF-001@2.3.0. Every test starts its own API (a range and a closed day are
// seen by every test of an app), builds all its data through the API, and sets the fake model's turns with scriptConverse
// once the products have their ids. Figures are looked for as numbers with their unit, never as sentences or labels.
import { randomUUID } from "node:crypto";
import type { FakeConverseReply } from "@diet-companion/label-reader/testing";
import { afterEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D = "2026-03-10";
const QUESTION = "what could I eat for dinner and still be on target?";
// Breakfast to afternoon snack: 500 g of the base product in all.
const BASE_MEALS: Array<[string, number]> = [
  ["breakfast", 100],
  ["brunch", 100],
  ["lunch", 200],
  ["afternoon_snack", 100],
];

let api: Api | undefined;

afterEach(async () => {
  await api?.close();
  api = undefined;
});

async function start(): Promise<Api> {
  const started = await startApi({ now: () => new Date(`${D}T12:00:00.000Z`), converse: [] });
  api = started;
  await started.login();
  return started;
}

async function product(a: Api, label: string, values: Record<string, unknown>): Promise<{ id: string; name: string }> {
  const name = `${label} ${randomUUID().slice(0, 8)}`;
  const res = await a.request("POST", "/products", newProduct({ name, ...values }));
  expect(res.statusCode).toBe(201);
  return { id: res.json().id as string, name };
}

async function setRange(a: Api, nutrient: string, minimum: number, maximum: number): Promise<void> {
  const res = await a.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

async function setAllRanges(a: Api): Promise<void> {
  await setRange(a, "calories", 1800, 2200);
  await setRange(a, "protein", 140, 180);
  await setRange(a, "fat", 60, 100);
}

async function logEntry(a: Api, meal: string, productId: string, grams: number): Promise<void> {
  const res = await a.request("POST", `/days/${D}/log/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

async function logBase(a: Api, productId: string): Promise<void> {
  for (const [meal, grams] of BASE_MEALS) await logEntry(a, meal, productId, grams);
}

async function planEntry(a: Api, meal: string, productId: string, grams: number): Promise<void> {
  const res = await a.request("POST", `/days/${D}/plan/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

// Today's log and plan as the API shows them.
async function snapshot(a: Api): Promise<{ log: any; plan: any }> {
  const log = await a.request("GET", `/days/${D}/log`);
  expect(log.statusCode).toBe(200);
  const plan = await a.request("GET", `/days/${D}/plan`);
  expect(plan.statusCode).toBe(200);
  return { log: log.json(), plan: plan.json() };
}

function say(text: string): FakeConverseReply {
  return { content: [{ type: "text", text }], stopReason: "end_turn" };
}

// The model proposes one dinner of one product in whole grams.
function propose(callId: string, productId: string, grams: number): FakeConverseReply {
  const block: Record<string, unknown> = {
    type: "tool_use",
    id: callId,
    name: "suggest_dinner",
    input: { items: [{ product_id: productId, grams }] },
  };
  return { content: [block], stopReason: "tool_use" };
}

async function askDinner(a: Api): Promise<any> {
  const res = await a.request("POST", "/assistant/messages", { text: QUESTION });
  expect(res.statusCode).toBe(200);
  return res.json();
}

// A number with its unit, not part of a longer number.
function has(text: string, n: number, unit: string): boolean {
  return new RegExp(`(?<![0-9.])${n} ${unit}(?![a-z0-9])`).test(text);
}

async function expectAnsweredAndUnchanged(a: Api, reply: any, before: { log: any; plan: any }): Promise<void> {
  expect(reply.outcome).toBe("answered");
  expect(reply.saved_entry_ids).toEqual([]);
  expect(await snapshot(a)).toEqual(before);
}

describe("the dinner question", () => {
  // cites: REQ-030/AC-007, R-012, IF-001@2.3.0#sendAssistantMessage
  it("suggests the closer of two dinners that miss the protein minimum, with its amount and protein 12 g under it", async () => {
    const a = await start();
    await setAllRanges(a);
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const closer = await product(a, "Lentil stew", { calories: 300, protein: 20, fat: 8 });
    const farther = await product(a, "Rice cake", { calories: 400, protein: 5, fat: 20 });
    a.scriptConverse([propose("d1", closer.id, 265), propose("d2", farther.id, 400), say("Here is my pick.")]);
    const before = await snapshot(a);
    const reply = await askDinner(a);
    expect(reply.text).toContain(closer.name);
    expect(has(reply.text, 265, "g")).toBe(true);
    expect(has(reply.text, 12, "g")).toBe(true);
    expect(reply.text).not.toContain(farther.name);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-008, R-012, IF-001@2.3.0#sendAssistantMessage
  it("suggests the dinner that keeps all three ranges, not the one that leaves a range", async () => {
    const a = await start();
    await setAllRanges(a);
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const leaves = await product(a, "Bean salad", { calories: 500, protein: 10, fat: 5 });
    const keeps = await product(a, "Tofu bowl", { calories: 250, protein: 20, fat: 5 });
    a.scriptConverse([propose("d1", leaves.id, 150), propose("d2", keeps.id, 340), say("Here is my pick.")]);
    const before = await snapshot(a);
    const reply = await askDinner(a);
    expect(reply.text).toContain(keeps.name);
    expect(has(reply.text, 340, "g")).toBe(true);
    expect(reply.text).not.toContain(leaves.name);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-010, IF-001@2.3.0#sendAssistantMessage
  it("names no product when no range is set, although the model proposes a dinner", async () => {
    const a = await start();
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const proposed = await product(a, "Tofu bowl", { calories: 250, protein: 20, fat: 5 });
    a.scriptConverse([propose("d1", proposed.id, 300), say("Here is my pick.")]);
    const before = await snapshot(a);
    const reply = await askDinner(a);
    expect(reply.text).not.toContain(proposed.name);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-011, R-013, R-012, IF-001@2.3.0#sendAssistantMessage
  it("still suggests a dinner inside the ranges when today is closed, and leaves the day's totals and result as they were", async () => {
    const a = await start();
    await setAllRanges(a);
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const closed = await a.request("POST", `/days/${D}/close`);
    expect(closed.statusCode).toBe(200);
    const dinner = await product(a, "Tofu bowl", { calories: 250, protein: 20, fat: 5 });
    a.scriptConverse([propose("d1", dinner.id, 340), say("Here is my pick.")]);
    const before = await snapshot(a);
    expect(before.log.closed).toBe(true);
    const reply = await askDinner(a);
    expect(reply.text).toContain(dinner.name);
    expect(has(reply.text, 340, "g")).toBe(true);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-012, R-012, IF-001@2.3.0#sendAssistantMessage, IF-001@2.3.0#getDayLog
  it("counts the logged dinner entry and not the planned one in the totals with the suggestion", async () => {
    const a = await start();
    await setAllRanges(a);
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const logged = await product(a, "Egg wrap", { calories: 200, protein: 10, fat: 4 });
    await logEntry(a, "dinner", logged.id, 100);
    const planned = await product(a, "Cheese pie", { calories: 600, protein: 5, fat: 10 });
    await planEntry(a, "dinner", planned.id, 100);
    const addition = await product(a, "Tofu bowl", { calories: 280, protein: 28, fat: 8 });
    a.scriptConverse([propose("d1", addition.id, 250), say("Here is my pick.")]);
    const before = await snapshot(a);
    const calories = (before.log.result.nutrients as any[]).find((n) => n.nutrient === "calories");
    expect(calories.total).toBe(1450);
    const reply = await askDinner(a);
    expect(reply.text).toContain(addition.name);
    expect(has(reply.text, 250, "g")).toBe(true);
    expect(has(reply.text, 2150, "kcal")).toBe(true);
    expect(has(reply.text, 155, "g")).toBe(true);
    expect(has(reply.text, 74, "g")).toBe(true);
    expect(has(reply.text, 2750, "kcal")).toBe(false);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-013, R-012, IF-001@2.3.0#sendAssistantMessage
  it("suggests the dinner that brings protein inside its range when only a protein range is set", async () => {
    const a = await start();
    await setRange(a, "protein", 90, 130);
    const base = await product(a, "Base", { calories: 250, protein: 15, fat: 10 });
    await logBase(a, base.id);
    const outside = await product(a, "Fruit plate", { calories: 60, protein: 10, fat: 1 });
    const inside = await product(a, "Tofu bowl", { calories: 130, protein: 15, fat: 7 });
    a.scriptConverse([propose("d1", outside.id, 100), propose("d2", inside.id, 220), say("Here is my pick.")]);
    const before = await snapshot(a);
    const reply = await askDinner(a);
    expect(reply.text).toContain(inside.name);
    expect(has(reply.text, 220, "g")).toBe(true);
    expect(has(reply.text, 108, "g")).toBe(true);
    expect(reply.text).not.toContain(outside.name);
    await expectAnsweredAndUnchanged(a, reply, before);
  });

  // cites: REQ-030/AC-014, R-012, IF-001@2.3.0#sendAssistantMessage
  it("suggests the closer dinner when fat is already over the maximum, with how many g over it the day is", async () => {
    const a = await start();
    await setRange(a, "fat", 50, 80);
    const base = await product(a, "Fatty base", { calories: 200, protein: 10, fat: 17 });
    await logBase(a, base.id);
    const farther = await product(a, "Cream pasta", { calories: 400, protein: 30, fat: 10 });
    const closer = await product(a, "Steamed fish", { calories: 120, protein: 20, fat: 1 });
    a.scriptConverse([propose("d1", farther.id, 200), propose("d2", closer.id, 200), say("Here is my pick.")]);
    const before = await snapshot(a);
    const reply = await askDinner(a);
    expect(reply.text).toContain(closer.name);
    expect(has(reply.text, 200, "g")).toBe(true);
    expect(has(reply.text, 7, "g")).toBe(true);
    expect(reply.text).not.toContain(farther.name);
    await expectAnsweredAndUnchanged(a, reply, before);
  });
});
