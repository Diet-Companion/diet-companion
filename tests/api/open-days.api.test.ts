// API tests for the reminder to close open days: the open days getOpenDays returns (REQ-011, REQ-013; IF-001@2.3.0)
// (S-QA-004). Each test starts its own app with the clock on a variable, because the first day of use depends on
// everything saved. All data is built through the API and is made up.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D_MINUS_2 = "2026-03-08";
const D_MINUS_1 = "2026-03-09";
const D = "2026-03-10";
const D_PLUS_1 = "2026-03-11";
const D_PLUS_5 = "2026-03-15";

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

// Moves the clock to another day and logs in again, in case the session has ended.
async function moveTo(date: string): Promise<void> {
  today = date;
  api.logout();
  await api.login();
}

// Saves a calorie range with the clock on the given day: that day is the first day of use. Ends with the clock on D.
async function startUseOn(firstDay: string): Promise<void> {
  await moveTo(firstDay);
  const res = await api.request("PUT", "/target-ranges/calories", { minimum: 1800, maximum: 2200 });
  expect(res.statusCode).toBe(200);
  await moveTo(D);
}

async function closeDayOf(day: string): Promise<void> {
  const res = await api.request("POST", `/days/${day}/close`);
  expect(res.statusCode).toBe(200);
}

async function openDaysBefore(date: string): Promise<any> {
  const res = await api.request("GET", `/days/open?before=${date}`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function newProductId(): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, calories: 100 }));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function planEntry(day: string): Promise<number> {
  const productId = await newProductId();
  const res = await api.request("POST", `/days/${day}/plan/entries`, { meal: "lunch", product_id: productId, grams: 200 });
  return res.statusCode;
}

describe("the open days for the reminder to close open days (REQ-011)", () => {
  // cites: REQ-011/AC-004, IF-001@2.3.0#getOpenDays
  it("lists D-2, D-1 and D, oldest first, before D+1 when none is closed", async () => {
    await startUseOn(D_MINUS_2);
    const body = await openDaysBefore(D_PLUS_1);
    expect(body.days).toStrictEqual([D_MINUS_2, D_MINUS_1, D]);
    expect(body.before).toBe(D_PLUS_1);
  });

  // cites: REQ-011/AC-006, REQ-013/AC-002, IF-001@2.3.0#getOpenDays, IF-001@2.3.0#addPlanEntry
  it("lists no open day before D+1 when every day from the first day of use to D is closed, and saves a plan entry for D+1", async () => {
    await startUseOn(D_MINUS_2);
    await closeDayOf(D_MINUS_2);
    await closeDayOf(D_MINUS_1);
    await closeDayOf(D);
    const body = await openDaysBefore(D_PLUS_1);
    expect(body.days).toStrictEqual([]);
    expect(await planEntry(D_PLUS_1)).toBe(201);
  });

  // cites: REQ-011/AC-011, IF-001@2.3.0#getOpenDays, IF-001@2.3.0#addPlanEntry
  it("lists no day before D when the first day of use is D and none is closed, and saves a plan entry for D", async () => {
    await startUseOn(D);
    const body = await openDaysBefore(D);
    expect(body.days).toStrictEqual([]);
    expect(await planEntry(D)).toBe(201);
  });

  // cites: REQ-011/AC-012, REQ-013/AC-002, IF-001@2.3.0#getOpenDays, IF-001@2.3.0#addPlanEntry
  it("lists open day D before D+1 and still saves a plan entry for D+1", async () => {
    await startUseOn(D);
    const body = await openDaysBefore(D_PLUS_1);
    expect(body.days).toStrictEqual([D]);
    expect(await planEntry(D_PLUS_1)).toBe(201);
  });

  // cites: REQ-011/AC-013, IF-001@2.3.0#getOpenDays, IF-001@2.3.0#addPlanEntry
  it("lists only open D-2 before D when D-1 is closed, and still saves a plan entry for D", async () => {
    await startUseOn(D_MINUS_2);
    await closeDayOf(D_MINUS_1);
    const body = await openDaysBefore(D);
    expect(body.days).toStrictEqual([D_MINUS_2]);
    expect(await planEntry(D)).toBe(201);
  });
});

describe("planning the next day while earlier days are open (REQ-013)", () => {
  // cites: REQ-013/AC-003, R-013, IF-001@2.3.0#addPlanEntry
  it("saves a plan entry for D+1 when D-1 and D are both open", async () => {
    await startUseOn(D_MINUS_1);
    expect(await planEntry(D_PLUS_1)).toBe(201);
  });
});

describe("the before date of the open days (IF-001@2.3.0)", () => {
  // cites: IF-001@2.3.0#getOpenDays
  it("lists no day after today for a date later than D+1", async () => {
    await startUseOn(D_MINUS_2);
    const body = await openDaysBefore(D_PLUS_5);
    expect(body.days).toStrictEqual([D_MINUS_2, D_MINUS_1, D]);
  });

  // cites: IF-001@2.3.0#getOpenDays
  it("refuses a missing date with 400", async () => {
    await startUseOn(D);
    const res = await api.request("GET", "/days/open");
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("request.invalid");
  });

  // cites: IF-001@2.3.0#getOpenDays
  it("refuses a date that is not a calendar date with 400", async () => {
    await startUseOn(D);
    for (const bad of ["2026-02-30", "not-a-date"]) {
      const res = await api.request("GET", `/days/open?before=${bad}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
  });
});
