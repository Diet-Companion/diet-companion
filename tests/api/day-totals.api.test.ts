// API tests for the day totals, open and closed (REQ-010, REQ-015; IF-001@2.3.0) (S-QA-004). Each test starts its own
// API with the clock fixed on day D, creates its own products, and builds all data through the API: ranges, products,
// plan and log entries, and closing. Nothing is written to a store directly.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const DAY = "2026-03-10";

let api: Api;

beforeEach(async () => {
  api = await startApi({ now: () => new Date(`${DAY}T12:00:00.000Z`) });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

async function setRange(nutrient: string, minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

// Creates a product from the support defaults plus overrides; returns its id.
async function createProduct(overrides: Record<string, unknown>): Promise<string> {
  const res = await api.request("POST", "/products", newProduct(overrides));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function addEntry(kind: "log" | "plan", meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${DAY}/${kind}/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

async function closeDay(): Promise<void> {
  const res = await api.request("POST", `/days/${DAY}/close`);
  expect(res.statusCode).toBe(200);
}

async function logSheet(): Promise<any> {
  const res = await api.request("GET", `/days/${DAY}/log`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function nutrientOf(sheet: any, name: string): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === name);
}

function mealOf(sheet: any, name: string): any {
  return (sheet.meals as any[]).find((m) => m.meal === name);
}

// Given: calories 1800 to 2200, protein 100 to 150, fat 50 to 80; one lunch entry of 1000 g of a product with
// 150 kcal, 12 g protein and 9 g fat per 100 g, so the day totals are 1500 kcal, 120 g and 90 g.
async function dayWithThreeRanges(): Promise<void> {
  await setRange("calories", 1800, 2200);
  await setRange("protein", 100, 150);
  await setRange("fat", 50, 80);
  const id = await createProduct({ calories: 150, protein: 12, fat: 9 });
  await addEntry("log", "lunch", id, 1000);
}

// Calories 1500 is yellow and -300, protein 120 is green and -30 (distance to the maximum), fat 90 is red and +10.
const THREE_RESULTS = [
  { nutrient: "calories", unit: "kcal", total: 1500, minimum: 1800, maximum: 2200, status: "yellow", signed_number: "-300" },
  { nutrient: "protein", unit: "g", total: 120, minimum: 100, maximum: 150, status: "green", signed_number: "-30" },
  { nutrient: "fat", unit: "g", total: 90, minimum: 50, maximum: 80, status: "red", signed_number: "+10" },
];

describe("the comparison of the day totals, open and closed", () => {
  // cites: REQ-010/AC-010, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#DayResult, IF-001@2.3.0#NutrientResult
  it("shows the open day's calories, protein and fat against their own ranges", async () => {
    await dayWithThreeRanges();
    const sheet = await logSheet();
    expect(sheet.closed).toBe(false);
    expect(sheet.result.ranges_source).toBe("in_force");
    expect(sheet.result.nutrients).toHaveLength(3);
    expect(sheet.result.nutrients).toMatchObject(THREE_RESULTS);
  });

  // cites: REQ-010/AC-010, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#DayResult, IF-001@2.3.0#NutrientResult
  it("shows the same totals and statuses after the day is closed", async () => {
    await dayWithThreeRanges();
    const open = await logSheet();
    await closeDay();
    const closed = await logSheet();
    expect(closed.closed).toBe(true);
    expect(closed.result.ranges_source).toBe("closed_copy");
    expect(closed.result.nutrients).toHaveLength(3);
    expect(closed.result.nutrients).toMatchObject(THREE_RESULTS);
    expect(closed.result.nutrients).toStrictEqual(open.result.nutrients);
  });
});

describe("the rounding of a day total", () => {
  // cites: REQ-010/AC-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#DayResult
  it("shows 100 for an unrounded calories total of exactly 99.5", async () => {
    // 99.5 kcal per 100 g and one entry of 100 g.
    const id = await createProduct({ calories: 99.5 });
    await addEntry("log", "lunch", id, 100);
    const sheet = await logSheet();
    expect(nutrientOf(sheet, "calories").total).toBe(100);
  });
});

describe("the totals of a meal", () => {
  // cites: REQ-010/AC-013, IF-001@2.3.0#getDayLog, IF-001@2.3.0#MealTotals
  it("shows lunch calories, protein and fat as whole numbers, with no range, colour or comparison", async () => {
    await setRange("calories", 1800, 2200);
    // 100 g of a product with 123.4 kcal, 20.2 g protein and 7.7 g fat per 100 g.
    const id = await createProduct({ calories: 123.4, protein: 20.2, fat: 7.7 });
    await addEntry("log", "lunch", id, 100);
    const lunch = mealOf(await logSheet(), "lunch");
    expect(lunch.totals).toStrictEqual({ calories: 123, protein: 20, fat: 8 });
    expect(Object.keys(lunch).sort()).toStrictEqual(["entries", "has_plan", "meal", "totals"]);
  });
});

describe("a closed day after a product edit", () => {
  // cites: REQ-010/AC-014, R-004, IF-001@2.3.0#getDayLog, IF-001@2.3.0#editProduct, IF-001@2.3.0#DayResult
  it("keeps a closed day at 1300 and green after a product used that day gets other nutrient values", async () => {
    await setRange("calories", 1200, 1400);
    // 130 kcal per 100 g and 1000 g make 1300 kcal.
    const id = await createProduct({ calories: 130 });
    await addEntry("log", "lunch", id, 1000);
    await closeDay();
    const before = await logSheet();
    expect(nutrientOf(before, "calories")).toMatchObject({ total: 1300, status: "green" });

    const edited = await api.request("PATCH", `/products/${id}`, { calories: 200, protein: 30, fat: 20 });
    expect(edited.statusCode).toBe(201);
    expect(edited.json().versioned).toBe(true);

    const after = await logSheet();
    expect(after.closed).toBe(true);
    expect(after.result.ranges_source).toBe("closed_copy");
    expect(nutrientOf(after, "calories")).toMatchObject({ total: 1300, minimum: 1200, maximum: 1400, status: "green" });
    expect(after.result.nutrients).toStrictEqual(before.result.nutrients);
    expect(mealOf(after, "lunch").totals.calories).toBe(1300);
  });
});

describe("a partly logged day", () => {
  // cites: REQ-010/AC-024, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows yellow and -1400 when only breakfast is logged, with 400 kcal", async () => {
    await setRange("calories", 1800, 2200);
    // 100 kcal per 100 g and 400 g make 400 kcal.
    const id = await createProduct({ calories: 100 });
    await addEntry("log", "breakfast", id, 400);
    const sheet = await logSheet();
    expect(nutrientOf(sheet, "calories")).toMatchObject({
      total: 400,
      minimum: 1800,
      maximum: 2200,
      status: "yellow",
      signed_number: "-1400",
    });
  });
});

describe("the log of a day that has a plan", () => {
  // cites: REQ-015/AC-010, REQ-010/AC-013, IF-001@2.3.0#getDayLog, IF-001@2.3.0#MealTotals, IF-001@2.3.0#NutrientResult
  it("shows the logged 100 g of chicken at lunch and no difference from the planned 200 g", async () => {
    // Chicken per 100 g: 165 kcal, 31 g protein, 4 g fat.
    const chicken = await createProduct({ name: "Chicken test", calories: 165, protein: 31, fat: 4 });
    await addEntry("plan", "lunch", chicken, 200);
    await addEntry("log", "lunch", chicken, 100);
    const sheet = await logSheet();
    const lunch = mealOf(sheet, "lunch");
    expect(lunch.has_plan).toBe(true);
    expect(lunch.entries).toHaveLength(1);
    expect(lunch.entries[0].grams).toBe(100);
    // The totals are those of the logged amount, and carry nothing else.
    expect(lunch.totals).toStrictEqual({ calories: 165, protein: 31, fat: 4 });
    expect(Object.keys(lunch).sort()).toStrictEqual(["entries", "has_plan", "meal", "totals"]);
    expect(sheet.result.nutrients).toHaveLength(3);
    expect(sheet.result.nutrients).toMatchObject([
      { nutrient: "calories", total: 165 },
      { nutrient: "protein", total: 31 },
      { nutrient: "fat", total: 4 },
    ]);
    for (const n of sheet.result.nutrients as any[]) {
      expect(Object.keys(n).sort()).toStrictEqual(["maximum", "minimum", "nutrient", "signed_number", "status", "total", "unit"]);
    }
  });
});
