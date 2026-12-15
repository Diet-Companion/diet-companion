// API tests for REQ-009/AC-002 to AC-010: setting and changing the daily target ranges (S-QA-004). Each test starts its
// own API with the clock on a variable, creates its own product, and builds all data through the API.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D_MINUS_1 = "2026-03-09";
const D = "2026-03-10";
const D_PLUS_1 = "2026-03-11";
const SAVE_DAY = "2026-03-12";
const FRIDAY = "2026-03-13";
// Saturdays.
const SATURDAY = "2026-03-14";
const NEXT_SATURDAY = "2026-03-21";
const PAST_SATURDAY = "2026-03-07";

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

// Moves the clock to another day and logs in again, because the session may have ended.
async function moveTo(day: string): Promise<void> {
  today = day;
  await api.login();
}

async function setRange(nutrient: string, body: Record<string, unknown>): Promise<any> {
  return api.request("PUT", `/target-ranges/${nutrient}`, body);
}

function calories(sheet: any): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === "calories");
}

// Logs 900 g of a 250 kcal per 100 g product on a day: 2250 kcal.
async function log2250(day: string): Promise<void> {
  const created = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, calories: 250 }));
  expect(created.statusCode).toBe(201);
  const added = await api.request("POST", `/days/${day}/log/entries`, {
    meal: "lunch",
    product_id: created.json().id,
    grams: 900,
  });
  expect(added.statusCode).toBe(201);
}

describe("saving a target range", () => {
  // cites: REQ-009/AC-002, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("refuses calories 2000 to 1800 and keeps 1800 to 2200 in force", async () => {
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    const refused = await setRange("calories", { minimum: 2000, maximum: 1800 });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe("target.range_inverted");
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.statusCode).toBe(200);
    expect(ranges.json().calories).toMatchObject({ minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-009/AC-003, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("refuses protein with a minimum of 80 and no maximum, and saves nothing", async () => {
    const refused = await setRange("protein", { minimum: 80 });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().code).toBe("target.values_missing");
    expect(refused.json().missing).toEqual(["maximum"]);
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.statusCode).toBe(200);
    expect(ranges.json().protein).toBe(null);
  });

  // cites: REQ-009/AC-004, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("saves fat 70 to 70", async () => {
    const saved = await setRange("fat", { minimum: 70, maximum: 70 });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ nutrient: "fat", minimum: 70, maximum: 70 });
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.json().fat).toMatchObject({ minimum: 70, maximum: 70 });
  });

  // cites: REQ-009/AC-009, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("saves calories 0 to 2200", async () => {
    const saved = await setRange("calories", { minimum: 0, maximum: 2200 });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ nutrient: "calories", minimum: 0, maximum: 2200 });
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.json().calories).toMatchObject({ minimum: 0, maximum: 2200 });
  });

  // cites: REQ-009/AC-010, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("refuses a minimum of -1 and keeps the previous range in force", async () => {
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    const refused = await setRange("calories", { minimum: -1, maximum: 2200 });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe("target.value_invalid");
    expect(refused.json().invalid).toEqual(["minimum"]);
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.json().calories).toMatchObject({ minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-009/AC-010, R-011, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges
  it("refuses a limit of 1800.5 and keeps the previous range in force", async () => {
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    const refused = await setRange("calories", { minimum: 1800, maximum: 1800.5 });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe("target.value_invalid");
    expect(refused.json().invalid).toEqual(["maximum"]);
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.json().calories).toMatchObject({ minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-009/AC-008, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRanges, IF-001@2.3.0#TargetRanges
  it("refuses a salt range, and only calories, protein and fat have ranges", async () => {
    const refused = await setRange("salt", { minimum: 1, maximum: 6 });
    expect(refused.statusCode).toBe(404);
    expect(refused.json().code).toBe("target.nutrient_unknown");
    const ranges = await api.request("GET", "/target-ranges");
    expect(ranges.statusCode).toBe(200);
    expect("salt" in ranges.json()).toBe(false);
    expect(ranges.json().calories).toBe(null);
  });
});

describe("changing a target range", () => {
  // cites: REQ-009/AC-005, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("compares day D, with its total of 2250, with 1900 to 2300 after the change on D", async () => {
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    await log2250(D);
    const changed = await setRange("calories", { minimum: 1900, maximum: 2300 });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ minimum: 1900, maximum: 2300, effective_from: D });
    const res = await api.request("GET", `/days/${D}/log`);
    expect(res.statusCode).toBe(200);
    expect(calories(res.json())).toMatchObject({ total: 2250, minimum: 1900, maximum: 2300, status: "green" });
  });

  // cites: REQ-009/AC-005, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getDayLog
  it("compares the next day with 1900 to 2300 after the change on D", async () => {
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    await log2250(D);
    expect((await setRange("calories", { minimum: 1900, maximum: 2300 })).statusCode).toBe(200);
    await moveTo(D_PLUS_1);
    const res = await api.request("GET", `/days/${D_PLUS_1}/log`);
    expect(res.statusCode).toBe(200);
    expect(calories(res.json())).toMatchObject({ minimum: 1900, maximum: 2300 });
  });

  // cites: REQ-009/AC-006, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("keeps day D-1 at 2250 red against 1800 to 2200 after the change on D", async () => {
    await moveTo(D_MINUS_1);
    expect((await setRange("calories", { minimum: 1800, maximum: 2200 })).statusCode).toBe(200);
    await log2250(D_MINUS_1);
    const before = await api.request("GET", `/days/${D_MINUS_1}/log`);
    expect(calories(before.json())).toMatchObject({ total: 2250, minimum: 1800, maximum: 2200, status: "red" });
    await moveTo(D);
    expect((await setRange("calories", { minimum: 1900, maximum: 2300 })).statusCode).toBe(200);
    const res = await api.request("GET", `/days/${D_MINUS_1}/log`);
    expect(res.statusCode).toBe(200);
    expect(calories(res.json())).toMatchObject({ total: 2250, minimum: 1800, maximum: 2200, status: "red" });
    const ranges = await api.request("GET", `/target-ranges/on/${D_MINUS_1}`);
    expect(ranges.statusCode).toBe(200);
    expect(ranges.json().calories).toMatchObject({ minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-009/AC-007, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getTargetRangesOn
  it("ignores a date and a weekday sent with a save: the range is effective from today", async () => {
    await moveTo(SAVE_DAY);
    const saved = await setRange("calories", { minimum: 1800, maximum: 2200, date: SATURDAY, weekday: "saturday" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ minimum: 1800, maximum: 2200, effective_from: SAVE_DAY });
    const past = await api.request("GET", `/target-ranges/on/${PAST_SATURDAY}`);
    expect(past.statusCode).toBe(200);
    expect(past.json().calories).toBe(null);
  });

  // cites: REQ-009/AC-007, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getDayLog, IF-001@2.3.0#NutrientResult
  it("compares a Saturday with 1800 to 2200 like other days", async () => {
    await moveTo(SAVE_DAY);
    const body = { minimum: 1800, maximum: 2200, date: SATURDAY, weekday: "saturday" };
    expect((await setRange("calories", body)).statusCode).toBe(200);
    await moveTo(SATURDAY);
    for (const day of [FRIDAY, SATURDAY, NEXT_SATURDAY]) {
      const res = await api.request("GET", `/days/${day}/log`);
      expect(res.statusCode).toBe(200);
      expect(calories(res.json())).toMatchObject({ minimum: 1800, maximum: 2200 });
    }
  });
});
