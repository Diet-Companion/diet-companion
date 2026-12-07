// API tests for dish prefill in the day plan (S-QA-004): REQ-006/AC-019, AC-022, AC-023, AC-025 and
// REQ-013/AC-009, AC-010, AC-011, AC-013, AC-014, AC-015, AC-016 with IF-001@2.0.0.
// Each test creates its own data through the API and works on its own pair of days: the clock seam moves to a new
// date per test, so one test's entries or closed day never touch another's. Nothing is written to the store directly.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

let api: Api;
let current: Date = new Date("2031-01-01T12:00:00Z");
let dayCounter = 0;

beforeAll(async () => {
  api = await startApi({ now: () => current });
  await api.login();
});

afterAll(async () => {
  await api.close();
});

function unique(label: string): string {
  return `${label} ${randomUUID().slice(0, 8)}`;
}

/** Moves the clock to a new day, later than every earlier test's day. Returns today and the next day as dates. */
function freshDays(): { today: string; tomorrow: string } {
  dayCounter += 3;
  current = new Date(Date.UTC(2031, 0, 1 + dayCounter, 12, 0, 0));
  const next = new Date(Date.UTC(2031, 0, 2 + dayCounter, 12, 0, 0));
  return { today: current.toISOString().slice(0, 10), tomorrow: next.toISOString().slice(0, 10) };
}

async function createProduct(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod"), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json();
}

/** The dish 'omelette': 100 g egg white and 2 eggs, the eggs counted by the piece with a piece weight. */
async function createOmelette(): Promise<{ dish: any; eggWhite: any; egg: any }> {
  const eggWhite = await createProduct();
  const egg = await createProduct({ piece_weight: 50 });
  const res = await api.request("POST", "/dishes", {
    name: unique("omelette"),
    lines: [
      { product_id: eggWhite.id, grams: 100 },
      { product_id: egg.id, pieces: 2 },
    ],
  });
  expect(res.statusCode).toBe(201);
  return { dish: res.json(), eggWhite, egg };
}

async function pick(date: string, meal: string, dishId: string) {
  return api.request("POST", `/days/${date}/plan/dish-products`, { meal, dish_id: dishId });
}

async function planMeal(date: string, meal: string): Promise<any[]> {
  const res = await api.request("GET", `/days/${date}/plan`);
  expect(res.statusCode).toBe(200);
  const found = (res.json().meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return [...(found.entries as any[])].sort((a, b) => a.position - b.position);
}

function entryFor(entries: any[], productId: string): any {
  const found = entries.find((e) => e.product !== null && e.product.id === productId);
  expect(found).toBeDefined();
  return found;
}

/** The parts of an entry that the criteria call "unchanged": the entry, its product and its amounts. */
function essence(entry: any): unknown {
  return {
    id: entry.id,
    meal: entry.meal,
    productId: entry.product.id,
    dish: entry.dish,
    grams: entry.grams,
    pieces: entry.pieces,
    weight_grams: entry.weight_grams,
  };
}

describe("dish prefill in the day plan", () => {
  // cites: REQ-013/AC-009, REQ-006/AC-019, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("adds two ordinary product entries, 100 g egg white and 2 eggs, and no whole-dish entry", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    const res = await pick(tomorrow, "breakfast", dish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    expect(entries).toHaveLength(2);
    expect(entries[0].product.id).toBe(eggWhite.id);
    expect(entries[0].grams).toBe(100);
    expect(entries[0].pieces).toBe(null);
    expect(entries[1].product.id).toBe(egg.id);
    expect(entries[1].pieces).toBe(2);
    expect(entries[1].grams).toBe(null);
    expect(entries[0].dish).toBe(null);
    expect(entries[1].dish).toBe(null);
  });

  // cites: REQ-013/AC-015, IF-001@2.0.0#addPlanEntry, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("adds the dish products after the entries the meal already has and leaves the oatmeal entry unchanged", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    const oatmeal = await createProduct();
    const added = await api.request("POST", `/days/${tomorrow}/plan/entries`, {
      meal: "breakfast",
      product_id: oatmeal.id,
      grams: 50,
    });
    expect(added.statusCode).toBe(201);
    const before = entryFor(await planMeal(tomorrow, "breakfast"), oatmeal.id);
    const res = await pick(tomorrow, "breakfast", dish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    expect(entries).toHaveLength(3);
    expect(entries[0].product.id).toBe(oatmeal.id);
    expect(entries[1].product.id).toBe(eggWhite.id);
    expect(entries[2].product.id).toBe(egg.id);
    expect(entries[0].grams).toBe(50);
    expect(entries[1].grams).toBe(100);
    expect(entries[2].pieces).toBe(2);
    expect(entries[0]).toStrictEqual(before);
  });

  // cites: REQ-013/AC-016, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("keeps the unit of each dish line: egg white in grams, eggs as a piece count not converted to grams", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    const res = await pick(tomorrow, "breakfast", dish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    const white = entryFor(entries, eggWhite.id);
    const eggs = entryFor(entries, egg.id);
    expect(white).toMatchObject({ grams: 100, pieces: null });
    expect(eggs).toMatchObject({ grams: null, pieces: 2 });
  });

  // cites: REQ-013/AC-010, REQ-006/AC-019, REQ-006/AC-022, REQ-006/AC-023, IF-001@2.0.0#changePlanEntry, IF-001@2.0.0#getDish, IF-001@2.0.0#listDishes
  it("changes the egg white entry to 150 g, keeps 2 eggs, and leaves the catalog dish as it was with no new dish", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    expect((await pick(tomorrow, "breakfast", dish.id)).statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    const white = entryFor(entries, eggWhite.id);
    const change = await api.request("PATCH", `/days/${tomorrow}/plan/entries/${white.id}`, { grams: 150 });
    expect(change.statusCode).toBe(200);
    const after = await planMeal(tomorrow, "breakfast");
    expect(after).toHaveLength(2);
    expect(entryFor(after, eggWhite.id)).toMatchObject({ id: white.id, grams: 150, pieces: null });
    expect(entryFor(after, egg.id)).toMatchObject({ grams: null, pieces: 2 });
    const read = await api.request("GET", `/dishes/${dish.id}`);
    expect(read.statusCode).toBe(200);
    const same = read.json();
    expect(same.id).toBe(dish.id);
    expect(same.replaced_by).toBe(null);
    expect(same.selectable).toBe(true);
    expect(same.lines).toHaveLength(2);
    const dishWhite = (same.lines as any[]).find((l) => l.product.id === eggWhite.id);
    const dishEgg = (same.lines as any[]).find((l) => l.product.id === egg.id);
    expect(dishWhite).toMatchObject({ grams: 100, pieces: null });
    expect(dishEgg).toMatchObject({ grams: null, pieces: 2 });
    const list = await api.request("GET", "/dishes");
    expect(list.statusCode).toBe(200);
    const named = (list.json() as Array<{ name: string }>).filter((d) => d.name === dish.name);
    expect(named).toHaveLength(1);
  });

  // cites: REQ-013/AC-011, IF-001@2.0.0#removePlanEntry, IF-001@2.0.0#getDayPlan
  it("removes the egg white entry on its own and leaves the 2 eggs entry unchanged", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    expect((await pick(tomorrow, "breakfast", dish.id)).statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    const white = entryFor(entries, eggWhite.id);
    const eggsBefore = entryFor(entries, egg.id);
    const del = await api.request("DELETE", `/days/${tomorrow}/plan/entries/${white.id}`);
    expect(del.statusCode).toBe(204);
    const after = await planMeal(tomorrow, "breakfast");
    expect(after).toHaveLength(1);
    expect(after[0].product.id).toBe(egg.id);
    expect(after[0].pieces).toBe(2);
    expect(essence(after[0])).toStrictEqual(essence(eggsBefore));
  });

  // cites: REQ-013/AC-013, R-009, IF-001@2.0.0#editProduct, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("prefills the old egg product, not the new one, after the egg got new nutrient values", async () => {
    const { tomorrow } = freshDays();
    const { dish, egg } = await createOmelette();
    const edited = await api.request("PATCH", `/products/${egg.id}`, { calories: 130 });
    expect(edited.statusCode).toBe(201);
    const eggV2 = edited.json().product;
    expect(eggV2.id === egg.id).toBe(false);
    const res = await pick(tomorrow, "breakfast", dish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    expect(entries).toHaveLength(2);
    expect(entryFor(entries, egg.id)).toMatchObject({ grams: null, pieces: 2 });
    expect(entries.some((e) => e.product !== null && e.product.id === eggV2.id)).toBe(false);
  });

  // cites: REQ-013/AC-013, R-009, IF-001@2.0.0#deleteProduct, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("prefills the old egg product when the egg was soft-deleted", async () => {
    const { tomorrow } = freshDays();
    const { dish, egg } = await createOmelette();
    const del = await api.request("DELETE", `/products/${egg.id}`);
    expect(del.statusCode).toBe(200);
    expect(del.json().deleted).toBe(true);
    const res = await pick(tomorrow, "breakfast", dish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    expect(entries).toHaveLength(2);
    expect(entryFor(entries, egg.id)).toMatchObject({ grams: null, pieces: 2 });
  });

  // cites: REQ-013/AC-014, IF-001@2.0.0#addPlanEntry, IF-001@2.0.0#closeDay, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("refuses a pick for a closed day with day.closed and leaves the plan of that day unchanged", async () => {
    const { today } = freshDays();
    const { dish } = await createOmelette();
    const oatmeal = await createProduct();
    const added = await api.request("POST", `/days/${today}/plan/entries`, {
      meal: "breakfast",
      product_id: oatmeal.id,
      grams: 50,
    });
    expect(added.statusCode).toBe(201);
    const closed = await api.request("POST", `/days/${today}/close`);
    expect(closed.statusCode).toBe(200);
    const before = await api.request("GET", `/days/${today}/plan`);
    expect(before.statusCode).toBe(200);
    const res = await pick(today, "breakfast", dish.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    const after = await api.request("GET", `/days/${today}/plan`);
    expect(after.statusCode).toBe(200);
    expect(after.json().meals).toStrictEqual(before.json().meals);
    expect(await planMeal(today, "breakfast")).toHaveLength(1);
  });

  // cites: REQ-006/AC-025, IF-001@2.0.0#editDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("prefills the amounts of the new dish after the dish was edited to 150 g egg white", async () => {
    const { tomorrow } = freshDays();
    const { dish, eggWhite, egg } = await createOmelette();
    const edit = await api.request("PATCH", `/dishes/${dish.id}`, {
      lines: [
        { product_id: eggWhite.id, grams: 150 },
        { product_id: egg.id, pieces: 2 },
      ],
    });
    expect(edit.statusCode).toBe(201);
    const newDish = edit.json().dish;
    expect(newDish.id === dish.id).toBe(false);
    const res = await pick(tomorrow, "breakfast", newDish.id);
    expect(res.statusCode).toBe(201);
    const entries = await planMeal(tomorrow, "breakfast");
    expect(entries).toHaveLength(2);
    expect(entryFor(entries, eggWhite.id)).toMatchObject({ grams: 150, pieces: null });
    expect(entryFor(entries, egg.id)).toMatchObject({ grams: null, pieces: 2 });
  });
});
