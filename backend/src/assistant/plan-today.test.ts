import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import type { EntryKind, Meal } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
/** The controlled clock of REQ-028: 2026-12-10 12:00 in the Owner's time zone (noon in Berlin, UTC+1). */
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
const CATALOG: NewProduct[] = [
  item("Rice", 130, 3, 1),
  item("Chicken", 160, 30, 4),
  item("Nut mix", 600, 20, 50),
  item("Whey", 380, 86, 6),
  item("Honey", 300, 0, 0),
  item("Olive oil", 900, 0, 100),
];
const P = { rice: "p-1", chicken: "p-2", nuts: "p-3", whey: "p-4", honey: "p-5", oil: "p-6" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const optionsCall = (): FakeConverseReply => ask(use("o1", "plan_options", {}));
const planCall = (items: unknown, id = "p1"): FakeConverseReply => ask(use(id, "plan_today", { items }));
const WORDS = "Here is your plan.";

interface Line {
  meal: Meal;
  product_id: string;
  grams: number;
}
const line = (meal: Meal, product_id: string, grams: number): Line => ({ meal, product_id, grams });

// Whole day, made up from the catalog: 700 g rice, 250 g chicken and 100 g nut mix = 1910 kcal, 116 g protein, 67 g fat,
// inside calories 1800 to 2200, protein 90 to 130 g, fat 50 to 80 g.
const BREAKFAST = line("breakfast", P.rice, 200);
const BRUNCH = line("brunch", P.nuts, 50);
const LUNCH = [line("lunch", P.chicken, 150), line("lunch", P.rice, 250)];
const SNACK = line("afternoon_snack", P.nuts, 50);
const DINNER = [line("dinner", P.chicken, 100), line("dinner", P.rice, 250)];
const FULL_DAY = [BREAKFAST, BRUNCH, ...LUNCH, SNACK, ...DINNER];

async function setup(script: readonly FakeConverseTurn[]) {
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
  for (const product of CATALOG) await products.add(product);
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

/** Seeds entries of today directly in the store, as the screens would have saved them. */
async function seed(c: Ctx, kind: EntryKind, lines: readonly Line[]): Promise<void> {
  for (const l of lines) {
    await c.plans.mutate(
      TODAY,
      NOON,
      (tx) => tx.add({ meal: l.meal, product_id: l.product_id, dish_id: null, grams: l.grams, pieces: null, from_dish_id: null }),
      kind,
    );
  }
}

interface Reply {
  outcome: string;
  text: string;
  screen_ref: string | null;
  saved_entry_ids: string[];
  changed_entry_id: string | null;
  totals: { nutrients: Array<{ nutrient: string; total: number; minimum: number; maximum: number }> } | null;
}

async function send(c: Ctx, text = "plan today"): Promise<Reply> {
  const res = await c.app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const stored = async (c: Ctx) => ({ log: await c.plans.read(TODAY, "log"), plan: await c.plans.read(TODAY, "plan") });
/** The tool results the model got in the request of one provider call. */
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};
const mealsOf = (entries: ReadonlyArray<{ meal: string }>): string[] => [...new Set(entries.map((entry) => entry.meal))];

/** The three totals of a reply are inside the ranges of the ACs (calories 1800 to 2200, protein 90 to 130, fat 50 to 80). */
function expectInsideRanges(res: Reply): void {
  const nutrients = res.totals?.nutrients ?? [];
  expect(nutrients.map((n) => n.nutrient).sort()).toEqual(["calories", "fat", "protein"]);
  for (const n of nutrients) {
    expect(n.total).toBeGreaterThanOrEqual(n.minimum);
    expect(n.total).toBeLessThanOrEqual(n.maximum);
  }
}

describe("plan today by talking", () => {
  // cites: REQ-028/AC-022
  it("saves planned entries in all five meals, inside the ranges, and says planned", async () => {
    const c = await setup([optionsCall(), planCall(FULL_DAY), say(WORDS)]);
    const res = await send(c);

    expect(res.outcome).toBe("planned");
    const { log, plan } = await stored(c);
    expect(log.entries).toEqual([]);
    expect(mealsOf(plan.entries).sort()).toEqual(["afternoon_snack", "breakfast", "brunch", "dinner", "lunch"]);
    expect(plan.entries).toHaveLength(FULL_DAY.length);
    expect([...res.saved_entry_ids].sort()).toEqual(plan.entries.map((entry) => entry.id).sort());
    expect(res.screen_ref).toBe(`plan:${TODAY}`);
    expectInsideRanges(res);
    // The reply lists the planned entries and the totals against the ranges.
    expect(res.text).toContain("Lunch: Chicken, 150 g, 240 kcal, 45 g protein, 6 g fat");
    expect(res.text).toContain("Calories: 1910 kcal, target 1800 to 2200 kcal, within the range");
  });

  // cites: REQ-028/AC-024
  it("plans only the meals that are not logged and leaves the logged entries alone", async () => {
    const c = await setup([optionsCall(), planCall([...LUNCH, SNACK, ...DINNER]), say(WORDS)]);
    await seed(c, "log", [BREAKFAST, BRUNCH]);
    const before = await stored(c);

    const res = await send(c);

    expect(res.outcome).toBe("planned");
    const after = await stored(c);
    expect(mealsOf(after.plan.entries).sort()).toEqual(["afternoon_snack", "dinner", "lunch"]);
    expect(after.log.entries).toEqual(before.log.entries);
    // Logged totals plus planned totals are inside the ranges.
    expectInsideRanges(res);
  });

  // cites: REQ-028/AC-025
  it("keeps the dinner that is already planned and plans the other four meals", async () => {
    const c = await setup([optionsCall(), planCall([BREAKFAST, BRUNCH, ...LUNCH, SNACK]), say(WORDS)]);
    await seed(c, "plan", DINNER);
    const before = (await stored(c)).plan.entries;

    const res = await send(c);

    expect(res.outcome).toBe("planned");
    const after = (await stored(c)).plan.entries;
    expect(after.filter((entry) => entry.meal === "dinner")).toEqual(before);
    expect(mealsOf(after).sort()).toEqual(["afternoon_snack", "breakfast", "brunch", "dinner", "lunch"]);
    expect(res.saved_entry_ids).toHaveLength(5);
  });

  // cites: REQ-028/AC-017
  it("changes nothing and says nothing is left to plan when every meal is logged or planned", async () => {
    const c = await setup([optionsCall(), say("Nothing to plan.")]);
    await seed(c, "log", [BREAKFAST, BRUNCH]);
    await seed(c, "plan", [...LUNCH, SNACK, ...DINNER]);
    const before = await stored(c);

    const res = await send(c);

    expect(res.outcome).toBe("nothing_left_to_plan");
    expect(res.saved_entry_ids).toEqual([]);
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-028/AC-017
  it("saves nothing either when the model proposes a plan although every meal is taken", async () => {
    const c = await setup([planCall(FULL_DAY), say("Nothing to plan.")]);
    await seed(c, "log", [BREAKFAST, BRUNCH, ...LUNCH, SNACK, ...DINNER]);
    const before = await stored(c);

    const res = await send(c);

    expect(res.outcome).toBe("nothing_left_to_plan");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-028/AC-031, R-035, R-012
  it("still plans when the logged protein is 129 g against a 130 g maximum, and keeps the protein at most 130 g", async () => {
    // Logged: 150 g whey (570 kcal, 129 g protein, 9 g fat) and 50 g honey (150 kcal). Planned: oil and honey, no protein.
    const planned = [
      line("lunch", P.oil, 30),
      line("lunch", P.honey, 100),
      line("afternoon_snack", P.honey, 100),
      line("dinner", P.oil, 30),
      line("dinner", P.honey, 100),
    ];
    const c = await setup([optionsCall(), planCall(planned), say(WORDS)]);
    await seed(c, "log", [line("breakfast", P.whey, 150), line("brunch", P.honey, 50)]);

    const res = await send(c);

    expect(res.outcome).toBe("planned");
    expect(mealsOf((await stored(c)).plan.entries).sort()).toEqual(["afternoon_snack", "dinner", "lunch"]);
    const protein = res.totals!.nutrients.find((n) => n.nutrient === "protein")!;
    expect(protein.total).toBeLessThanOrEqual(130);
    expectInsideRanges(res);
  });

  // cites: R-035
  it("saves no plan entry when the logged protein reaches the 130 g maximum", async () => {
    // 151 g whey is 129.86 g protein, which rounds to 130 g: the maximum is reached (R-012 rounding).
    const c = await setup([optionsCall(), planCall([...LUNCH, SNACK, ...DINNER]), say("Nothing can be planned.")]);
    await seed(c, "log", [line("breakfast", P.whey, 151), line("brunch", P.honey, 50)]);

    const res = await send(c);

    expect(res.outcome).toBe("no_plan_fits");
    expect((await stored(c)).plan.entries).toEqual([]);
    expect(res.saved_entry_ids).toEqual([]);
  });

  // cites: R-012
  it("saves nothing for a plan that leaves protein above its maximum and saves the next one that fits", async () => {
    // The first plan adds 100 g rice: 129 + 3 = 132 g protein, 2 g over the 130 g maximum.
    const over = [
      line("lunch", P.oil, 30),
      line("lunch", P.rice, 100),
      line("afternoon_snack", P.honey, 100),
      line("dinner", P.oil, 30),
      line("dinner", P.honey, 100),
    ];
    const fits = [
      line("lunch", P.oil, 30),
      line("lunch", P.honey, 100),
      line("afternoon_snack", P.honey, 100),
      line("dinner", P.oil, 30),
      line("dinner", P.honey, 100),
    ];
    const c = await setup([optionsCall(), planCall(over, "p1"), planCall(fits, "p2"), say(WORDS)]);
    await seed(c, "log", [line("breakfast", P.whey, 150), line("brunch", P.honey, 50)]);

    const res = await send(c);

    const refused = resultsOf(c, 2)[0]!;
    expect(refused.is_error).toBe(true);
    const answer = JSON.parse(refused.content) as { error: string; nutrients: Array<{ nutrient: string; status: string; by: number }> };
    expect(answer.error).toBe("plan.no_fit");
    expect(answer.nutrients.find((n) => n.nutrient === "protein")).toMatchObject({ status: "above", by: 2 });
    expect(res.outcome).toBe("planned");
    // Only the second plan was saved: no rice in it.
    expect((await stored(c)).plan.entries.some((entry) => entry.product_id === P.rice)).toBe(false);
    expect((await stored(c)).plan.entries).toHaveLength(5);
  });

  // cites: REQ-028/AC-022, REQ-028/AC-025
  it("refuses a plan that names a meal that is already planned, and saves nothing", async () => {
    // The dinner is planned, so it is not open: the plan names it again.
    const c = await setup([planCall(FULL_DAY), say("Could not plan.")]);
    await seed(c, "plan", DINNER);
    const before = await stored(c);

    await send(c);

    const refused = JSON.parse(resultsOf(c, 1)[0]!.content) as { error: string; results: Array<{ reasons: string[] }> };
    expect(refused.error).toBe("plan.invalid");
    expect(refused.results.some((r) => r.reasons.includes("meal_not_open"))).toBe(true);
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-028/AC-022
  it("refuses a plan that leaves an open meal empty and saves nothing", async () => {
    const c = await setup([planCall([BREAKFAST, BRUNCH, ...LUNCH, ...DINNER]), say("Could not plan.")]);
    const res = await send(c);

    const refused = JSON.parse(resultsOf(c, 1)[0]!.content) as { error: string; results: Array<{ meal?: string; reasons: string[] }> };
    expect(refused.error).toBe("plan.invalid");
    expect(refused.results).toContainEqual({ meal: "afternoon_snack", reasons: ["meal_missing"] });
    expect((await stored(c)).plan.entries).toEqual([]);
    expect(res.outcome).toBe("answered");
  });

  // cites: R-013
  it("plans nothing on a closed today and says day_closed", async () => {
    const c = await setup([optionsCall(), say("Today is closed.")]);
    c.plans.seedClosed(TODAY);

    const res = await send(c);

    expect(res.outcome).toBe("day_closed");
    expect((await stored(c)).plan.entries).toEqual([]);
  });

  // cites: ADR-034/C-014
  it("removes the planned entries and nothing else when the Owner says undo right after planning", async () => {
    const logBreakfast = ask(use("l1", "log_entries", { entries: [{ meal: "breakfast", product_id: P.rice, grams: 200 }] }));
    const undo = ask(use("u1", "undo_last", {}));
    const c = await setup([
      logBreakfast,
      say("Logged."),
      optionsCall(),
      planCall([BRUNCH, ...LUNCH, SNACK, ...DINNER]),
      say(WORDS),
      undo,
      say("Undone."),
    ]);
    await send(c, "I had rice for breakfast");
    const planned = await send(c);
    expect(planned.outcome).toBe("planned");
    expect((await stored(c)).plan.entries.length).toBeGreaterThan(0);

    const undone = await send(c, "undo");

    expect(undone.outcome).toBe("removed");
    const after = await stored(c);
    expect(after.plan.entries).toEqual([]);
    expect(after.log.entries).toHaveLength(1);
    expect(undone.screen_ref).toBe(`plan:${TODAY}`);
  });

  // cites: ADR-034/C-015
  it("undoes the plan and never a log entry of the same day when the plan is the newest reply", async () => {
    const c = await setup([optionsCall(), planCall(FULL_DAY), say(WORDS), ask(use("u1", "undo_last", {})), say("Undone.")]);
    await send(c);
    const undone = await send(c, "undo");

    expect(undone.outcome).toBe("removed");
    expect((await stored(c)).plan.entries).toEqual([]);
  });
});
