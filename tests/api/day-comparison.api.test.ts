// API tests for REQ-010: the day total and the day plan total compared with the calories range (S-QA-004). Each test
// starts its own API with the clock fixed on one day D, creates its own products, and builds all data through the API.
// A total of T kcal is one entry of 1000 g of a product with T / 10 kcal per 100 g.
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

async function setCaloriesRange(minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", "/target-ranges/calories", { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

async function createProductWithCaloriesPer100g(calories: number): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ calories }));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

// Adds one 1000 g entry worth `kcal` to the log (or plan) of day D.
async function addEntry(kind: "log" | "plan", kcal: number, meal = "lunch"): Promise<void> {
  const productId = await createProductWithCaloriesPer100g(kcal / 10);
  const res = await api.request("POST", `/days/${DAY}/${kind}/entries`, { meal, product_id: productId, grams: 1000 });
  expect(res.statusCode).toBe(201);
}

async function caloriesOf(kind: "log" | "plan"): Promise<any> {
  const res = await api.request("GET", `/days/${DAY}/${kind}`);
  expect(res.statusCode).toBe(200);
  const found = (res.json().result.nutrients as any[]).find((n) => n.nutrient === "calories");
  expect(found).toBeDefined();
  return found;
}

// Given: calories 1800 to 2200 and one log entry of `kcal`.
async function loggedDayAt(kcal: number): Promise<any> {
  await setCaloriesRange(1800, 2200);
  await addEntry("log", kcal);
  return caloriesOf("log");
}

describe("the day total compared with the calories range", () => {
  // cites: REQ-010/AC-007, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("compares the sum of the log entries, 1300, and not the planned 2000", async () => {
    await addEntry("log", 600, "breakfast");
    await addEntry("log", 700, "lunch");
    await addEntry("plan", 2000, "dinner");
    expect((await caloriesOf("log")).total).toBe(1300);
  });

  // cites: REQ-010/AC-017, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows yellow and -300 for a total of 1500 against 1800 to 2200", async () => {
    expect(await loggedDayAt(1500)).toMatchObject({ total: 1500, status: "yellow", signed_number: "-300" });
  });

  // cites: REQ-010/AC-018, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows red and +300 for a total of 2500 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2500)).toMatchObject({ total: 2500, status: "red", signed_number: "+300" });
  });

  // cites: REQ-010/AC-019, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows green and -200 for a total of 2000 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2000)).toMatchObject({ total: 2000, status: "green", signed_number: "-200" });
  });

  // cites: REQ-010/AC-020, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows green and -400 for a total of exactly 1800 against 1800 to 2200", async () => {
    expect(await loggedDayAt(1800)).toMatchObject({ total: 1800, status: "green", signed_number: "-400" });
  });

  // cites: REQ-010/AC-021, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows green and 0 with no sign for a total of exactly 2200 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2200)).toMatchObject({ total: 2200, status: "green", signed_number: "0" });
  });

  // cites: REQ-010/AC-022, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows green and -10 for a total of 2190 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2190)).toMatchObject({ total: 2190, status: "green", signed_number: "-10" });
  });

  // cites: REQ-010/AC-025, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows a total of 1800, green and -400 for an unrounded total of 1799.6", async () => {
    expect(await loggedDayAt(1799.6)).toMatchObject({ total: 1800, status: "green", signed_number: "-400" });
  });

  // cites: REQ-010/AC-026, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows yellow and -1 for a total of 1799 against 1800 to 2200", async () => {
    expect(await loggedDayAt(1799)).toMatchObject({ total: 1799, status: "yellow", signed_number: "-1" });
  });

  // cites: REQ-010/AC-027, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows red and +1 for a total of 2201 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2201)).toMatchObject({ total: 2201, status: "red", signed_number: "+1" });
  });

  // cites: REQ-010/AC-028, R-012, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("shows green and -1 for a total of 2199 against 1800 to 2200", async () => {
    expect(await loggedDayAt(2199)).toMatchObject({ total: 2199, status: "green", signed_number: "-1" });
  });
});

describe("the day plan total compared with the calories range", () => {
  // cites: REQ-010/AC-023, R-012, IF-001@2.3.0#getDayPlan, IF-001@2.3.0#NutrientResult
  it("shows red and +300 for a planned total of 2500 against 1800 to 2200", async () => {
    await setCaloriesRange(1800, 2200);
    await addEntry("plan", 2500);
    expect(await caloriesOf("plan")).toMatchObject({ total: 2500, status: "red", signed_number: "+300" });
  });
});
