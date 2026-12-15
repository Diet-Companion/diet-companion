// API tests for logging a meal as planned (REQ-014; IF-001@2.3.0#confirmMealAsPlanned) (S-QA-004). Each test starts its own
// API with the clock on a variable, builds all data through the API and never shares a day with another test.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D = "2026-03-10";
const D_PLUS_1 = "2026-03-11";

let api: Api;
let today = D;

beforeEach(async () => {
  today = D;
  api = await startApi({ now: () => new Date(`${today}T12:00:00.000Z`) });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

async function newProductId(overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function plan(day: string, meal: string, productId: string, amount: Record<string, number>): Promise<void> {
  const res = await api.request("POST", `/days/${day}/plan/entries`, { meal, product_id: productId, ...amount });
  expect(res.statusCode).toBe(201);
}

async function logEntry(day: string, meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${day}/log/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

async function logOf(day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/log`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function planOf(day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/plan`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function mealOf(sheet: any, meal: string): any {
  return (sheet.meals as any[]).find((m) => m.meal === meal);
}

// The entries of one meal reduced to product and amount, in the order the sheet gives them.
function amounts(sheet: any, meal: string): any[] {
  return (mealOf(sheet, meal).entries as any[]).map((e) => ({ product: e.product.id, grams: e.grams, pieces: e.pieces }));
}

function confirm(day: string, meal: string) {
  return api.request("POST", `/days/${day}/log/meals/${meal}/confirm`);
}

describe("logging a meal as planned (REQ-014/AC-001)", () => {
  // cites: REQ-014/AC-001, IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("saves log entries of 100 g rice and 150 g chicken at lunch, in plan order", async () => {
    const rice = await newProductId();
    const chicken = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    await plan(D, "lunch", chicken, { grams: 150 });
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(201);
    const sheet = await logOf(D);
    expect(amounts(sheet, "lunch")).toStrictEqual([
      { product: rice, grams: 100, pieces: null },
      { product: chicken, grams: 150, pieces: null },
    ]);
    expect((res.json().entries as any[]).map((e) => e.product.id)).toStrictEqual([rice, chicken]);
  });

  // cites: REQ-014/AC-001, IF-001@2.3.0#confirmMealAsPlanned
  it("keeps the pieces of a product planned in pieces at another meal", async () => {
    const egg = await newProductId({ piece_weight: 50 });
    await plan(D, "dinner", egg, { pieces: 2 });
    const res = await confirm(D, "dinner");
    expect(res.statusCode).toBe(201);
    const sheet = await logOf(D);
    expect(amounts(sheet, "dinner")).toStrictEqual([{ product: egg, grams: null, pieces: 2 }]);
  });
});

describe("loading the plan as actual and changing it (REQ-014/AC-002)", () => {
  // cites: REQ-014/AC-002, IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#changeLogEntry, IF-001@2.3.0#getDayLog, IF-001@2.3.0#getDayPlan
  it("holds 80 g in the log and still 100 g in the plan after the copy is changed", async () => {
    const rice = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(201);
    const copyId = res.json().entries[0].id;
    const changed = await api.request("PATCH", `/days/${D}/log/entries/${copyId}`, { grams: 80 });
    expect(changed.statusCode).toBe(200);
    expect(amounts(await logOf(D), "lunch")).toStrictEqual([{ product: rice, grams: 80, pieces: null }]);
    expect(amounts(await planOf(D), "lunch")).toStrictEqual([{ product: rice, grams: 100, pieces: null }]);
  });
});

describe("the plan flag of a meal in the log (REQ-014/AC-013)", () => {
  // cites: REQ-014/AC-013, IF-001@2.3.0#getDayLog
  it("is true for breakfast, which has a plan, and false for lunch, which has none", async () => {
    const oats = await newProductId();
    await plan(D, "breakfast", oats, { grams: 60 });
    const sheet = await logOf(D);
    expect(mealOf(sheet, "breakfast").has_plan).toBe(true);
    expect(mealOf(sheet, "lunch").has_plan).toBe(false);
  });
});

describe("refusals of confirming a meal as planned (IF-001@2.3.0#confirmMealAsPlanned)", () => {
  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("refuses a meal with no plan entry, while another meal has one, with plan.meal_empty", async () => {
    const oats = await newProductId();
    await plan(D, "breakfast", oats, { grams: 60 });
    const before = await logOf(D);
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("plan.meal_empty");
    expect(await logOf(D)).toStrictEqual(before);
  });

  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("refuses a meal whose log already has an entry with log.meal_not_empty", async () => {
    const rice = await newProductId();
    const other = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    await logEntry(D, "lunch", other, 40);
    const before = await logOf(D);
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("log.meal_not_empty");
    expect(await logOf(D)).toStrictEqual(before);
  });

  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("is not blocked by a log entry at another meal", async () => {
    const rice = await newProductId();
    const other = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    await logEntry(D, "breakfast", other, 40);
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(201);
    const sheet = await logOf(D);
    expect(amounts(sheet, "lunch")).toStrictEqual([{ product: rice, grams: 100, pieces: null }]);
    expect(amounts(sheet, "breakfast")).toStrictEqual([{ product: other, grams: 40, pieces: null }]);
  });

  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayLog, R-013
  it("refuses a closed day with day.closed", async () => {
    const rice = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    const closedRes = await api.request("POST", `/days/${D}/close`);
    expect(closedRes.statusCode).toBe(200);
    const before = await logOf(D);
    const res = await confirm(D, "lunch");
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    expect(await logOf(D)).toStrictEqual(before);
  });

  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("refuses a day after today with log.day_out_of_range", async () => {
    const rice = await newProductId();
    await plan(D_PLUS_1, "lunch", rice, { grams: 100 });
    const before = await logOf(D_PLUS_1);
    const res = await confirm(D_PLUS_1, "lunch");
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe("log.day_out_of_range");
    expect(await logOf(D_PLUS_1)).toStrictEqual(before);
  });

  // cites: IF-001@2.3.0#confirmMealAsPlanned, IF-001@2.3.0#getDayLog
  it("refuses a meal name that is not one of the five meals with 400", async () => {
    const rice = await newProductId();
    await plan(D, "lunch", rice, { grams: 100 });
    const before = await logOf(D);
    const res = await confirm(D, "supper");
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("request.invalid");
    expect(await logOf(D)).toStrictEqual(before);
  });
});
