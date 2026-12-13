import {
  createFakeConversation,
  createFakeLookupProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
  type FakeLookupResult,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
// The catalog is added in this order, so the ids are fixed. All values are made up, per 100 g.
const CHICKEN = "p-1";
const RICE = "p-2";
const CUCUMBER = "p-3";
const item = (name: string, calories: number, protein: number, fat: number, extra: Partial<NewProduct> = {}): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
  ...extra,
});
const CATALOG: NewProduct[] = [
  item("Chicken breast", 165, 31, 4),
  item("Cooked rice", 130, 3, 1),
  item("Cucumber", 15, 1, 1, { piece_weight: 150 }),
  item("Yogurt plain", 60, 4, 3),
  item("Yogurt vanilla", 80, 4, 3),
];

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const findCall = (query: string): FakeConverseReply => ask(use(`f-${query}`, "find_products", { query }));
const logCall = (entries: object[]): FakeConverseReply => ask(use("l1", "log_entries", { entries }));
const addCall = (name: string, shop: string): FakeConverseReply => ask(use("a1", "add_product_from_lookup", { name, shop }));

const THREE = [
  { meal: "lunch", product_id: CHICKEN, grams: 180 },
  { meal: "lunch", product_id: RICE, grams: 150 },
  { meal: "lunch", product_id: CUCUMBER, pieces: 1 },
];
const CHICKEN_AND_RICE = THREE.slice(0, 2);
const LUNCH_TEXT = "Lunch: 180 g chicken breast, 150 g cooked rice and a cucumber";
// Worked out from the made-up catalog above and the ranges set in setup (R-012).
const CHICKEN_LINE = "Lunch: Chicken breast, 180 g, 297 kcal, 56 g protein, 7 g fat";
const RICE_LINE = "Lunch: Cooked rice, 150 g, 195 kcal, 5 g protein, 2 g fat";
const CUCUMBER_LINE = "Lunch: Cucumber, 1 piece (150 g), 23 kcal, 2 g protein, 2 g fat";
const THREE_TOTALS = [
  "Totals for 2026-12-10:",
  "Calories: 515 kcal, target 1800 to 2200 kcal, 1285 kcal below the minimum",
  "Protein: 62 g, target 90 to 130 g, 28 g below the minimum",
  "Fat: 10 g, target 50 to 80 g, 40 g below the minimum",
];

async function setup(script: readonly FakeConverseTurn[], lookup: Record<string, FakeLookupResult> = {}) {
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const targets = new InMemoryTargetStore();
  for (const [nutrient, minimum, maximum] of [
    ["calories", 1800, 2200],
    ["protein", 90, 130],
    ["fat", 50, 80],
  ] as const) {
    await targets.save({ nutrient, minimum, maximum, effective_from: "2026-01-01" });
  }
  for (const product of CATALOG) await products.add(product);
  const fake = createFakeConversation(script);
  const logs: string[] = [];
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    lookupProvider: createFakeLookupProvider(lookup),
    assistantLog: (message) => logs.push(message),
  });
  await app.ready();
  return { app, products, plans, fake, logs };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx, text: string) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const logged = async (c: Ctx) => (await c.plans.read(TODAY, "log")).entries;
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

describe("logging meals by talking", () => {
  // cites: REQ-026/AC-001
  it("saves chicken breast 180 g, cooked rice 150 g and 1 cucumber (150 g) to today's lunch with no confirmation", async () => {
    const c = await setup([logCall(THREE), say("Saved your lunch.")]);
    const res = await send(c, LUNCH_TEXT);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "saved", screen_ref: `log:${TODAY}` });
    expect(res.json().saved_entry_ids).toHaveLength(3);
    const entries = await logged(c);
    expect(entries.map((x) => [x.meal, x.product_id, x.grams, x.pieces])).toEqual([
      ["lunch", CHICKEN, 180, null],
      ["lunch", RICE, 150, null],
      ["lunch", CUCUMBER, null, 1],
    ]);
    // One tool turn and one answer: nothing asked before saving.
    expect(c.fake.calls).toHaveLength(2);
    expect(resultsOf(c, 1)[0]!.is_error).not.toBe(true);
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=saved"]);
  });

  // cites: REQ-026/AC-002, R-012
  it("replies with one line per saved entry, then the day totals against the ranges, worked out by the server", async () => {
    const c = await setup([logCall(THREE), say("Saved. Total 9999 kcal.")]);
    const res = await send(c, LUNCH_TEXT);
    expect(res.json().text).toBe(
      [CHICKEN_LINE, RICE_LINE, CUCUMBER_LINE, "", ...THREE_TOTALS, "", "Saved. Total 9999 kcal."].join("\n"),
    );
    // The stored reply is the same text.
    const turns = await c.app.inject({ method: "GET", url: `/assistant/conversations/${TODAY}` });
    expect(turns.json().messages[1].text).toBe(res.json().text);
  });

  // cites: REQ-026/AC-003
  it("reads by_assistant true on the three assistant entries and false or absent on the entry logged on a screen", async () => {
    const c = await setup([logCall(THREE), say("Saved your lunch.")]);
    await send(c, LUNCH_TEXT);
    const screen = await c.app.inject({
      method: "POST",
      url: `/days/${TODAY}/log/entries`,
      payload: { meal: "dinner", product_id: RICE, grams: 100 },
    });
    expect(screen.statusCode).toBe(201);
    const sheet = await c.app.inject({ method: "GET", url: `/days/${TODAY}/log` });
    const entries = (
      sheet.json().meals as Array<{ entries: Array<{ meal: string; by_assistant?: boolean; product: { name: string } }> }>
    ).flatMap((meal) => meal.entries);
    expect(entries).toHaveLength(4);
    expect(entries.filter((x) => x.by_assistant === true).map((x) => x.product.name)).toEqual([
      "Chicken breast",
      "Cooked rice",
      "Cucumber",
    ]);
    expect(entries.find((x) => x.meal === "dinner")!.by_assistant ?? false).toBe(false);
  });

  // cites: REQ-026/AC-004
  it("asks which meal and saves nothing when the message names no meal", async () => {
    const question = "Which meal is this: breakfast, brunch, lunch, afternoon snack or dinner?";
    const c = await setup([findCall("chicken"), say(question)]);
    const res = await send(c, "chicken 180 g, rice 150 g");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", text: question, saved_entry_ids: [], screen_ref: null });
    expect(await logged(c)).toEqual([]);
  });

  // cites: REQ-026/AC-005, A-092
  it("saves chicken breast 180 g and cooked rice 150 g together to today's lunch when the Owner answers 'lunch'", async () => {
    const question = "Which meal is this?";
    const c = await setup([say(question), logCall(CHICKEN_AND_RICE), say("Saved.")]);
    await send(c, "chicken 180 g, rice 150 g");
    expect(await logged(c)).toEqual([]);
    const res = await send(c, "lunch");
    // The second message reaches the model with today's conversation (ADR-043/C-002).
    expect(c.fake.calls[1]!.request.messages).toEqual([
      { role: "user", content: "chicken 180 g, rice 150 g" },
      { role: "assistant", content: question },
      { role: "user", content: "lunch" },
    ]);
    expect(res.json()).toMatchObject({ outcome: "saved", reply_number: 2 });
    expect(res.json().saved_entry_ids).toHaveLength(2);
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([
      ["lunch", CHICKEN, 180],
      ["lunch", RICE, 150],
    ]);
    // The reply follows REQ-026/AC-002.
    expect(res.json().text.split("\n")).toEqual([
      CHICKEN_LINE,
      RICE_LINE,
      "",
      "Totals for 2026-12-10:",
      "Calories: 492 kcal, target 1800 to 2200 kcal, 1308 kcal below the minimum",
      "Protein: 60 g, target 90 to 130 g, 30 g below the minimum",
      "Fat: 9 g, target 50 to 80 g, 41 g below the minimum",
      "",
      "Saved.",
    ]);
  });

  // cites: REQ-026/AC-006
  it("saves chicken breast 180 g, saves no yogurt and asks one short question about the yogurt", async () => {
    const question = "Which yogurt did you mean, plain or vanilla?";
    const c = await setup([findCall("yogurt"), logCall([THREE[0]!]), say(question)]);
    const res = await send(c, "Lunch: 180 g chicken breast and 150 g yogurt");
    // The model sees both yogurts in the data block of find_products.
    const found = resultsOf(c, 1)[0]!.content;
    expect(found).toContain("Yogurt plain");
    expect(found).toContain("Yogurt vanilla");
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([["lunch", CHICKEN, 180]]);
    const text = res.json().text as string;
    expect(text).toContain(CHICKEN_LINE);
    expect(text).not.toContain("Lunch: Yogurt");
    expect(text.endsWith(question)).toBe(true);
    expect(res.json()).toMatchObject({ outcome: "saved" });
  });
});

describe("the assistant marker is written only by the assistant", () => {
  // characterization: ADR-034/C-016 and the ticket text are the only sources
  it("an entry added through the log route reads by_assistant false or absent", async () => {
    const c = await setup([]);
    const added = await c.app.inject({
      method: "POST",
      url: `/days/${TODAY}/log/entries`,
      payload: { meal: "lunch", product_id: RICE, grams: 100 },
    });
    expect(added.statusCode).toBe(201);
    expect(added.json().by_assistant ?? false).toBe(false);
    const sheet = await c.app.inject({ method: "GET", url: `/days/${TODAY}/log` });
    const entries = (sheet.json().meals as Array<{ entries: Array<{ by_assistant?: boolean }> }>).flatMap((meal) => meal.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.by_assistant ?? false).toBe(false);
  });
});

describe("the plausibility limits of add_product_from_lookup", () => {
  // cites: REQ-031/AC-013
  it("saves a catalog screen product with 950 kcal, 5 g protein and 5 g fat and asks no plausibility question", async () => {
    const c = await setup([]);
    const res = await c.app.inject({
      method: "POST",
      url: "/products",
      payload: { name: "Product A", shop: "Shop A", calories: 950, protein: 5, fat: 5, source: "manual" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: "Product A", calories: 950, protein: 5, fat: 5 });
    expect(c.fake.calls).toHaveLength(0);
  });

  // cites: REQ-031/AC-014, R-031
  it("saves no product and names 901 kcal per 100 g for 'Corn flakes'", async () => {
    const reply = "Corn flakes has 901 kcal per 100 g, more than the 900 kcal limit. Is that right?";
    const c = await setup([addCall("Corn flakes", "Shop Alpha"), say(reply)], {
      "Corn flakes": { calories: 901, protein: 5, fat: 5 },
    });
    const res = await send(c, "add corn flakes from Shop Alpha to my catalog");
    expect(res.json()).toMatchObject({ outcome: "answered", text: reply });
    expect(c.products.list()).toHaveLength(CATALOG.length);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain('"error":"product.implausible"');
    expect(block.content).toContain('"field":"calories"');
    expect(block.content).toContain('"value":901');
    expect(block.content).toContain('"limit":900');
  });

  // cites: REQ-031/AC-015, R-031
  it("saves no product and names 101 g protein per 100 g for 'Protein powder'", async () => {
    const reply = "Protein powder has 101 g protein per 100 g, more than the 100 g limit. Is that right?";
    const c = await setup([addCall("Protein powder", "Shop Alpha"), say(reply)], {
      "Protein powder": { calories: 400, protein: 101, fat: 2 },
    });
    const res = await send(c, "add protein powder from Shop Alpha to my catalog");
    expect(res.json()).toMatchObject({ outcome: "answered", text: reply });
    expect(c.products.list()).toHaveLength(CATALOG.length);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain('"error":"product.implausible"');
    expect(block.content).toContain('"field":"protein"');
    expect(block.content).toContain('"value":101');
    expect(block.content).toContain('"limit":100');
  });

  // cites: REQ-031/AC-016, R-031
  it("saves no product and names 101 g fat per 100 g for 'Cooking fat'", async () => {
    const reply = "Cooking fat has 101 g fat per 100 g, more than the 100 g limit. Is that right?";
    const c = await setup([addCall("Cooking fat", "Shop Alpha"), say(reply)], {
      "Cooking fat": { calories: 800, protein: 1, fat: 101 },
    });
    const res = await send(c, "add cooking fat from Shop Alpha to my catalog");
    expect(res.json()).toMatchObject({ outcome: "answered", text: reply });
    expect(c.products.list()).toHaveLength(CATALOG.length);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain('"error":"product.implausible"');
    expect(block.content).toContain('"field":"fat"');
    expect(block.content).toContain('"value":101');
    expect(block.content).toContain('"limit":100');
  });
});
