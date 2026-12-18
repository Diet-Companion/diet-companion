import { createFakeConversation, type FakeConverseReply } from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import type { Meal } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
/** The controlled clock of REQ-028: 2026-12-10 12:00 in the Owner's time zone. */
const TODAY = "2026-12-10";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
});

// Made up, per 100 g. The ids follow this order.
const RICH: NewProduct[] = [
  item("Whey", 380, 86, 6),
  item("Oil", 900, 0, 100),
  item("Sugar", 400, 0, 0),
  item("Chicken", 160, 30, 4),
];
const R = { whey: "p-1", oil: "p-2", sugar: "p-3" };
// The catalog of REQ-028/AC-028: protein can't reach 90 g inside 2200 kcal.
const POOR: NewProduct[] = [item("Cooked rice", 130, 2.7, 0.3), item("Apple", 52, 0.3, 0.2), item("Olive oil", 884, 0, 100)];

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const optionsCall = (): FakeConverseReply => ask(use("o1", "plan_options", {}));

async function setup(catalog: NewProduct[], script: readonly FakeConverseReply[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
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
  for (const product of catalog) await products.add(product);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: createFakeConversation(script),
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function seedLog(c: Ctx, lines: ReadonlyArray<[Meal, string, number]>): Promise<void> {
  for (const [meal, product_id, grams] of lines) {
    await c.plans.mutate(
      TODAY,
      NOON,
      (tx) => tx.add({ meal, product_id, dish_id: null, grams, pieces: null, from_dish_id: null }),
      "log",
    );
  }
}

interface Reply {
  outcome: string;
  saved_entry_ids: string[];
  reason: string | null;
  reason_nutrient: string | null;
  suggestion: string | null;
}

async function send(c: Ctx): Promise<Reply> {
  const res = await c.app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text: "plan today" },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const planEntries = async (c: Ctx) => (await c.plans.read(TODAY, "plan")).entries;

describe("no plan fits: the reply says why", () => {
  // cites: REQ-028/AC-021, R-035
  it("names protein when the logged protein total is at the 130 g maximum", async () => {
    // 151 g whey is 129.86 g protein, which rounds to 130 g (R-012).
    const c = await setup(RICH, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [["breakfast", R.whey, 151]]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("protein");
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: REQ-028/AC-032, R-035
  it("names fat when the logged fat total is 85 g, over the 80 g maximum", async () => {
    const c = await setup(RICH, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [["breakfast", R.oil, 85]]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("fat");
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: REQ-028/AC-033, R-035
  it("names calories when the logged calorie total is at the 2200 maximum", async () => {
    const c = await setup(RICH, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [["breakfast", R.sugar, 550]]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("calories");
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: REQ-028/AC-028
  it("gives protein_minimum_not_reachable and a non-empty suggestion when no product can reach the minimum", async () => {
    const c = await setup(POOR, [optionsCall(), say("Nothing can be planned.")]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("protein_minimum_not_reachable");
    expect(res.reason_nutrient).toBe("protein");
    expect(typeof res.suggestion).toBe("string");
    expect((res.suggestion ?? "").length).toBeGreaterThan(0);
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: REQ-028/AC-028
  it("gives the same reason when the model proposes a plan without asking for the options first", async () => {
    const plan = ask(use("p1", "plan_today", { items: [{ meal: "breakfast", product_id: "p-1", grams: 100 }] }));
    const c = await setup(POOR, [plan, say("Nothing can be planned.")]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("protein_minimum_not_reachable");
    expect(res.suggestion).not.toBeNull();
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: Diet-Companion/diet-companion#527 comment 7842674502
  it("puts calories before protein when both maximums are reached", async () => {
    // 600 g whey: 2280 kcal (over 2200) and 516 g protein (over 130).
    const c = await setup(RICH, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [["breakfast", R.whey, 600]]);

    const res = await send(c);

    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("calories");
  });

  // cites: Diet-Companion/diet-companion#527 comment 7842674502
  it("puts protein before fat when both are reached and calories are not", async () => {
    // 160 g whey: 137.6 g protein; 90 g oil: 90 g fat. Calories stay near 1418, under 2200.
    const c = await setup(RICH, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [
      ["breakfast", R.whey, 160],
      ["brunch", R.oil, 90],
    ]);

    const res = await send(c);

    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("protein");
  });

  // cites: Diet-Companion/diet-companion#527 comment 7842674502
  it("gives a reached maximum before an unreachable protein minimum", async () => {
    // Fat is at 100 g with the poor catalog, whose protein minimum can't be reached either.
    const c = await setup(POOR, [optionsCall(), say("Nothing can be planned.")]);
    await seedLog(c, [["breakfast", "p-3", 100]]);

    const res = await send(c);

    expect(res.reason).toBe("maximum_already_reached");
    expect(res.reason_nutrient).toBe("fat");
    expect(res.suggestion).toBeNull();
  });

  // cites: ADR-049/C-001, ADR-048/C-002
  it("gives no_plan_found with no nutrient when no maximum is reached, protein is reachable and the proposal fits no range", async () => {
    const meals = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"];
    const items = meals.map((meal) => ({ meal, product_id: R.sugar, grams: 10 }));
    const c = await setup(RICH, [ask(use("p1", "plan_today", { items })), say("Nothing can be planned.")]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect(res.reason).toBe("no_plan_found");
    expect(res.reason_nutrient).toBeNull();
    expect(res.suggestion).toBeNull();
    expect(await planEntries(c)).toEqual([]);
  });

  // cites: ADR-048/C-002
  it("leaves reason, reason_nutrient and suggestion null when the outcome is not no_plan_fits", async () => {
    const c = await setup(RICH, [optionsCall(), say("Nothing to say.")]);

    const res = await send(c);

    expect(res.outcome).not.toBe("no_plan_fits");
    expect(res.reason).toBeNull();
    expect(res.reason_nutrient).toBeNull();
    expect(res.suggestion).toBeNull();
  });
});
