import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeCompleter, type FakeCompleteAnswer } from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import { InMemoryPlanningNotesStore } from "./planning-notes-store.js";
import { MEALS, type Meal } from "./plan-store.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";
import { ALLOWED_KEY_PATHS } from "./suggestion-request.js";
import { InMemoryTargetStore } from "./target-store.js";

// Today is Saturday 2026-03-14 in UTC, so tomorrow is Sunday 2026-03-15. All data below is made up.
const NOW = new Date("2026-03-14T10:00:00.000Z");
const TODAY = "2026-03-14";
const TOMORROW = "2026-03-15";
const RUN_ID = "run-test-1";

function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function product(name: string, extra: Partial<NewProduct> = {}): NewProduct {
  return { name, shop: "test shop", calories: 100, protein: 5, fat: 2, source: "manual", ...extra };
}

function addDays(date: string, days: number): string {
  const moved = new Date(`${date}T00:00:00.000Z`);
  moved.setUTCDate(moved.getUTCDate() + days);
  return moved.toISOString().slice(0, 10);
}

function stores() {
  return {
    products: new InMemoryProductStore(counter("product")),
    plans: new InMemoryPlanStore(counter("sentinel-entry")),
    shopping: new InMemoryShoppingPlanStore(counter("sentinel-shopping")),
    notes: new InMemoryPlanningNotesStore(),
    dishes: new InMemoryDishStore(counter("dish")),
    targets: new InMemoryTargetStore(),
  };
}
type Stores = ReturnType<typeof stores>;

/** The app over the stores, with the fake completer answering the script in order (the last answer repeats). */
function launch(s: Stores, script: readonly FakeCompleteAnswer[]) {
  const fake = createFakeCompleter(script);
  const app = buildApp({
    store: s.products,
    dishStore: s.dishes,
    planStore: s.plans,
    targetStore: s.targets,
    shoppingPlanStore: s.shopping,
    planningNotesStore: s.notes,
    completeProvider: fake,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: "UTC",
  });
  return { ...s, app, fake };
}
type Ctx = ReturnType<typeof launch>;

type Item = Record<string, unknown>;

/** A fixed answer: {meals:[{meal, items}]} as the model's reply text. */
function answer(...parts: [Meal, Item[]][]): FakeCompleteAnswer {
  return { text: JSON.stringify({ meals: parts.map(([meal, items]) => ({ meal, items })) }) };
}

const suggest = (ctx: Ctx) =>
  ctx.app.inject({ method: "POST", url: "/plan/suggestions/tomorrow", headers: { "x-run-id": RUN_ID } });

async function seedTomorrow(s: Stores, meal: Meal, productId: string, grams: number): Promise<void> {
  await s.plans.mutate(TOMORROW, NOW, async (tx) => {
    await tx.add({ meal, product_id: productId, dish_id: null, grams, pieces: null, from_dish_id: null });
  });
}

async function logEntry(s: Stores, day: string, meal: Meal, productId: string, grams: number): Promise<void> {
  await s.plans.mutate(
    day,
    NOW,
    async (tx) => {
      await tx.add({ meal, product_id: productId, dish_id: null, grams, pieces: null, from_dish_id: null });
    },
    "log",
  );
}

async function boughtPlan(s: Stores, productId: string): Promise<void> {
  await s.shopping.replace(
    { starts_on: addDays("2026-03-15", -6), ends_on: "2026-03-15" },
    async () => [{ product_id: productId, grams: 500, pieces: null }],
    NOW,
  );
  const plan = await s.shopping.read();
  for (const entry of plan?.entries ?? []) await s.shopping.setMark(entry.id, "bought");
}

/** The saved entries of tomorrow's plan as [meal, grams, pieces], in meal and position order. */
async function savedPlan(s: Stores): Promise<(string | number | null)[][]> {
  return (await s.plans.read(TOMORROW)).entries.map((e) => [e.meal, e.grams, e.pieces]);
}

const caloriesOf = (body: { plan: { result: { nutrients: { nutrient: string }[] } } }) =>
  body.plan.result.nutrients.find((n) => n.nutrient === "calories");

const mealOf = (body: { plan: { meals: { meal: string; entries: unknown[] }[] } }, meal: string) =>
  body.plan.meals.find((m) => m.meal === meal)!;

function keyPathsOf(value: unknown, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keyPathsOf(item, `${path}[]`, out);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) keyPathsOf(child, path === "" ? key : `${path}.${key}`, out);
    return out;
  }
  out.add(path);
  return out;
}

describe("suggestTomorrow request content", () => {
  // cites: ADR-030/C-017, REQ-024/AC-005, REQ-024/AC-006, REQ-024/AC-016, REQ-024/AC-022
  it("sends exactly the allow-listed key paths and no never-sent sentinel", async () => {
    const s = stores();
    const oats = await s.products.add(product("test oat flakes", { brand: "sentinel-brand", shop: "sentinel-shop", type: "other" }));
    const apple = await s.products.add(product("test apple", { piece_weight: 150, type: "fruits" }));
    await s.dishes.add({ name: "test porridge", lines: [{ product_id: oats.id, grams: 50, pieces: null }, { product_id: apple.id, grams: null, pieces: 1 }] }, NOW);
    await s.targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
    await s.targets.save({ nutrient: "protein", minimum: 80, maximum: 120, effective_from: "2026-01-01" });
    await s.targets.save({ nutrient: "fat", minimum: 50, maximum: 90, effective_from: "2026-01-01" });
    await boughtPlan(s, oats.id);
    await logEntry(s, TODAY, "lunch", oats.id, 60);
    await s.notes.save("sentinel-notes text", NOW);
    const ctx = launch(s, [answer(["dinner", [{ product_id: oats.id, grams: 100 }]])]);

    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);

    const call = ctx.fake.calls[0]!;
    expect(call.runId).toBe(RUN_ID);
    expect([...keyPathsOf(JSON.parse(call.payload))].sort()).toEqual(Object.keys(ALLOWED_KEY_PATHS).sort());
    const neverSent = ["sentinel-brand", "sentinel-shop", "sentinel-entry", "sentinel-shopping", TODAY, TOMORROW, "2026-03-09"];
    for (const sentinel of neverSent) {
      expect(call.instruction).not.toContain(sentinel);
      expect(call.payload).not.toContain(sentinel);
    }
    expect(call.instruction).not.toContain("sentinel-notes");
    expect(call.payload).toContain("sentinel-notes text");
  });

  // cites: REQ-024/AC-005
  it("sends the planning notes unchanged through the endpoint", async () => {
    const s = stores();
    const text = "  this fruit doesn't agree with me\n\nand no fish  \n";
    await s.notes.save(text, NOW);
    const ctx = launch(s, [{ text: "{}" }]);
    await suggest(ctx);
    expect(JSON.parse(ctx.fake.calls[0]!.payload).notes).toBe(text);
  });

  // cites: ADR-030/C-017
  it("sends the instruction stored in the golden fixture", async () => {
    const ctx = launch(stores(), [{ text: "{}" }]);
    await suggest(ctx);
    const stored = readFileSync(join(import.meta.dirname, "fixtures", "suggestion-instruction.txt"), "utf8");
    expect(ctx.fake.calls[0]!.instruction).toBe(stored);
    expect(stored).toContain("The notes field holds the owner's preferences and limits: respect them");
    expect(stored).not.toContain("Follow the notes field");
  });
});

describe("suggestTomorrow applies a usable answer", () => {
  // cites: REQ-024/AC-001
  it("fills all five empty meals and compares the day with the ranges", async () => {
    const s = stores();
    const oats = await s.products.add(product("test oat flakes"));
    await s.targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
    const ctx = launch(s, [answer(...MEALS.map((m): [Meal, Item[]] => [m, [{ product_id: oats.id, grams: 100 }]]))]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.applied).toBe(true);
    for (const meal of MEALS) expect(mealOf(body, meal).entries).toHaveLength(1);
    // Five times 100 g at 100 kcal per 100 g is 500 kcal, below the minimum of 1800.
    expect(caloriesOf(body)).toMatchObject({ total: 500, minimum: 1800, maximum: 2200, status: "yellow" });
  });

  // cites: REQ-024/AC-003
  it("drops the soft-deleted 'old biscuit' and keeps 'oat flakes'", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    const biscuit = await s.products.add(product("old biscuit"));
    await s.products.softDelete(biscuit.id, NOW);
    const ctx = launch(s, [answer(["breakfast", [{ product_id: biscuit.id, grams: 50 }, { product_id: oats.id, grams: 60 }]])]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    const entries = mealOf(res.json(), "breakfast").entries as { product: { id: string } }[];
    expect(entries.map((e) => e.product.id)).toEqual([oats.id]);
  });

  // cites: REQ-024/AC-004, ADR-031/C-003
  it("rounds 150.5 g to 151 g and saves no fraction", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    const rice = await s.products.add(product("test rice"));
    const apple = await s.products.add(product("test apple", { piece_weight: 150 }));
    const ctx = launch(s, [
      answer(
        ["breakfast", [{ product_id: oats.id, grams: 150.5 }]],
        ["brunch", [{ product_id: rice.id, grams: 0.2 }]],
        ["lunch", [{ product_id: apple.id, pieces: 2.5 }]],
      ),
    ]);
    expect((await suggest(ctx)).statusCode).toBe(200);
    expect(await savedPlan(s)).toEqual([
      ["breakfast", 151, null],
      ["brunch", 1, null],
      ["lunch", null, 3],
    ]);
  });

  // cites: REQ-024/AC-012
  it("applies a 2500-calorie proposal against 1800 to 2200 and marks it out of range", async () => {
    const s = stores();
    const feast = await s.products.add(product("test feast", { calories: 250 }));
    await s.targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
    const ctx = launch(s, [answer(["dinner", [{ product_id: feast.id, grams: 1000 }]])]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.applied).toBe(true);
    expect(caloriesOf(body)).toMatchObject({ total: 2500, status: "red", signed_number: "+300" });
    expect(await savedPlan(s)).toEqual([["dinner", 1000, null]]);
  });

  // cites: REQ-024/AC-015, R-014, ADR-031/C-004
  it("turns 'test porridge' with 50.4 g oat flakes into a 50 g product entry and no dish entry", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    const porridge = await s.dishes.add({ name: "test porridge", lines: [{ product_id: oats.id, grams: 50.4, pieces: null }] }, NOW);
    const ctx = launch(s, [answer(["breakfast", [{ dish_id: porridge.dish.id }]])]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    const entries = mealOf(res.json(), "breakfast").entries as { product: { id: string }; dish: unknown; grams: number }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ product: { id: oats.id }, dish: null, grams: 50 });
    expect((await s.plans.read(TOMORROW)).entries.every((e) => e.dish_id === null && e.from_dish_id === null)).toBe(true);
  });

  // cites: REQ-024/AC-017
  it("lets a fourth request in one day reach the provider", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    const fill = (meal: Meal) => answer([meal, [{ product_id: oats.id, grams: 80 }]]);
    const ctx = launch(s, [fill("breakfast"), fill("brunch"), fill("lunch"), fill("afternoon_snack")]);
    for (let n = 0; n < 4; n += 1) expect((await suggest(ctx)).statusCode).toBe(200);
    expect(ctx.fake.calls).toHaveLength(4);
  });

  // cites: ADR-031/C-008
  it("says nothing_bought_used is true without a bought entry and false with one", async () => {
    const none = stores();
    const oats = await none.products.add(product("oat flakes"));
    const first = launch(none, [answer(["dinner", [{ product_id: oats.id, grams: 100 }]])]);
    expect((await suggest(first)).json().nothing_bought_used).toBe(true);

    const some = stores();
    const rice = await some.products.add(product("test rice"));
    await boughtPlan(some, rice.id);
    const second = launch(some, [answer(["dinner", [{ product_id: rice.id, grams: 100 }]])]);
    expect((await suggest(second)).json().nothing_bought_used).toBe(false);
  });
});

describe("suggestTomorrow leaves the plan alone", () => {
  // cites: REQ-024/AC-007
  it("refuses a closed tomorrow with day.closed, sends nothing and changes nothing", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    s.plans.seedClosed(TOMORROW);
    const ctx = launch(s, [answer(["dinner", [{ product_id: oats.id, grams: 100 }]])]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    expect(ctx.fake.calls).toHaveLength(0);
    expect(await savedPlan(s)).toEqual([]);
  });

  // cites: REQ-024/AC-013
  it("keeps 150 g rice at lunch and answers suggestion.unavailable on a timeout", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    await seedTomorrow(s, "lunch", rice.id, 150);
    const ctx = launch(s, [{ code: "provider.timeout" }]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unavailable");
    expect(await savedPlan(s)).toEqual([["lunch", 150, null]]);
  });

  // cites: REQ-024/AC-014
  it("keeps 150 g rice at lunch and answers suggestion.unusable on text that is not a plan", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    await seedTomorrow(s, "lunch", rice.id, 150);
    const ctx = launch(s, [{ text: "this is not a plan" }]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unusable");
    expect(await savedPlan(s)).toEqual([["lunch", 150, null]]);
  });

  // cites: ADR-031/C-001, ADR-031/C-005
  it("answers suggestion.unusable for an unknown field or when no usable item is left, and saves nothing", async () => {
    const s = stores();
    const oats = await s.products.add(product("oat flakes"));
    const extra = launch(s, [answer(["dinner", [{ product_id: oats.id, grams: 1, note: "x" }]])]);
    expect((await suggest(extra)).json().code).toBe("suggestion.unusable");
    const unknown = launch(s, [answer(["dinner", [{ product_id: "no-such-product", grams: 100 }, { product_id: oats.id, grams: -5 }]])]);
    const res = await suggest(unknown);
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unusable");
    expect(await savedPlan(s)).toEqual([]);
  });

  // cites: ADR-031/C-005
  it("ignores items for a meal that cannot be filled and fills the others", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    await seedTomorrow(s, "lunch", rice.id, 150);
    const ctx = launch(s, [answer(["lunch", [{ product_id: rice.id, grams: 999 }]], ["dinner", [{ product_id: rice.id, grams: 70 }]])]);
    expect((await suggest(ctx)).statusCode).toBe(200);
    expect(await savedPlan(s)).toEqual([
      ["lunch", 150, null],
      ["dinner", 70, null],
    ]);
  });

  // cites: ADR-031/C-007
  it("answers 200 applied false with no provider call when no meal can be filled", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    for (const meal of MEALS) await seedTomorrow(s, meal, rice.id, 100);
    const ctx = launch(s, [answer(["dinner", [{ product_id: rice.id, grams: 70 }]])]);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: false, nothing_bought_used: false });
    expect(ctx.fake.calls).toHaveLength(0);
    expect((await s.plans.read(TOMORROW)).entries).toHaveLength(5);
  });
});
