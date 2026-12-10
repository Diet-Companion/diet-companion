import { createFakeCompleter, type FakeCompleteAnswer } from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import { InMemoryPlanningNotesStore } from "./planning-notes-store.js";
import { MEALS, type Meal } from "./plan-store.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";
import { InMemoryTargetStore } from "./target-store.js";

// Today is Saturday 2026-03-14 in UTC, so tomorrow is Sunday 2026-03-15. All data below is made up.
const NOW = new Date("2026-03-14T10:00:00.000Z");
const TOMORROW = "2026-03-15";

function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function product(name: string): NewProduct {
  return { name, shop: "test shop", calories: 100, protein: 5, fat: 2, source: "manual" };
}

function stores() {
  return {
    products: new InMemoryProductStore(counter("product")),
    plans: new InMemoryPlanStore(counter("entry")),
    shopping: new InMemoryShoppingPlanStore(counter("shopping")),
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

function answer(...parts: [Meal, Item[]][]): FakeCompleteAnswer {
  return { text: JSON.stringify({ meals: parts.map(([meal, items]) => ({ meal, items })) }) };
}

const suggest = (ctx: Ctx) => ctx.app.inject({ method: "POST", url: "/plan/suggestions/tomorrow", headers: { "x-run-id": "run-test-1" } });

interface EntryJson {
  id: string;
  grams: number | null;
  suggested: boolean;
  edited: boolean;
  product: { id: string } | null;
}
interface SheetJson {
  meals: { meal: string; entries: EntryJson[] }[];
  result: { nutrients: { nutrient: string; total: number }[] };
}

async function sheet(ctx: Ctx, kind: "plan" | "log" = "plan"): Promise<SheetJson> {
  return (await ctx.app.inject({ method: "GET", url: `/days/${TOMORROW}/${kind}` })).json() as SheetJson;
}

const entriesOf = (body: SheetJson, meal: string): EntryJson[] => body.meals.find((m) => m.meal === meal)!.entries;
const gramsOf = (body: SheetJson, meal: string): (number | null)[] => entriesOf(body, meal).map((e) => e.grams);

async function seedOwner(s: Stores, meal: Meal, productId: string, grams: number): Promise<void> {
  await s.plans.mutate(TOMORROW, NOW, async (tx) => {
    await tx.add({ meal, product_id: productId, dish_id: null, grams, pieces: null, from_dish_id: null });
  });
}

const change = (ctx: Ctx, id: string, grams: number) =>
  ctx.app.inject({ method: "PATCH", url: `/days/${TOMORROW}/plan/entries/${id}`, payload: { grams } });

describe("suggested entries are tracked and edited", () => {
  // cites: REQ-024/AC-002
  it("holds 150 g after a suggested 100 g rice is changed, comes back edited, and recalculates the comparison", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    await s.targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
    const ctx = launch(s, [answer(["lunch", [{ product_id: rice.id, grams: 100 }]])]);
    expect((await suggest(ctx)).statusCode).toBe(200);
    const first = entriesOf(await sheet(ctx), "lunch")[0]!;
    expect(first).toMatchObject({ grams: 100, suggested: true, edited: false });

    const res = await change(ctx, first.id, 150);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ grams: 150, suggested: true, edited: true });
    const after = await sheet(ctx);
    expect(entriesOf(after, "lunch")).toMatchObject([{ grams: 150, suggested: true, edited: true }]);
    expect(after.result.nutrients.find((n) => n.nutrient === "calories")?.total).toBe(150);
  });

  // cites: REQ-024/AC-002
  it("marks a suggested entry edited also when it is changed to the same amount", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const ctx = launch(s, [answer(["lunch", [{ product_id: rice.id, grams: 100 }]])]);
    await suggest(ctx);
    const first = entriesOf(await sheet(ctx), "lunch")[0]!;
    expect((await change(ctx, first.id, 100)).json()).toMatchObject({ grams: 100, suggested: true, edited: true });
    expect(entriesOf(await sheet(ctx), "lunch")[0]).toMatchObject({ edited: true });
  });

  // cites: REQ-024/AC-008
  it("keeps the Owner's 150 g rice as the only lunch entry and fills the other four meals", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const oats = await s.products.add(product("test oat flakes"));
    await seedOwner(s, "lunch", rice.id, 150);
    const ctx = launch(s, [answer(...MEALS.map((m): [Meal, Item[]] => [m, [{ product_id: oats.id, grams: 100 }]]))]);
    const res = await suggest(ctx);
    expect(res.json().applied).toBe(true);
    const body = await sheet(ctx);
    expect(entriesOf(body, "lunch")).toMatchObject([{ grams: 150, suggested: false, edited: false }]);
    for (const meal of MEALS.filter((m) => m !== "lunch")) {
      expect(entriesOf(body, meal)).toMatchObject([{ grams: 100, suggested: true, edited: false }]);
    }
  });

  // cites: REQ-024/AC-018
  it("answers 200 applied false with no provider call and an unchanged plan when five meals hold Owner entries", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    for (const meal of MEALS) await seedOwner(s, meal, rice.id, 100);
    const ctx = launch(s, [answer(["dinner", [{ product_id: rice.id, grams: 70 }]])]);
    const before = await sheet(ctx);
    const res = await suggest(ctx);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: false });
    expect(ctx.fake.calls).toHaveLength(0);
    expect(await sheet(ctx)).toEqual(before);
  });

  // cites: REQ-024/AC-019
  it("replaces an unedited suggested 100 g rice at lunch with the new lunch entries and fills dinner", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const oats = await s.products.add(product("test oat flakes"));
    const ctx = launch(s, [
      answer(["lunch", [{ product_id: rice.id, grams: 100 }]]),
      answer(["lunch", [{ product_id: oats.id, grams: 120 }]], ["dinner", [{ product_id: rice.id, grams: 70 }]]),
    ]);
    await suggest(ctx);
    const old = entriesOf(await sheet(ctx), "lunch")[0]!;
    expect((await suggest(ctx)).json().applied).toBe(true);
    const body = await sheet(ctx);
    expect(entriesOf(body, "lunch")).toMatchObject([{ grams: 120, suggested: true, edited: false, product: { id: oats.id } }]);
    expect(entriesOf(body, "lunch").map((e) => e.id)).not.toContain(old.id);
    expect(gramsOf(body, "dinner")).toEqual([70]);
    expect(Object.keys((await s.plans.read(TOMORROW)).suggested ?? {})).not.toContain(old.id);
  });

  // cites: REQ-024/AC-020
  it("keeps a suggested entry changed from 100 g to 150 g, so lunch still holds 150 g rice", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const oats = await s.products.add(product("test oat flakes"));
    const ctx = launch(s, [
      answer(["lunch", [{ product_id: rice.id, grams: 100 }]]),
      answer(["lunch", [{ product_id: oats.id, grams: 999 }]], ["dinner", [{ product_id: rice.id, grams: 70 }]]),
    ]);
    await suggest(ctx);
    await change(ctx, entriesOf(await sheet(ctx), "lunch")[0]!.id, 150);
    expect((await suggest(ctx)).json().applied).toBe(true);
    const body = await sheet(ctx);
    expect(entriesOf(body, "lunch")).toMatchObject([{ grams: 150, product: { id: rice.id }, suggested: true, edited: true }]);
    expect(gramsOf(body, "dinner")).toEqual([70]);
  });

  // cites: REQ-024/AC-021
  it("keeps the Owner's 30 g oat flakes at breakfast while the unedited suggested lunch entry is replaced", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const oats = await s.products.add(product("test oat flakes"));
    await seedOwner(s, "breakfast", oats.id, 30);
    const ctx = launch(s, [
      answer(["lunch", [{ product_id: rice.id, grams: 100 }]]),
      answer(["breakfast", [{ product_id: rice.id, grams: 80 }]], ["lunch", [{ product_id: rice.id, grams: 120 }]]),
    ]);
    await suggest(ctx);
    const old = entriesOf(await sheet(ctx), "lunch")[0]!;
    await suggest(ctx);
    const body = await sheet(ctx);
    expect(gramsOf(body, "breakfast")).toEqual([30]);
    expect(gramsOf(body, "lunch")).toEqual([120]);
    expect(entriesOf(body, "lunch")[0]!.id).not.toBe(old.id);
  });

  // cites: REQ-024/AC-023
  it("keeps the Owner's 30 g oat flakes in a meal and replaces the unedited suggested 100 g rice beside it", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    const oats = await s.products.add(product("test oat flakes"));
    const ctx = launch(s, [
      answer(["lunch", [{ product_id: rice.id, grams: 100 }]]),
      answer(["lunch", [{ product_id: rice.id, grams: 120 }]]),
    ]);
    await suggest(ctx);
    const added = await ctx.app.inject({
      method: "POST",
      url: `/days/${TOMORROW}/plan/entries`,
      payload: { meal: "lunch", product_id: oats.id, grams: 30 },
    });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ suggested: false, edited: false });
    expect((await suggest(ctx)).json().applied).toBe(true);
    const lunch = entriesOf(await sheet(ctx), "lunch");
    expect(lunch.map((e) => [e.grams, e.suggested])).toEqual([
      [30, false],
      [120, true],
    ]);
  });
});

describe("the suggested and edited fields and the tracking rows", () => {
  // cites: REQ-024/AC-002, REQ-024/AC-008
  it("gives false and false for log entries and Owner-added entries, and true and false for a suggested one", async () => {
    const s = stores();
    const rice = await s.products.add(product("test rice"));
    await seedOwner(s, "breakfast", rice.id, 40);
    await s.plans.mutate(
      TOMORROW,
      NOW,
      async (tx) => {
        await tx.add({ meal: "lunch", product_id: rice.id, dish_id: null, grams: 60, pieces: null, from_dish_id: null });
      },
      "log",
    );
    const ctx = launch(s, [answer(["dinner", [{ product_id: rice.id, grams: 100 }]])]);
    await suggest(ctx);
    const plan = await sheet(ctx);
    expect(entriesOf(plan, "breakfast")).toMatchObject([{ suggested: false, edited: false }]);
    expect(entriesOf(plan, "dinner")).toMatchObject([{ suggested: true, edited: false }]);
    expect(entriesOf(await sheet(ctx, "log"), "lunch")).toMatchObject([{ grams: 60, suggested: false, edited: false }]);
  });

  // cites: ADR-032/C-002, REQ-024/AC-019
  it("leaves no tracking row when the apply rolls back, and refuses a suggested log entry", async () => {
    const store = new InMemoryPlanStore(counter("entry"));
    const entry = { meal: "lunch" as const, product_id: "p1", dish_id: null, grams: 100, pieces: null, from_dish_id: null };
    await expect(
      store.mutate(TOMORROW, NOW, async (tx) => {
        await tx.addSuggested(entry);
        throw new Error("forced failure");
      }),
    ).rejects.toThrow("forced failure");
    const day = await store.read(TOMORROW);
    expect(day.entries).toEqual([]);
    expect(day.suggested).toBeUndefined();
    await expect(store.mutate(TOMORROW, NOW, (tx) => tx.addSuggested(entry), "log")).rejects.toThrow();
  });
});
