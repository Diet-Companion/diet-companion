import {
  createFakeConversation,
  createFakeLookupProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
  type FakeLookupResult,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
const TOMORROW = "2026-12-11";
const item = (name: string, calories: number, protein: number, fat: number, extra: Partial<NewProduct> = {}): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
  ...extra,
});
// Made up, per 100 g. The ids follow this order.
const CATALOG: NewProduct[] = [
  item("Chicken breast", 165, 31, 4),
  item("Cooked rice", 130, 3, 1),
  item("Egg", 140, 12, 10, { piece_weight: 60 }),
  item("Apple", 52, 0.3, 0.2),
  item("Banana", 89, 1, 0.3),
  item("Mixed nuts", 600, 20, 50),
  item("Oats", 370, 13, 7),
  item("Yogurt plain", 60, 4, 3),
  // 150 g of this adds about 1 g protein (REQ-026/AC-019).
  item("Cooked rice", 130, 0.67, 0.3, { shop: "Shop B" }),
  item("Protein base", 400, 100, 1),
];
const P = { chicken: "p-1", rice: "p-2", egg: "p-3", apple: "p-4", banana: "p-5", nuts: "p-6", oats: "p-7", yogurt: "p-8", riceB: "p-9", base: "p-10" };
const NEW_PRODUCT = "p-11";

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const findCall = (query: string, id = `f-${query}`): FakeConverseReply => ask(use(id, "find_products", { query }));
const logCall = (entries: object[], dayOffset?: number): FakeConverseReply =>
  ask(use("l1", "log_entries", dayOffset === undefined ? { entries } : { entries, day_offset: dayOffset }));
const addCall = (name: string, shop: string): FakeConverseReply => ask(use("a1", "add_product_from_lookup", { name, shop }));

const RICE_LINE = "Lunch: Cooked rice, 150 g, 195 kcal, 5 g protein, 2 g fat";
const CHICKEN_LINE = "Lunch: Chicken breast, 180 g, 297 kcal, 56 g protein, 7 g fat";
const RICE_LUNCH = [{ meal: "lunch", product_id: P.rice, grams: 150 }];

async function setup(script: readonly FakeConverseTurn[], lookup: Record<string, FakeLookupResult> = {}) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const dishes = new InMemoryDishStore(() => `d-${++d}`);
  const targets = new InMemoryTargetStore();
  for (const [nutrient, minimum, maximum] of [
    ["calories", 1800, 2200],
    ["protein", 90, 130],
    ["fat", 50, 80],
  ] as const) {
    await targets.save({ nutrient, minimum, maximum, effective_from: "2026-01-01" });
  }
  for (const product of CATALOG) await products.add(product);
  await dishes.add(
    {
      name: "Oat bowl",
      lines: [
        { product_id: P.oats, grams: 50, pieces: null },
        { product_id: P.yogurt, grams: 150, pieces: null },
      ],
    },
    NOW,
  );
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: dishes,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    lookupProvider: createFakeLookupProvider(lookup),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, products, plans, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx, text: string) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const logged = async (c: Ctx, day = TODAY) => (await c.plans.read(day, "log")).entries;
const close = (c: Ctx, day: string) => c.app.inject({ method: "POST", url: `/days/${day}/close` });
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};
const sheetEntries = async (c: Ctx, day: string) => {
  const sheet = await c.app.inject({ method: "GET", url: `/days/${day}/log` });
  const meals = sheet.json().meals as Array<{ entries: Array<{ meal: string; by_assistant?: boolean; product: { name: string } | null }> }>;
  return meals.flatMap((meal) => meal.entries);
};

describe("amounts: counts and vague words", () => {
  // cites: REQ-026/AC-008
  it("saves cooked rice 150 g, saves no nuts and asks one short question about the amount of nuts", async () => {
    const question = "How much mixed nuts did you have, in grams or pieces?";
    const c = await setup([findCall("nuts"), logCall(RICE_LUNCH), say(question)]);
    const res = await send(c, "Lunch: 150 g cooked rice and a handful of nuts");
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([["lunch", P.rice, 150]]);
    const text = res.json().text as string;
    expect(text).toContain(RICE_LINE);
    expect(text).not.toContain("Lunch: Mixed nuts");
    expect(text.endsWith(question)).toBe(true);
  });

  // cites: REQ-026/AC-009, R-003
  it("saves one entry to today's lunch: Egg, 2 pieces, 120 g", async () => {
    const c = await setup([findCall("egg"), logCall([{ meal: "lunch", product_id: P.egg, pieces: 2 }]), say("Saved.")]);
    const res = await send(c, "Lunch: two eggs");
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams, x.pieces])).toEqual([["lunch", P.egg, null, 2]]);
    expect(res.json().text).toContain("Lunch: Egg, 2 pieces (120 g), 168 kcal, 14 g protein, 12 g fat");
  });

  // cites: REQ-026/AC-010, A-091, R-007
  it("saves no apple entry and asks one short question about the amount when apple has no piece weight", async () => {
    const question = "How many grams of apple did you have?";
    const c = await setup([findCall("apple"), logCall([{ meal: "lunch", product_id: P.apple, pieces: 2 }]), say(question)]);
    const res = await send(c, "Lunch: two apples");
    expect(await logged(c)).toEqual([]);
    expect(resultsOf(c, 2)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 2)[0]!.content).toContain("piece_without_weight");
    expect(res.json()).toMatchObject({ outcome: "answered", text: question, saved_entry_ids: [] });
  });

  // cites: REQ-026/AC-020, R-003, A-091
  it("saves no banana entry and asks one short question about the amount when banana has no piece weight", async () => {
    const question = "How many grams of banana did you have?";
    const c = await setup([findCall("banana"), logCall([{ meal: "lunch", product_id: P.banana, pieces: 2 }]), say(question)]);
    const res = await send(c, "Lunch: two bananas");
    expect(await logged(c)).toEqual([]);
    expect(resultsOf(c, 2)[0]!.content).toContain("piece_without_weight");
    expect(res.json()).toMatchObject({ outcome: "answered", text: question });
  });
});

describe("days", () => {
  // cites: REQ-026/AC-012, R-013
  it("saves nothing to a closed yesterday, says the day is closed and points to its log screen", async () => {
    const c = await setup([logCall(RICE_LUNCH, -1), say("I could not log that.")]);
    expect((await close(c, YESTERDAY)).statusCode).toBe(200);
    const before = (await c.app.inject({ method: "GET", url: `/days/${YESTERDAY}/log` })).json();
    const res = await send(c, "Log 150 g cooked rice to yesterday's lunch");
    expect(await logged(c, YESTERDAY)).toEqual([]);
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 1)[0]!.content).toContain("day.closed");
    const text = res.json().text as string;
    expect(text).toContain(`The day ${YESTERDAY} is closed`);
    expect(text).toContain(`log screen for ${YESTERDAY}`);
    expect(res.json()).toMatchObject({ outcome: "answered", saved_entry_ids: [] });
    expect((await c.app.inject({ method: "GET", url: `/days/${YESTERDAY}/log` })).json()).toEqual(before);
  });

  // cites: REQ-026/AC-013, R-013
  it("saves nothing to a today the Owner closed early and says the day is closed", async () => {
    const c = await setup([logCall(RICE_LUNCH), say("I could not log that.")]);
    expect((await close(c, TODAY)).statusCode).toBe(200);
    const res = await send(c, "Lunch: 150 g cooked rice");
    expect(await logged(c)).toEqual([]);
    expect(resultsOf(c, 1)[0]!.content).toContain("day.closed");
    const text = res.json().text as string;
    expect(text).toContain(`The day ${TODAY} is closed`);
    expect(text).toContain(`log screen for ${TODAY}`);
  });

  // cites: REQ-026/AC-014, R-013
  it("saves cooked rice 150 g to yesterday's lunch and replies with yesterday's totals", async () => {
    const c = await setup([logCall(RICE_LUNCH, -1), say("Saved.")]);
    const res = await send(c, "Log 150 g cooked rice to yesterday's lunch");
    expect((await logged(c, YESTERDAY)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([["lunch", P.rice, 150]]);
    expect(await logged(c)).toEqual([]);
    expect(res.json()).toMatchObject({ outcome: "saved", screen_ref: `log:${YESTERDAY}` });
    expect((res.json().text as string).split("\n")).toEqual([
      RICE_LINE,
      "",
      `Totals for ${YESTERDAY}:`,
      "Calories: 195 kcal, target 1800 to 2200 kcal, 1605 kcal below the minimum",
      "Protein: 5 g, target 90 to 130 g, 85 g below the minimum",
      "Fat: 2 g, target 50 to 80 g, 48 g below the minimum",
      "",
      "Saved.",
    ]);
  });

  // cites: REQ-026/AC-015, A-098
  it("saves nothing to tomorrow and says the assistant logs only to today or earlier days", async () => {
    const c = await setup([logCall(RICE_LUNCH, 1), say("I can only log to today or earlier days.")]);
    const res = await send(c, "Log 150 g cooked rice to tomorrow's lunch");
    expect(await logged(c, TOMORROW)).toEqual([]);
    expect(await logged(c)).toEqual([]);
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 1)[0]!.content).toContain("day.future");
    expect(res.json().text).toContain("The assistant logs only to today or earlier days");
    expect(res.json()).toMatchObject({ outcome: "answered", saved_entry_ids: [] });
  });
});

describe("dishes", () => {
  // cites: REQ-026/AC-016, R-007
  it("saves Oats 50 g and Yogurt plain 150 g to today's breakfast, no whole-dish entry, each changeable on its own", async () => {
    const c = await setup([ask(use("d1", "log_dish", { meal: "breakfast", dish_name: "Oat bowl" })), say("Saved your oat bowl.")]);
    const res = await send(c, "Breakfast: my usual oat bowl");
    const entries = await logged(c);
    expect(entries.map((x) => [x.meal, x.product_id, x.grams, x.pieces, x.dish_id, x.from_dish_id])).toEqual([
      ["breakfast", P.oats, 50, null, null, null],
      ["breakfast", P.yogurt, 150, null, null, null],
    ]);
    const text = res.json().text as string;
    expect(text).toContain("Breakfast: Oats, 50 g");
    expect(text).toContain("Breakfast: Yogurt plain, 150 g");
    expect((await sheetEntries(c, TODAY)).map((x) => x.by_assistant)).toEqual([true, true]);
    const changed = await c.app.inject({
      method: "PATCH",
      url: `/days/${TODAY}/log/entries/${entries[0]!.id}`,
      payload: { grams: 60 },
    });
    expect(changed.statusCode).toBe(200);
    expect((await logged(c)).map((x) => x.grams)).toEqual([60, 150]);
  });
});

describe("a product that is not in the catalog", () => {
  const LOOKUP_OK = { Dragonfruit: { calories: 60, protein: 1.2, fat: 0.4 } };

  // cites: REQ-026/AC-017, REQ-031
  it("adds Dragonfruit with the assistant marker, saves two marked entries and asks no question first", async () => {
    const c = await setup(
      [
        findCall("dragonfruit"),
        addCall("Dragonfruit", "Shop Alpha"),
        findCall("dragonfruit", "f2"),
        logCall([
          { meal: "lunch", product_id: P.chicken, grams: 180 },
          { meal: "lunch", product_id: NEW_PRODUCT, grams: 100 },
        ]),
        say("Added Dragonfruit, found online: 60 kcal, 1.2 g protein, 0.4 g fat per 100 g."),
      ],
      LOOKUP_OK,
    );
    const res = await send(c, "Lunch: 180 g chicken breast and 100 g dragonfruit from Shop Alpha");
    const catalog = await c.app.inject({ method: "GET", url: "/products" });
    const added = (catalog.json() as Array<{ name: string; by_assistant?: boolean }>).find((x) => x.name === "Dragonfruit");
    expect(added).toMatchObject({ by_assistant: true });
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([
      ["lunch", P.chicken, 180],
      ["lunch", NEW_PRODUCT, 100],
    ]);
    expect((await sheetEntries(c, TODAY)).map((x) => x.by_assistant)).toEqual([true, true]);
    const text = res.json().text as string;
    expect(text).toContain(CHICKEN_LINE);
    expect(text).toContain("Lunch: Dragonfruit, 100 g, 60 kcal");
    expect(text).toContain("Totals for 2026-12-10:");
    expect(res.json()).toMatchObject({ outcome: "saved" });
    // Four tool turns and one answer: nothing asked before saving.
    expect(c.fake.calls).toHaveLength(5);
  });

  // cites: REQ-026/AC-018, REQ-031
  it("saves chicken breast 180 g, adds no Dragonfruit and asks one short question about its values at 950 kcal", async () => {
    const question = "The lookup found 950 kcal per 100 g for dragonfruit. Which values should I use?";
    const c = await setup(
      [
        findCall("dragonfruit"),
        addCall("Dragonfruit", "Shop Alpha"),
        logCall([{ meal: "lunch", product_id: P.chicken, grams: 180 }]),
        say(question),
      ],
      { Dragonfruit: { calories: 950, protein: 1.2, fat: 0.4 } },
    );
    const res = await send(c, "Lunch: 180 g chicken breast and 100 g dragonfruit from Shop Alpha");
    expect(c.products.list()).toHaveLength(CATALOG.length);
    expect(resultsOf(c, 2)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 2)[0]!.content).toContain("product.implausible");
    expect((await logged(c)).map((x) => [x.meal, x.product_id, x.grams])).toEqual([["lunch", P.chicken, 180]]);
    const text = res.json().text as string;
    expect(text).toContain(CHICKEN_LINE);
    expect(text).not.toContain("Lunch: Dragonfruit");
    expect(text.endsWith(question)).toBe(true);
  });
});

describe("totals over the range", () => {
  // cites: REQ-026/AC-019, R-012, A-113
  it("saves cooked rice 150 g with no confirmation and shows protein at 131 g, 1 g over the maximum", async () => {
    const c = await setup([logCall([{ meal: "lunch", product_id: P.riceB, grams: 150 }]), say("Saved.")]);
    const base = await c.app.inject({
      method: "POST",
      url: `/days/${TODAY}/log/entries`,
      payload: { meal: "breakfast", product_id: P.base, grams: 130 },
    });
    expect(base.statusCode).toBe(201);
    const res = await send(c, "Lunch: 150 g cooked rice");
    expect((await logged(c)).filter((x) => x.meal === "lunch").map((x) => [x.product_id, x.grams])).toEqual([[P.riceB, 150]]);
    expect(res.json().text).toContain("Protein: 131 g, target 90 to 130 g, above the range, 1 g over the maximum");
    expect(res.json()).toMatchObject({ outcome: "saved" });
    expect(c.fake.calls).toHaveLength(2);
  });
});
