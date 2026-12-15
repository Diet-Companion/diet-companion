// API tests for which days can be planned (REQ-013/AC-026 to AC-030, AC-034 to AC-037, AC-039, AC-040; IF-001@2.3.0) (S-QA-004).
// Each test starts its own API, so a closed day is never shared. All data is built through the API. The clock seam is a
// variable: an earlier day is planned while it is today, then the clock moves one day on and the session is renewed.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D_MINUS_1 = "2026-03-09";
const D = "2026-03-10";
const D_PLUS_1 = "2026-03-11";
const D_PLUS_2 = "2026-03-12";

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

function unique(label: string): string {
  return `${label} ${randomUUID().slice(0, 8)}`;
}

// Moves the clock to another day and logs in again, in case the session has ended.
async function moveTo(date: string): Promise<void> {
  today = date;
  api.logout();
  await api.login();
}

// Calories 1800 to 2200, saved with the clock on the current day: that day is the first day of use, so it can be closed.
async function setCalorieRange(): Promise<void> {
  const res = await api.request("PUT", "/target-ranges/calories", { minimum: 1800, maximum: 2200 });
  expect(res.statusCode).toBe(200);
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

async function addEntry(date: string, meal: string, productId: string, grams: number): Promise<any> {
  const res = await api.request("POST", `/days/${date}/plan/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function closeDayOf(date: string): Promise<void> {
  const res = await api.request("POST", `/days/${date}/close`);
  expect(res.statusCode).toBe(200);
}

async function readPlan(date: string): Promise<any> {
  const res = await api.request("GET", `/days/${date}/plan`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function mealEntries(plan: any, meal: string): any[] {
  const found = (plan.meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return [...(found.entries as any[])].sort((a, b) => a.position - b.position);
}

/** Plans 100 g rice at lunch of the day, then moves the clock to clockDay and closes the day when asked. */
async function riceAtLunch(planDay: string, closeIt: boolean, clockDay: string): Promise<{ rice: any; entry: any }> {
  today = planDay;
  await setCalorieRange();
  const rice = await createProduct();
  const entry = await addEntry(planDay, "lunch", rice.id, 100);
  if (clockDay !== planDay) await moveTo(clockDay);
  if (closeIt) await closeDayOf(planDay);
  return { rice, entry };
}

function expectRefused(res: any, status: number, code: string): void {
  expect(res.statusCode).toBe(status);
  expect(res.json().code).toBe(code);
}

describe("which days can be planned", () => {
  // cites: REQ-013/AC-026, R-013, IF-001@2.3.0#changePlanEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses changing the rice of a closed earlier day with plan.day_out_of_range, not day.closed", async () => {
    const { rice, entry } = await riceAtLunch(D_MINUS_1, true, D);
    const before = await readPlan(D_MINUS_1);
    const res = await api.request("PATCH", `/days/${D_MINUS_1}/plan/entries/${entry.id}`, { grams: 150 });
    expectRefused(res, 422, "plan.day_out_of_range");
    const after = await readPlan(D_MINUS_1);
    expect(after.meals).toStrictEqual(before.meals);
    const lunch = mealEntries(after, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice.id);
    expect(lunch[0].grams).toBe(100);
  });

  // cites: REQ-013/AC-027, R-013, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#getDayPlan
  it("refuses adding 100 g rice to lunch of an open earlier day with plan.day_out_of_range", async () => {
    today = D_MINUS_1;
    await setCalorieRange();
    const rice = await createProduct();
    await moveTo(D);
    const before = await readPlan(D_MINUS_1);
    const res = await api.request("POST", `/days/${D_MINUS_1}/plan/entries`, { meal: "lunch", product_id: rice.id, grams: 100 });
    expectRefused(res, 422, "plan.day_out_of_range");
    const after = await readPlan(D_MINUS_1);
    expect(after.meals).toStrictEqual(before.meals);
    expect(mealEntries(after, "lunch")).toHaveLength(0);
  });

  // cites: REQ-013/AC-028, R-013, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses adding 100 g rice to lunch of a closed today with day.closed", async () => {
    await setCalorieRange();
    const rice = await createProduct();
    await closeDayOf(D);
    const before = await readPlan(D);
    const res = await api.request("POST", `/days/${D}/plan/entries`, { meal: "lunch", product_id: rice.id, grams: 100 });
    expectRefused(res, 409, "day.closed");
    const after = await readPlan(D);
    expect(after.meals).toStrictEqual(before.meals);
    expect(mealEntries(after, "lunch")).toHaveLength(0);
  });

  // cites: REQ-013/AC-029, R-013, IF-001@2.3.0#addPlanDishProducts, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses picking omelette for a closed earlier day with plan.day_out_of_range, not day.closed", async () => {
    today = D_MINUS_1;
    await setCalorieRange();
    const { dish } = await createOmelette();
    await moveTo(D);
    await closeDayOf(D_MINUS_1);
    const before = await readPlan(D_MINUS_1);
    const res = await api.request("POST", `/days/${D_MINUS_1}/plan/dish-products`, { meal: "breakfast", dish_id: dish.id });
    expectRefused(res, 422, "plan.day_out_of_range");
    const after = await readPlan(D_MINUS_1);
    expect(after.meals).toStrictEqual(before.meals);
    expect(mealEntries(after, "breakfast")).toHaveLength(0);
  });

  // cites: REQ-013/AC-030, R-013, IF-001@2.3.0#addPlanDishProducts, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses picking omelette for a closed today with day.closed", async () => {
    await setCalorieRange();
    const { dish } = await createOmelette();
    await closeDayOf(D);
    const before = await readPlan(D);
    const res = await api.request("POST", `/days/${D}/plan/dish-products`, { meal: "breakfast", dish_id: dish.id });
    expectRefused(res, 409, "day.closed");
    const after = await readPlan(D);
    expect(after.meals).toStrictEqual(before.meals);
    expect(mealEntries(after, "breakfast")).toHaveLength(0);
  });

  // cites: REQ-013/AC-034, R-013, IF-001@2.3.0#changePlanEntry, IF-001@2.3.0#getDayPlan
  it("refuses changing the rice of an open earlier day to 150 g with plan.day_out_of_range", async () => {
    const { rice, entry } = await riceAtLunch(D_MINUS_1, false, D);
    const before = await readPlan(D_MINUS_1);
    const res = await api.request("PATCH", `/days/${D_MINUS_1}/plan/entries/${entry.id}`, { grams: 150 });
    expectRefused(res, 422, "plan.day_out_of_range");
    const after = await readPlan(D_MINUS_1);
    expect(after.meals).toStrictEqual(before.meals);
    const lunch = mealEntries(after, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice.id);
    expect(lunch[0].grams).toBe(100);
  });

  // cites: REQ-013/AC-035, R-013, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#addPlanDishProducts, IF-001@2.3.0#getDayPlan
  it("picks omelette into a breakfast of the next day that holds oatmeal as three separate product entries", async () => {
    const { dish, eggWhite, egg } = await createOmelette();
    const oatmeal = await createProduct();
    await addEntry(D_PLUS_1, "breakfast", oatmeal.id, 50);
    const oatBefore = mealEntries(await readPlan(D_PLUS_1), "breakfast")[0];
    const res = await api.request("POST", `/days/${D_PLUS_1}/plan/dish-products`, { meal: "breakfast", dish_id: dish.id });
    expect(res.statusCode).toBe(201);
    const entries = mealEntries(await readPlan(D_PLUS_1), "breakfast");
    expect(entries).toHaveLength(3);
    expect(entries[0].product.id).toBe(oatmeal.id);
    expect(entries[0].grams).toBe(50);
    expect(entries[1].product.id).toBe(eggWhite.id);
    expect(entries[1].grams).toBe(100);
    expect(entries[2].product.id).toBe(egg.id);
    expect(entries[2].pieces).toBe(2);
    expect(entries.every((e) => e.dish === null)).toBe(true);
    expect(entries[0]).toStrictEqual(oatBefore);
  });

  // cites: REQ-013/AC-036, R-013, IF-001@2.3.0#changePlanEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses changing the rice of a closed today to 150 g with day.closed", async () => {
    const { rice, entry } = await riceAtLunch(D, true, D);
    const before = await readPlan(D);
    const res = await api.request("PATCH", `/days/${D}/plan/entries/${entry.id}`, { grams: 150 });
    expectRefused(res, 409, "day.closed");
    const after = await readPlan(D);
    expect(after.meals).toStrictEqual(before.meals);
    const lunch = mealEntries(after, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice.id);
    expect(lunch[0].grams).toBe(100);
  });

  // cites: REQ-013/AC-037, R-013, IF-001@2.3.0#removePlanEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("refuses removing the rice of a closed today with day.closed", async () => {
    const { rice, entry } = await riceAtLunch(D, true, D);
    const before = await readPlan(D);
    const res = await api.request("DELETE", `/days/${D}/plan/entries/${entry.id}`);
    expectRefused(res, 409, "day.closed");
    const after = await readPlan(D);
    expect(after.meals).toStrictEqual(before.meals);
    const lunch = mealEntries(after, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice.id);
    expect(lunch[0].grams).toBe(100);
  });

  // cites: REQ-013/AC-039, R-013, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#getDayPlan
  it("refuses adding 100 g rice to lunch of the day after tomorrow with plan.day_out_of_range", async () => {
    const rice = await createProduct();
    const before = await readPlan(D_PLUS_2);
    const res = await api.request("POST", `/days/${D_PLUS_2}/plan/entries`, { meal: "lunch", product_id: rice.id, grams: 100 });
    expectRefused(res, 422, "plan.day_out_of_range");
    const after = await readPlan(D_PLUS_2);
    expect(after.meals).toStrictEqual(before.meals);
    expect(mealEntries(after, "lunch")).toHaveLength(0);
  });

  // cites: REQ-013/AC-040, R-013, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayPlan
  it("saves 100 g rice at lunch of the next day when today is closed", async () => {
    await setCalorieRange();
    const rice = await createProduct();
    await closeDayOf(D);
    const res = await api.request("POST", `/days/${D_PLUS_1}/plan/entries`, { meal: "lunch", product_id: rice.id, grams: 100 });
    expect(res.statusCode).toBe(201);
    const lunch = mealEntries(await readPlan(D_PLUS_1), "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice.id);
    expect(lunch[0].grams).toBe(100);
  });
});
