// API tests for REQ-009/AC-011: a range change doesn't re-judge a closed day (S-QA-004). Each test starts its own API
// with the clock fixed on day D, creates its own product, and builds all data through the API.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const DAY = "2026-03-10";
const NEXT_DAY = "2026-03-11";

let api: Api;

beforeEach(async () => {
  api = await startApi({ now: () => new Date(`${DAY}T12:00:00.000Z`) });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

async function setRange(nutrient: string, minimum: number, maximum: number): Promise<any> {
  return api.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
}

function calories(sheet: any): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === "calories");
}

// Given: calories 1800 to 2200, day D logged at 2250 kcal and closed.
async function closedDayAt2250(): Promise<any> {
  expect((await setRange("calories", 1800, 2200)).statusCode).toBe(200);
  // 250 kcal per 100 g, so 900 g is 2250 kcal.
  const created = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, calories: 250 }));
  expect(created.statusCode).toBe(201);
  const added = await api.request("POST", `/days/${DAY}/log/entries`, {
    meal: "lunch",
    product_id: created.json().id,
    grams: 900,
  });
  expect(added.statusCode).toBe(201);
  const closed = await api.request("POST", `/days/${DAY}/close`);
  expect(closed.statusCode).toBe(200);
  return closed.json();
}

describe("a range change on a closed day", () => {
  // cites: REQ-009/AC-011, IF-001@1.7.0#closeDay, IF-001@1.7.0#NutrientResult
  it("closes day D with 2250 red against 1800 to 2200", async () => {
    const sheet = await closedDayAt2250();
    expect(sheet.closed).toBe(true);
    expect(calories(sheet)).toMatchObject({ total: 2250, minimum: 1800, maximum: 2200, status: "red" });
  });

  // cites: REQ-009/AC-011, IF-001@1.7.0#setTargetRange
  it("saves the changed range on day D after D is closed, effective from D", async () => {
    await closedDayAt2250();
    const changed = await setRange("calories", 1900, 2300);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ nutrient: "calories", minimum: 1900, maximum: 2300, effective_from: DAY });
  });

  // cites: REQ-009/AC-011, ADR-015/C-004, IF-001@1.7.0#getDayLog, IF-001@1.7.0#DayResult
  it("keeps day D's day log at 2250 red against 1800 to 2200 after the change", async () => {
    await closedDayAt2250();
    expect((await setRange("calories", 1900, 2300)).statusCode).toBe(200);
    const res = await api.request("GET", `/days/${DAY}/log`);
    expect(res.statusCode).toBe(200);
    const sheet = res.json();
    expect(sheet.closed).toBe(true);
    expect(sheet.result.ranges_source).toBe("closed_copy");
    expect(calories(sheet)).toMatchObject({ total: 2250, minimum: 1800, maximum: 2200, status: "red" });
    const plan = await api.request("GET", `/days/${DAY}/plan`);
    expect(plan.statusCode).toBe(200);
    expect(calories(plan.json())).toMatchObject({ minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-009/AC-011, IF-001@1.7.0#getDayLog, IF-001@1.7.0#getTargetRangesOn
  it("compares the days after D with 1900 to 2300", async () => {
    await closedDayAt2250();
    expect((await setRange("calories", 1900, 2300)).statusCode).toBe(200);
    const next = await api.request("GET", `/days/${NEXT_DAY}/log`);
    expect(next.statusCode).toBe(200);
    expect(next.json().result.ranges_source).toBe("in_force");
    expect(calories(next.json())).toMatchObject({ minimum: 1900, maximum: 2300 });
    const ranges = await api.request("GET", `/target-ranges/on/${NEXT_DAY}`);
    expect(ranges.statusCode).toBe(200);
    expect(ranges.json().calories).toMatchObject({ minimum: 1900, maximum: 2300 });
    const onDay = await api.request("GET", `/target-ranges/on/${DAY}`);
    expect(onDay.statusCode).toBe(200);
    expect(onDay.json().calories).toMatchObject({ minimum: 1900, maximum: 2300 });
  });
});
