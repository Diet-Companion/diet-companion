// API tests for rounding fractional dish-line amounts on a dish pick (S-QA-004): REQ-013/AC-020 to AC-025,
// REQ-014/AC-026 to AC-031 (R-014), and the refused typed amount REQ-013/AC-006, REQ-014/AC-032, with IF-001@2.0.0.
// Each test creates its own data through the API and works on its own days: the clock seam moves to a new date per
// test. A plan case picks the dish for breakfast of tomorrow; a log case picks it for dinner of today, an open day.
// Nothing is written to the store directly.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

let api: Api;
let current: Date = new Date("2032-01-01T12:00:00Z");
let dayCounter = 0;

beforeAll(async () => {
  api = await startApi({ now: () => current });
  await api.login();
});

afterAll(async () => {
  await api.close();
});

type Kind = "plan" | "log";
type Amount = { grams: number } | { pieces: number };

function unique(label: string): string {
  return `${label} ${randomUUID().slice(0, 8)}`;
}

/** Moves the clock to a new day, later than every earlier test's day. Returns today and the next day. */
function freshDays(): { today: string; tomorrow: string } {
  dayCounter += 3;
  current = new Date(Date.UTC(2032, 0, 1 + dayCounter, 12, 0, 0));
  const next = new Date(Date.UTC(2032, 0, 2 + dayCounter, 12, 0, 0));
  return { today: current.toISOString().slice(0, 10), tomorrow: next.toISOString().slice(0, 10) };
}

function dayFor(kind: Kind): { day: string; meal: string } {
  const { today, tomorrow } = freshDays();
  return kind === "plan" ? { day: tomorrow, meal: "breakfast" } : { day: today, meal: "dinner" };
}

async function createProduct(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod"), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json();
}

/** The sheet of the day, plan or log, and the entries of one meal in position order. */
async function sheet(kind: Kind, day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/${kind}`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function mealEntries(kind: Kind, day: string, meal: string): Promise<any[]> {
  const found = ((await sheet(kind, day)).meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return [...(found.entries as any[])].sort((a, b) => a.position - b.position);
}

/** Creates one product per amount (a piece weight for a piece amount) and a dish with one line each, then picks it. */
async function pickDishWith(kind: Kind, amounts: Amount[]) {
  const { day, meal } = dayFor(kind);
  const products: any[] = [];
  const lines: Array<Record<string, unknown>> = [];
  for (const amount of amounts) {
    const product = await createProduct("pieces" in amount ? { piece_weight: 50 } : {});
    products.push(product);
    lines.push({ product_id: product.id, ...amount });
  }
  const created = await api.request("POST", "/dishes", { name: unique("soup"), lines });
  expect(created.statusCode).toBe(201);
  const dish = created.json();
  const res = await api.request("POST", `/days/${day}/${kind}/dish-products`, { meal, dish_id: dish.id });
  return { res, dish, products, day, meal };
}

async function dishLines(dishId: string): Promise<any[]> {
  const res = await api.request("GET", `/dishes/${dishId}`);
  expect(res.statusCode).toBe(200);
  return [...(res.json().lines as any[])].sort((a, b) => a.position - b.position);
}

/** A typed 150.5 g entry is refused with entry.invalid and the sheet stays as it was. */
async function checkTypedFractionRefused(kind: Kind): Promise<void> {
  const { day, meal } = dayFor(kind);
  const product = await createProduct();
  const first = await api.request("POST", `/days/${day}/${kind}/entries`, { meal, product_id: product.id, grams: 50 });
  expect(first.statusCode).toBe(201);
  const before = await sheet(kind, day);
  const res = await api.request("POST", `/days/${day}/${kind}/entries`, { meal, product_id: product.id, grams: 150.5 });
  expect(res.statusCode).toBe(400);
  expect(res.json().code).toBe("entry.invalid");
  expect(res.json().reasons).toContain("amount_invalid");
  const after = await sheet(kind, day);
  expect(after.meals).toStrictEqual(before.meals);
  expect(await mealEntries(kind, day, meal)).toHaveLength(1);
}

/** The shared checks of the rounding cases of one surface: the pick, the one entry and the dish keeping its amount. */
async function checkSingleLine(kind: Kind, amount: Amount, expected: { grams: number | null; pieces: number | null }) {
  const { res, dish, products, day, meal } = await pickDishWith(kind, [amount]);
  expect(res.statusCode).toBe(201);
  const entries = await mealEntries(kind, day, meal);
  expect(entries).toHaveLength(1);
  expect(entries[0].product.id).toBe(products[0].id);
  expect(entries[0].dish).toBe(null);
  expect(entries[0]).toMatchObject(expected);
  const lines = await dishLines(dish.id);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ grams: "grams" in amount ? amount.grams : null, pieces: "pieces" in amount ? amount.pieces : null });
}

async function checkTwoLines(kind: Kind): Promise<void> {
  const { res, dish, products, day, meal } = await pickDishWith(kind, [{ grams: 72.5 }, { grams: 100 }]);
  expect(res.statusCode).toBe(201);
  const entries = await mealEntries(kind, day, meal);
  expect(entries).toHaveLength(2);
  expect(entries[0].product.id).toBe(products[0].id);
  expect(entries[0]).toMatchObject({ grams: 73, pieces: null });
  expect(entries[1].product.id).toBe(products[1].id);
  expect(entries[1]).toMatchObject({ grams: 100, pieces: null });
  const lines = await dishLines(dish.id);
  expect(lines[0]).toMatchObject({ grams: 72.5, pieces: null });
  expect(lines[1]).toMatchObject({ grams: 100, pieces: null });
}

describe("dish pick rounding in the day plan", () => {
  // cites: REQ-013/AC-020, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan, IF-001@2.0.0#getDish
  it("gives a 73 g broth entry for a 72.5 g broth line and the dish keeps 72.5 g", async () => {
    await checkSingleLine("plan", { grams: 72.5 }, { grams: 73, pieces: null });
  });

  // cites: REQ-013/AC-023, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan
  it("gives a 72 g broth entry for a 72.4 g broth line", async () => {
    await checkSingleLine("plan", { grams: 72.4 }, { grams: 72, pieces: null });
  });

  // cites: REQ-013/AC-022, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan, IF-001@2.0.0#getDish
  it("gives a 1 g pepper entry, never 0, for a 0.3 g pepper line and the dish keeps 0.3 g", async () => {
    await checkSingleLine("plan", { grams: 0.3 }, { grams: 1, pieces: null });
  });

  // cites: REQ-013/AC-021, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan, IF-001@2.0.0#getDish
  it("gives an entry of 2 eggs, counted by the piece and not converted to grams, for a 1.5 eggs line", async () => {
    await checkSingleLine("plan", { pieces: 1.5 }, { grams: null, pieces: 2 });
  });

  // cites: REQ-013/AC-025, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan, IF-001@2.0.0#getDish
  it("gives an entry of 1 egg, counted by the piece, for a 0.3 egg line and the dish keeps 0.3 egg", async () => {
    await checkSingleLine("plan", { pieces: 0.3 }, { grams: null, pieces: 1 });
  });

  // cites: REQ-013/AC-024, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#getDayPlan, IF-001@2.0.0#getDish
  it("does not refuse the pick and holds 73 g broth and 100 g rice in dish line order", async () => {
    await checkTwoLines("plan");
  });

  // cites: REQ-013/AC-006, IF-001@2.0.0#addPlanEntry, IF-001@2.0.0#getDayPlan
  it("refuses a typed 150.5 g entry with entry.invalid (amount_invalid) and leaves the plan unchanged", async () => {
    await checkTypedFractionRefused("plan");
  });
});

describe("dish pick rounding in the meal log", () => {
  // cites: REQ-014/AC-026, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("gives a 73 g broth entry for a 72.5 g broth line and the dish keeps 72.5 g", async () => {
    await checkSingleLine("log", { grams: 72.5 }, { grams: 73, pieces: null });
  });

  // cites: REQ-014/AC-029, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog
  it("gives a 72 g broth entry for a 72.4 g broth line", async () => {
    await checkSingleLine("log", { grams: 72.4 }, { grams: 72, pieces: null });
  });

  // cites: REQ-014/AC-028, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("gives a 1 g pepper entry, never 0, for a 0.3 g pepper line and the dish keeps 0.3 g", async () => {
    await checkSingleLine("log", { grams: 0.3 }, { grams: 1, pieces: null });
  });

  // cites: REQ-014/AC-027, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("gives an entry of 2 eggs, counted by the piece and not converted to grams, for a 1.5 eggs line", async () => {
    await checkSingleLine("log", { pieces: 1.5 }, { grams: null, pieces: 2 });
  });

  // cites: REQ-014/AC-031, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("gives an entry of 1 egg, counted by the piece, for a 0.3 egg line and the dish keeps 0.3 egg", async () => {
    await checkSingleLine("log", { pieces: 0.3 }, { grams: null, pieces: 1 });
  });

  // cites: REQ-014/AC-030, R-014, IF-001@2.0.0#createDish, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("does not refuse the pick and holds 73 g broth and 100 g rice in dish line order", async () => {
    await checkTwoLines("log");
  });

  // cites: REQ-014/AC-032, REQ-013/AC-006, R-014, IF-001@2.0.0#addLogEntry, IF-001@2.0.0#getDayLog
  it("refuses a typed 150.5 g entry with entry.invalid (amount_invalid) and leaves the log unchanged", async () => {
    await checkTypedFractionRefused("log");
  });
});
