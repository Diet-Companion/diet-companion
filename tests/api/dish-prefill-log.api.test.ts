// API tests for dish prefill in the meal log (S-QA-004): REQ-006/AC-020, AC-021, AC-024 and REQ-014/AC-014, AC-015,
// AC-016, AC-018, AC-019, AC-020, AC-021 with IF-001@2.0.0. Each test creates its own data through the API, on its own
// day, with the clock seam set to that day. No rows are written to the store directly.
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

function dayAt(offset: number): string {
  const d = new Date(Date.UTC(2031, 0, 1));
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

// A fresh day for each test; the clock is set so that this day is today.
function newDay(): string {
  dayCounter += 1;
  const day = dayAt(dayCounter * 3);
  current = new Date(`${day}T12:00:00Z`);
  return day;
}

async function createProduct(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod"), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json();
}

// The dish 'omelette': 100 g egg white and 2 eggs counted by the piece, with a piece weight.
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

async function pick(day: string, dishId: string, meal = "dinner"): Promise<any> {
  return api.request("POST", `/days/${day}/log/dish-products`, { meal, dish_id: dishId });
}

async function dayLog(day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/log`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function entriesOf(sheet: any, meal: string): any[] {
  const found = (sheet.meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return found.entries;
}

describe("dish prefill in the meal log", () => {
  // cites: REQ-014/AC-014, REQ-006/AC-020, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog
  it("fills dinner with two ordinary product entries, 100 g egg white and 2 eggs, and no whole-dish entry", async () => {
    const day = newDay();
    const { dish, eggWhite, egg } = await createOmelette();
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(201);
    const dinner = entriesOf(await dayLog(day), "dinner");
    expect(dinner).toHaveLength(2);
    expect(dinner[0].product.id).toBe(eggWhite.id);
    expect(dinner[0]).toMatchObject({ grams: 100, pieces: null });
    expect(dinner[1].product.id).toBe(egg.id);
    expect(dinner[1]).toMatchObject({ grams: null, pieces: 2 });
    for (const entry of dinner) expect(entry.dish).toBe(null);
  });

  // cites: REQ-014/AC-020, IF-001@2.0.0#addLogEntry, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog
  it("adds the dish products after the 200 g soup already in dinner and leaves the soup entry unchanged", async () => {
    const day = newDay();
    const { dish, eggWhite, egg } = await createOmelette();
    const soup = await createProduct();
    const added = await api.request("POST", `/days/${day}/log/entries`, { meal: "dinner", product_id: soup.id, grams: 200 });
    expect(added.statusCode).toBe(201);
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(201);
    const dinner = entriesOf(await dayLog(day), "dinner");
    expect(dinner).toHaveLength(3);
    expect(dinner.map((e) => e.product.id)).toStrictEqual([soup.id, eggWhite.id, egg.id]);
    expect(dinner[0]).toMatchObject({ id: added.json().id, grams: 200, pieces: null });
    expect(dinner[1]).toMatchObject({ grams: 100, pieces: null });
    expect(dinner[2]).toMatchObject({ grams: null, pieces: 2 });
  });

  // cites: REQ-014/AC-021, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#Entry
  it("keeps the unit of each line: egg white in grams, eggs as a piece count and not in grams", async () => {
    const day = newDay();
    const { dish } = await createOmelette();
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(201);
    const entries = res.json().entries;
    expect(entries).toHaveLength(2);
    expect(entries[0].grams).toBe(100);
    expect(entries[0].pieces).toBe(null);
    expect(entries[1].pieces).toBe(2);
    expect(entries[1].grams).toBe(null);
  });

  // cites: REQ-014/AC-015, REQ-006/AC-021, IF-001@2.0.0#changeLogEntry, IF-001@2.0.0#getDayLog, IF-001@2.0.0#getDish
  it("changes the egg white entry to 150 g, keeps 2 eggs, and leaves the catalog dish and its id unchanged", async () => {
    const day = newDay();
    const { dish, eggWhite, egg } = await createOmelette();
    const picked = await pick(day, dish.id);
    expect(picked.statusCode).toBe(201);
    const whiteEntry = picked.json().entries[0];
    const changed = await api.request("PATCH", `/days/${day}/log/entries/${whiteEntry.id}`, { grams: 150 });
    expect(changed.statusCode).toBe(200);
    const dinner = entriesOf(await dayLog(day), "dinner");
    expect(dinner).toHaveLength(2);
    const white = dinner.find((e) => e.product.id === eggWhite.id);
    const eggs = dinner.find((e) => e.product.id === egg.id);
    expect(white).toMatchObject({ grams: 150, pieces: null });
    expect(eggs).toMatchObject({ grams: null, pieces: 2 });
    const read = await api.request("GET", `/dishes/${dish.id}`);
    expect(read.statusCode).toBe(200);
    const after = read.json();
    expect(after).toMatchObject({ id: dish.id, replaced_by: null, selectable: true });
    expect(after.lines).toHaveLength(2);
    expect(after.lines[0].product.id).toBe(eggWhite.id);
    expect(after.lines[0]).toMatchObject({ grams: 100, pieces: null });
    expect(after.lines[1].product.id).toBe(egg.id);
    expect(after.lines[1]).toMatchObject({ grams: null, pieces: 2 });
    const list = (await api.request("GET", "/dishes")).json() as Array<{ name: string }>;
    expect(list.filter((d) => d.name === dish.name)).toHaveLength(1);
  });

  // cites: REQ-014/AC-016, IF-001@2.0.0#removeLogEntry, IF-001@2.0.0#getDayLog
  it("removes the egg white entry and leaves only the 2 eggs entry, unchanged", async () => {
    const day = newDay();
    const { dish, eggWhite, egg } = await createOmelette();
    const picked = await pick(day, dish.id);
    expect(picked.statusCode).toBe(201);
    const [whiteEntry, eggEntry] = picked.json().entries;
    const removed = await api.request("DELETE", `/days/${day}/log/entries/${whiteEntry.id}`);
    expect(removed.statusCode).toBe(204);
    const dinner = entriesOf(await dayLog(day), "dinner");
    expect(dinner).toHaveLength(1);
    expect(dinner[0].id).toBe(eggEntry.id);
    expect(dinner[0].product.id).toBe(egg.id);
    expect(dinner[0]).toMatchObject({ grams: null, pieces: 2, meal: "dinner" });
    expect(dinner.some((e) => e.product.id === eggWhite.id)).toBe(false);
  });

  // cites: REQ-014/AC-018, R-009, IF-001@2.0.0#editProduct, IF-001@2.0.0#addLogDishProducts
  it("prefills the egg entry for egg v1 when egg v1 was replaced by an edit, and no entry is for the new version", async () => {
    const day = newDay();
    const { dish, egg } = await createOmelette();
    const edited = await api.request("PATCH", `/products/${egg.id}`, { calories: 130 });
    expect(edited.statusCode).toBe(201);
    const eggV2 = edited.json().product;
    expect(eggV2.id === egg.id).toBe(false);
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(201);
    const dinner = entriesOf(await dayLog(day), "dinner");
    const eggEntry = dinner.find((e) => e.pieces !== null);
    expect(eggEntry).toBeDefined();
    expect(eggEntry.product.id).toBe(egg.id);
    expect(eggEntry.pieces).toBe(2);
    expect(dinner.some((e) => e.product.id === eggV2.id)).toBe(false);
  });

  // cites: REQ-014/AC-018, R-009, IF-001@2.0.0#deleteProduct, IF-001@2.0.0#addLogDishProducts
  it("prefills the egg entry for egg v1 when egg v1 was soft-deleted", async () => {
    const day = newDay();
    const { dish, egg } = await createOmelette();
    const del = await api.request("DELETE", `/products/${egg.id}`);
    expect(del.statusCode).toBe(200);
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(201);
    const dinner = entriesOf(await dayLog(day), "dinner");
    const eggEntry = dinner.find((e) => e.pieces !== null);
    expect(eggEntry).toBeDefined();
    expect(eggEntry.product.id).toBe(egg.id);
    expect(eggEntry.pieces).toBe(2);
  });

  // cites: REQ-014/AC-019, R-013, IF-001@2.0.0#closeDay, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#getDayLog
  it("refuses a pick for a closed day with day.closed and leaves the log of the day unchanged", async () => {
    const day = newDay();
    const { dish } = await createOmelette();
    const soup = await createProduct();
    const added = await api.request("POST", `/days/${day}/log/entries`, { meal: "dinner", product_id: soup.id, grams: 200 });
    expect(added.statusCode).toBe(201);
    const closed = await api.request("POST", `/days/${day}/close`);
    expect(closed.statusCode).toBe(200);
    const before = await dayLog(day);
    const res = await pick(day, dish.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    const after = await dayLog(day);
    expect(entriesOf(after, "dinner")).toHaveLength(1);
    expect(after).toStrictEqual(before);
  });

  // cites: REQ-006/AC-024, IF-001@2.0.0#addLogDishProducts, IF-001@2.0.0#editDish, IF-001@2.0.0#getDayLog
  it("keeps the past log entries at the amounts of the dish they were prefilled from after the dish is edited", async () => {
    const day = newDay();
    const { dish, eggWhite, egg } = await createOmelette();
    const picked = await pick(day, dish.id);
    expect(picked.statusCode).toBe(201);
    const edited = await api.request("PATCH", `/dishes/${dish.id}`, {
      lines: [
        { product_id: eggWhite.id, grams: 150 },
        { product_id: egg.id, pieces: 2 },
      ],
    });
    expect(edited.statusCode).toBe(201);
    expect(edited.json().dish.id === dish.id).toBe(false);
    current = new Date(`${dayAt(dayCounter * 3 + 2)}T12:00:00Z`);
    const dinner = entriesOf(await dayLog(day), "dinner");
    expect(dinner).toHaveLength(2);
    expect(dinner[0].product.id).toBe(eggWhite.id);
    expect(dinner[0]).toMatchObject({ grams: 100, pieces: null });
    expect(dinner[1].product.id).toBe(egg.id);
    expect(dinner[1]).toMatchObject({ grams: null, pieces: 2 });
  });
});
