// API tests for catalog criteria seen through the day plan and the meal log (S-QA-004):
// REQ-005/AC-002, REQ-005/AC-006, REQ-006/AC-004, REQ-006/AC-005, REQ-006/AC-006 with IF-001@1.7.0.
// Each test creates its own data through the API. The clock seam makes day D past.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const DAY_D = "2030-03-10";
const AT_D = new Date("2030-03-10T12:00:00Z");
const AFTER_D = new Date("2030-03-12T12:00:00Z");

let api: Api;
let current: Date = AT_D;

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

async function createProduct(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod"), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json();
}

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

function entriesOf(sheet: any, meal: string): any[] {
  const found = (sheet.meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return found.entries;
}

function lineFor(dish: any, productId: string): any {
  const line = (dish.lines as any[]).find((l) => l.product.id === productId);
  expect(line).toBeDefined();
  return line;
}

describe("catalog criteria through the day plan and the meal log", () => {
  // cites: REQ-005/AC-002, R-004, IF-001@1.7.0#editProduct, IF-001@1.7.0#addPlanEntry, IF-001@1.7.0#getDayPlan
  it("keeps a past day plan on the old product with the old values after the product is edited", async () => {
    current = AT_D;
    const p = await createProduct({ calories: 100 });
    const added = await api.request("POST", `/days/${DAY_D}/plan/entries`, { meal: "lunch", product_id: p.id, grams: 120 });
    expect(added.statusCode).toBe(201);
    current = AFTER_D;
    const edited = await api.request("PATCH", `/products/${p.id}`, { calories: 120 });
    expect(edited.statusCode).toBe(201);
    expect(edited.json().product.id === p.id).toBe(false);
    const res = await api.request("GET", `/days/${DAY_D}/plan`);
    expect(res.statusCode).toBe(200);
    const entry = entriesOf(res.json(), "lunch").find((e) => e.id === added.json().id);
    expect(entry).toBeDefined();
    expect(entry.product.id).toBe(p.id);
    expect(entry.product.calories).toBe(100);
    expect(entry.grams).toBe(120);
  });

  // cites: REQ-005/AC-002, R-004, IF-001@1.7.0#editProduct, IF-001@1.7.0#addLogEntry, IF-001@1.7.0#getDayLog
  it("keeps a past day log on the old product with the old values after the product is edited", async () => {
    current = AT_D;
    const p = await createProduct({ calories: 100 });
    const added = await api.request("POST", `/days/${DAY_D}/log/entries`, { meal: "dinner", product_id: p.id, grams: 80 });
    expect(added.statusCode).toBe(201);
    current = AFTER_D;
    const edited = await api.request("PATCH", `/products/${p.id}`, { calories: 120 });
    expect(edited.statusCode).toBe(201);
    expect(edited.json().product.id === p.id).toBe(false);
    const res = await api.request("GET", `/days/${DAY_D}/log`);
    expect(res.statusCode).toBe(200);
    const entry = entriesOf(res.json(), "dinner").find((e) => e.id === added.json().id);
    expect(entry).toBeDefined();
    expect(entry.product.id).toBe(p.id);
    expect(entry.product.calories).toBe(100);
    expect(entry.grams).toBe(80);
  });

  // cites: REQ-005/AC-006, R-006, R-009, IF-001@1.7.0#deleteProduct, IF-001@1.7.0#getDish
  it("leaves a saved dish unchanged when a product in it is soft-deleted", async () => {
    current = AT_D;
    const { dish, eggWhite, egg } = await createOmelette();
    const del = await api.request("DELETE", `/products/${eggWhite.id}`);
    expect(del.statusCode).toBe(200);
    expect(del.json().deleted).toBe(true);
    const res = await api.request("GET", `/dishes/${dish.id}`);
    expect(res.statusCode).toBe(200);
    const after = res.json();
    expect(after.id).toBe(dish.id);
    expect(after.name).toBe(dish.name);
    expect(after.replaced_by).toBe(null);
    expect(after.lines).toHaveLength(2);
    expect(lineFor(after, eggWhite.id)).toMatchObject({ grams: 100, pieces: null, weight_grams: 100 });
    expect(lineFor(after, egg.id)).toMatchObject({ grams: null, pieces: 2, weight_grams: 100 });
    expect(after.total_weight_grams).toBe(200);
  });

  // cites: REQ-006/AC-004, IF-001@1.7.0#addPlanEntry, IF-001@1.7.0#getDayPlan
  it("holds a planned dish with both products in the saved amounts", async () => {
    current = AT_D;
    const { dish, eggWhite, egg } = await createOmelette();
    const added = await api.request("POST", `/days/${DAY_D}/plan/entries`, { meal: "breakfast", dish_id: dish.id });
    expect(added.statusCode).toBe(201);
    const res = await api.request("GET", `/days/${DAY_D}/plan`);
    expect(res.statusCode).toBe(200);
    const entry = entriesOf(res.json(), "breakfast").find((e) => e.id === added.json().id);
    expect(entry).toBeDefined();
    expect(entry.dish.id).toBe(dish.id);
    expect(entry.product).toBe(null);
    expect(entry.dish.lines).toHaveLength(2);
    expect(lineFor(entry.dish, eggWhite.id)).toMatchObject({ grams: 100, pieces: null });
    expect(lineFor(entry.dish, egg.id)).toMatchObject({ grams: null, pieces: 2 });
  });

  // cites: REQ-006/AC-005, IF-001@1.7.0#addLogEntry, IF-001@1.7.0#getDayLog
  it("holds a logged dish as a whole portion with every product in the saved amounts", async () => {
    current = AT_D;
    const { dish, eggWhite, egg } = await createOmelette();
    const added = await api.request("POST", `/days/${DAY_D}/log/entries`, { meal: "breakfast", dish_id: dish.id });
    expect(added.statusCode).toBe(201);
    const res = await api.request("GET", `/days/${DAY_D}/log`);
    expect(res.statusCode).toBe(200);
    const entry = entriesOf(res.json(), "breakfast").find((e) => e.id === added.json().id);
    expect(entry).toBeDefined();
    expect(entry.dish.id).toBe(dish.id);
    expect(entry.product).toBe(null);
    expect(entry.grams).toBe(null);
    expect(entry.pieces).toBe(null);
    expect(entry.dish.lines).toHaveLength(2);
    expect(lineFor(entry.dish, eggWhite.id)).toMatchObject({ grams: 100, pieces: null });
    expect(lineFor(entry.dish, egg.id)).toMatchObject({ grams: null, pieces: 2 });
  });

  // cites: REQ-006/AC-006, ADR-018/C-002, IF-001@1.7.0#addLogDishProducts, IF-001@1.7.0#getDayLog
  it("logs a dish by products with an override: both products at that time's amounts", async () => {
    current = AT_D;
    const { dish, eggWhite, egg } = await createOmelette();
    const res = await api.request("POST", `/days/${DAY_D}/log/dish-products`, {
      meal: "lunch",
      dish_id: dish.id,
      lines: [{ position: 0, grams: 150 }],
    });
    expect(res.statusCode).toBe(201);
    const savedIds = (res.json().entries as any[]).map((e) => e.id);
    expect(savedIds).toHaveLength(2);
    const log = await api.request("GET", `/days/${DAY_D}/log`);
    expect(log.statusCode).toBe(200);
    const mine = entriesOf(log.json(), "lunch").filter((e) => savedIds.includes(e.id));
    expect(mine).toHaveLength(2);
    const white = mine.find((e) => e.product.id === eggWhite.id);
    const eggs = mine.find((e) => e.product.id === egg.id);
    expect(white).toMatchObject({ grams: 150, pieces: null, from_dish_id: dish.id, dish: null });
    expect(eggs).toMatchObject({ grams: null, pieces: 2, from_dish_id: dish.id, dish: null });
  });

  // cites: REQ-006/AC-006, ADR-018/C-003, IF-001@1.7.0#addLogDishProducts, IF-001@1.7.0#getDish
  it("leaves the catalog dish at its saved amounts after it is logged by products with an override", async () => {
    current = AT_D;
    const { dish, eggWhite, egg } = await createOmelette();
    const res = await api.request("POST", `/days/${DAY_D}/log/dish-products`, {
      meal: "dinner",
      dish_id: dish.id,
      lines: [{ position: 0, grams: 150 }],
    });
    expect(res.statusCode).toBe(201);
    const read = await api.request("GET", `/dishes/${dish.id}`);
    expect(read.statusCode).toBe(200);
    const after = read.json();
    expect(after.id).toBe(dish.id);
    expect(after.replaced_by).toBe(null);
    expect(after.lines).toHaveLength(2);
    expect(lineFor(after, eggWhite.id)).toMatchObject({ grams: 100, pieces: null });
    expect(lineFor(after, egg.id)).toMatchObject({ grams: null, pieces: 2 });
  });
});
