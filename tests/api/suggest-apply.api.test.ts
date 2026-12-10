// API tests for applying a Suggest tomorrow proposal and its failures (S-QA-004): REQ-024/AC-001, AC-003, AC-004, AC-007,
// AC-008, AC-012, AC-013, AC-014, AC-015, AC-017, AC-018, through IF-001@2.2.0. Each test starts its own API with a movable
// clock and the fake Claude, builds all data through the API and scripts the fake's answer for the case.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const TODAY = "2026-03-18";
const TOMORROW = "2026-03-19";
const MEALS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"];

let api: Api;
let current: Date;

function at(date: string): Date {
  return new Date(`${date}T12:00:00.000Z`);
}

beforeEach(async () => {
  current = at(TODAY);
  api = await startApi({ now: () => current, complete: [] });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

function unique(name: string): string {
  return `${name} ${randomUUID().slice(0, 8)}`;
}

async function createProduct(name: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: unique(name), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function setRange(nutrient: string, minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

/** An answer that proposes the same items for each of the five meals. */
function answerForAllMeals(items: unknown[]): { text: string } {
  return { text: JSON.stringify({ meals: MEALS.map((meal) => ({ meal, items })) }) };
}

async function suggest(): Promise<any> {
  return api.request("POST", "/plan/suggestions/tomorrow");
}

async function tomorrowPlan(): Promise<any> {
  const res = await api.request("GET", `/days/${TOMORROW}/plan`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function mealOf(sheet: any, meal: string): any {
  return (sheet.meals as any[]).find((m) => m.meal === meal);
}

/** The entries of a plan as meal, product and amounts, so two plans compare without generated ids. */
function entryView(sheet: any): unknown[] {
  return (sheet.meals as any[]).map((m) => ({
    meal: m.meal,
    entries: (m.entries as any[]).map((e) => ({ product: e.product?.id ?? null, grams: e.grams, pieces: e.pieces })),
  }));
}

function calories(sheet: any): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === "calories");
}

async function addOwnerEntry(meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${TOMORROW}/plan/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

function expectMealsHaveAmounts(sheet: any, meals: string[]): void {
  for (const meal of meals) {
    const entries = mealOf(sheet, meal).entries as any[];
    expect(entries.length >= 1).toBe(true);
    for (const entry of entries) {
      expect(entry.product === null).toBe(false);
      expect(entry.grams !== null || entry.pieces !== null).toBe(true);
    }
  }
}

describe("applying a proposal", () => {
  // cites: REQ-024/AC-001, R-012, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#setTargetRange
  it("fills each of the five meals with a product entry with an amount and compares the plan with the ranges", async () => {
    await setRange("calories", 1800, 2200);
    const rice = await createProduct("test rice");
    api.scriptComplete([answerForAllMeals([{ product_id: rice, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json().applied).toBe(true);
    const plan = res.json().plan;
    expectMealsHaveAmounts(plan, MEALS);
    expect(calories(plan)).toMatchObject({ total: 500, minimum: 1800, maximum: 2200, status: "yellow" });
    expectMealsHaveAmounts(await tomorrowPlan(), MEALS);
  });

  // cites: REQ-024/AC-003, R-006, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#deleteProduct
  it("adds no entry for a soft-deleted product the answer proposes", async () => {
    const oats = await createProduct("test oat flakes");
    const biscuit = await createProduct("test old biscuit");
    expect((await api.request("DELETE", `/products/${biscuit}`)).statusCode).toBe(200);
    const meals = [
      { meal: "breakfast", items: [{ product_id: oats, grams: 60 }] },
      { meal: "afternoon_snack", items: [{ product_id: biscuit, grams: 30 }] },
    ];
    api.scriptComplete([{ text: JSON.stringify({ meals }) }]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const plan = res.json().plan;
    const all = (plan.meals as any[]).flatMap((m) => m.entries as any[]);
    expect(all.some((e) => e.product?.id === biscuit)).toBe(false);
    expect(mealOf(plan, "breakfast").entries.map((e: any) => e.product.id)).toEqual([oats]);
    expect(mealOf(plan, "afternoon_snack").entries).toHaveLength(0);
  });

  // cites: REQ-024/AC-004, IF-001@2.2.0#suggestTomorrow
  it("saves 150.5 g of oat flakes as whole grams, 151 g, and every entry has a whole amount", async () => {
    const oats = await createProduct("test oat flakes");
    const meals = [{ meal: "breakfast", items: [{ product_id: oats, grams: 150.5 }] }];
    api.scriptComplete([{ text: JSON.stringify({ meals }) }]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const plan = res.json().plan;
    const all = (plan.meals as any[]).flatMap((m) => m.entries as any[]);
    expect(all.length >= 1).toBe(true);
    for (const entry of all) expect(Number.isInteger(entry.grams ?? entry.pieces)).toBe(true);
    const breakfast = mealOf(plan, "breakfast").entries as any[];
    expect(breakfast).toHaveLength(1);
    expect(breakfast[0].grams).toBe(151);
  });

  // cites: REQ-024/AC-015, R-014, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#createDish
  it("turns a suggested dish into product entries: 50 g oat flakes and no dish entry", async () => {
    const oats = await createProduct("test oat flakes");
    const created = await api.request("POST", "/dishes", { name: unique("test porridge"), lines: [{ product_id: oats, grams: 50.4 }] });
    expect(created.statusCode).toBe(201);
    const meals = [{ meal: "breakfast", items: [{ dish_id: created.json().id }] }];
    api.scriptComplete([{ text: JSON.stringify({ meals }) }]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const breakfast = mealOf(res.json().plan, "breakfast").entries as any[];
    expect(breakfast).toHaveLength(1);
    expect(breakfast[0].product.id).toBe(oats);
    expect(breakfast[0].grams).toBe(50);
    expect(breakfast[0].dish).toBe(null);
  });

  // cites: REQ-024/AC-012, R-012, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#setTargetRange
  it("applies a proposal of 2500 calories against 1800 to 2200 and marks calories out of range", async () => {
    await setRange("calories", 1800, 2200);
    const rich = await createProduct("test rich food", { calories: 250 });
    api.scriptComplete([answerForAllMeals([{ product_id: rich, grams: 200 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json().applied).toBe(true);
    expect(res.json().code).toBe(undefined);
    expect(calories(res.json().plan)).toMatchObject({ total: 2500, minimum: 1800, maximum: 2200, status: "red" });
    expectMealsHaveAmounts(await tomorrowPlan(), MEALS);
  });
});

describe("meals the Owner already filled", () => {
  // cites: REQ-024/AC-008, IF-001@2.2.0#suggestTomorrow
  it("keeps lunch with exactly the Owner's 150 g rice and fills the other four meals", async () => {
    const rice = await createProduct("test rice");
    const oats = await createProduct("test oat flakes");
    await addOwnerEntry("lunch", rice, 150);
    api.scriptComplete([answerForAllMeals([{ product_id: oats, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const plan = res.json().plan;
    const lunch = mealOf(plan, "lunch").entries as any[];
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice);
    expect(lunch[0].grams).toBe(150);
    expectMealsHaveAmounts(plan, ["breakfast", "brunch", "afternoon_snack", "dinner"]);
  });

  // cites: REQ-024/AC-018, IF-001@2.2.0#suggestTomorrow
  it("answers applied false, calls no provider and leaves the plan unchanged when all five meals hold Owner entries", async () => {
    const rice = await createProduct("test rice");
    const oats = await createProduct("test oat flakes");
    for (const meal of MEALS) await addOwnerEntry(meal, rice, 120);
    const before = entryView(await tomorrowPlan());
    api.scriptComplete([answerForAllMeals([{ product_id: oats, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json().applied).toBe(false);
    expect(api.completeCalls).toHaveLength(0);
    expect(entryView(await tomorrowPlan())).toEqual(before);
    expect(entryView(res.json().plan)).toEqual(before);
  });

  // cites: REQ-024/AC-007, R-013, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#closeDay
  it("refuses with day.closed, calls no provider and leaves the plan unchanged when tomorrow is closed", async () => {
    const rice = await createProduct("test rice");
    const oats = await createProduct("test oat flakes");
    await addOwnerEntry("lunch", rice, 150);
    // A day can only be closed up to today, so the clock moves to tomorrow for the close and back again.
    current = at(TOMORROW);
    expect((await api.request("POST", `/days/${TOMORROW}/close`)).statusCode).toBe(200);
    current = at(TODAY);
    const before = entryView(await tomorrowPlan());
    api.scriptComplete([answerForAllMeals([{ product_id: oats, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    expect(api.completeCalls).toHaveLength(0);
    const after = await tomorrowPlan();
    expect(after.closed).toBe(true);
    expect(entryView(after)).toEqual(before);
  });
});

describe("when Claude fails", () => {
  /** Lunch holds the Owner's 150 g rice; returns the plan view before the request. */
  async function lunchWithRice(): Promise<{ rice: string; before: unknown[] }> {
    const rice = await createProduct("test rice");
    await addOwnerEntry("lunch", rice, 150);
    return { rice, before: entryView(await tomorrowPlan()) };
  }

  // cites: REQ-024/AC-013, IF-001@2.2.0#suggestTomorrow
  it("answers 502 suggestion.unavailable when Claude gives no answer in time, and the plan still holds 150 g rice", async () => {
    const { rice, before } = await lunchWithRice();
    api.scriptComplete([{ code: "provider.timeout" }]);
    const res = await suggest();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unavailable");
    const after = await tomorrowPlan();
    expect(entryView(after)).toEqual(before);
    const lunch = mealOf(after, "lunch").entries as any[];
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice);
    expect(lunch[0].grams).toBe(150);
  });

  // cites: REQ-024/AC-013, IF-001@2.2.0#suggestTomorrow
  it("gives Claude at most 60 seconds", async () => {
    await lunchWithRice();
    api.scriptComplete([{ code: "provider.timeout" }]);
    await suggest();
    expect(api.completeCalls).toHaveLength(1);
    expect(api.completeCalls[0]!.deadlineMs <= 60000).toBe(true);
  });

  // cites: REQ-024/AC-014, IF-001@2.2.0#suggestTomorrow
  it("answers 502 suggestion.unusable when the answer is not JSON, and the plan is unchanged", async () => {
    const { before } = await lunchWithRice();
    api.scriptComplete([{ text: "I cannot plan tomorrow, sorry." }]);
    const res = await suggest();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unusable");
    expect(entryView(await tomorrowPlan())).toEqual(before);
  });

  // cites: REQ-024/AC-014, IF-001@2.2.0#suggestTomorrow
  it("answers 502 suggestion.unusable when the JSON is not a plan, and the plan is unchanged", async () => {
    const { rice, before } = await lunchWithRice();
    api.scriptComplete([{ text: JSON.stringify({ greeting: "hello" }) }]);
    const res = await suggest();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unusable");
    const after = await tomorrowPlan();
    expect(entryView(after)).toEqual(before);
    expect(mealOf(after, "lunch").entries[0].product.id).toBe(rice);
  });
});

describe("repeat requests", () => {
  // cites: REQ-024/AC-017, IF-001@2.2.0#suggestTomorrow
  it("sends four requests in one day to Claude and refuses none for a limit", async () => {
    const rice = await createProduct("test rice");
    api.scriptComplete([answerForAllMeals([{ product_id: rice, grams: 100 }])]);
    for (let n = 1; n <= 4; n += 1) {
      const res = await suggest();
      expect(res.statusCode).toBe(200);
      expect(res.json().applied).toBe(true);
      expect(res.json().code).toBe(undefined);
      expect(api.completeCalls).toHaveLength(n);
    }
  });
});
