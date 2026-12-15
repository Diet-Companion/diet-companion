// API tests for closing days and open past days (REQ-011, REQ-016; IF-001@2.3.0) (S-QA-004). Each test starts its own
// API with the clock on a variable, builds all data through the API and moves the date by setting the variable.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const D_MINUS_2 = "2026-03-08";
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

// Moves the clock to another day and logs in again, in case the session has ended.
async function moveTo(date: string): Promise<void> {
  today = date;
  api.logout();
  await api.login();
}

// Calories 1800 to 2200, saved with the clock on the current day: that day is the first day of use.
async function setCalorieRange(): Promise<void> {
  const res = await api.request("PUT", "/target-ranges/calories", { minimum: 1800, maximum: 2200 });
  expect(res.statusCode).toBe(200);
}

// A product of 100 kcal per 100 g, so N grams are N kcal.
async function newProductId(): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, calories: 100 }));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function addEntry(day: string, productId: string, grams: number): Promise<string> {
  const res = await api.request("POST", `/days/${day}/log/entries`, { meal: "lunch", product_id: productId, grams });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function closeDayOf(day: string): Promise<any> {
  const res = await api.request("POST", `/days/${day}/close`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function logOf(day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/log`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function listed(): Promise<any[]> {
  const res = await api.request("GET", "/days?limit=100");
  expect(res.statusCode).toBe(200);
  return res.json().items;
}

function calories(sheet: any): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === "calories");
}

function entryOf(sheet: any, id: string): any {
  return (sheet.meals as any[]).flatMap((m) => m.entries as any[]).find((e) => e.id === id);
}

function itemOf(items: any[], date: string): any {
  return items.find((i) => i.date === date);
}

// Given: day D is today with one 1300 kcal entry, and is closed.
async function closedDayAt1300(): Promise<{ productId: string; entryId: string }> {
  await setCalorieRange();
  const productId = await newProductId();
  const entryId = await addEntry(D, productId, 1300);
  await closeDayOf(D);
  return { productId, entryId };
}

describe("closing a day (REQ-011)", () => {
  // cites: REQ-011/AC-001, IF-001@2.3.0#closeDay, IF-001@2.3.0#DaySheet
  it("closes open day D with log entries and fixes its totals and result", async () => {
    await setCalorieRange();
    const productId = await newProductId();
    await addEntry(D, productId, 1300);
    const sheet = await closeDayOf(D);
    expect(sheet.closed).toBe(true);
    expect(typeof sheet.closed_at).toBe("string");
    expect(sheet.editable).toBe(false);
    expect(calories(sheet)).toMatchObject({ total: 1300, minimum: 1800, maximum: 2200, status: "yellow" });
    const again = await logOf(D);
    expect(again.closed).toBe(true);
    expect(again.result.ranges_source).toBe("closed_copy");
    expect(calories(again)).toMatchObject({ total: 1300, minimum: 1800, maximum: 2200, status: "yellow" });
  });

  // cites: REQ-011/AC-002, IF-001@2.3.0#getDayLog
  it("leaves day D open when the date moves to D+1 and D was not closed", async () => {
    await setCalorieRange();
    const productId = await newProductId();
    await addEntry(D, productId, 1300);
    await moveTo(D_PLUS_1);
    const sheet = await logOf(D);
    expect(sheet.closed).toBe(false);
    expect(sheet.closed_at).toBeNull();
    expect(sheet.editable).toBe(true);
    expect(calories(sheet)).toMatchObject({ total: 1300 });
  });

  // cites: REQ-011/AC-003, IF-001@2.3.0#changeLogEntry, IF-001@2.3.0#getDayLog
  it("refuses a change to a log entry of closed day D and keeps the total at 1300", async () => {
    const { entryId } = await closedDayAt1300();
    const changed = await api.request("PATCH", `/days/${D}/log/entries/${entryId}`, { grams: 2000 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().code).toBe("day.closed");
    const sheet = await logOf(D);
    expect(calories(sheet)).toMatchObject({ total: 1300, status: "yellow" });
    expect(entryOf(sheet, entryId).grams).toBe(1300);
  });

  // cites: REQ-011/AC-008, IF-001@2.3.0#closeDay
  it("closes day D when D is today and has not ended", async () => {
    await setCalorieRange();
    const productId = await newProductId();
    await addEntry(D, productId, 1300);
    const sheet = await closeDayOf(D);
    expect(sheet.date).toBe(D);
    expect(sheet.today).toBe(D);
    expect(sheet.closed).toBe(true);
    expect(calories(sheet)).toMatchObject({ total: 1300 });
  });

  // cites: REQ-011/AC-010, IF-001@2.3.0#closeDay
  it("closes an open day with no log entries", async () => {
    await setCalorieRange();
    const sheet = await closeDayOf(D);
    expect(sheet.closed).toBe(true);
    expect(typeof sheet.closed_at).toBe("string");
    expect(calories(sheet)).toMatchObject({ total: 0, minimum: 1800, maximum: 2200, status: "yellow" });
  });
});

describe("editing an open past day (REQ-011/AC-007)", () => {
  // Given: day D-2 has one 1000 g entry and the date is D, so D-2 is a date before today and not closed.
  async function openPastDay(): Promise<{ productId: string; entryId: string }> {
    await moveTo(D_MINUS_2);
    await setCalorieRange();
    const productId = await newProductId();
    const entryId = await addEntry(D_MINUS_2, productId, 1000);
    await moveTo(D);
    expect(calories(await logOf(D_MINUS_2))).toMatchObject({ total: 1000, status: "yellow" });
    return { productId, entryId };
  }

  // cites: REQ-011/AC-007, IF-001@2.3.0#addLogEntry
  it("adds a log entry to open day D-2 and recalculates its totals and result", async () => {
    const { productId } = await openPastDay();
    await addEntry(D_MINUS_2, productId, 1000);
    const sheet = await logOf(D_MINUS_2);
    expect(sheet.closed).toBe(false);
    expect(calories(sheet)).toMatchObject({ total: 2000, status: "green" });
  });

  // cites: REQ-011/AC-007, IF-001@2.3.0#changeLogEntry
  it("changes a log entry of open day D-2 and recalculates its totals and result", async () => {
    const { entryId } = await openPastDay();
    const changed = await api.request("PATCH", `/days/${D_MINUS_2}/log/entries/${entryId}`, { grams: 2000 });
    expect(changed.statusCode).toBe(200);
    const sheet = await logOf(D_MINUS_2);
    expect(sheet.closed).toBe(false);
    expect(calories(sheet)).toMatchObject({ total: 2000, status: "green" });
  });

  // cites: REQ-011/AC-007, IF-001@2.3.0#removeLogEntry
  it("removes a log entry of open day D-2 and recalculates its totals and result", async () => {
    const { productId, entryId } = await openPastDay();
    const second = await addEntry(D_MINUS_2, productId, 1500);
    expect(calories(await logOf(D_MINUS_2))).toMatchObject({ total: 2500, status: "red" });
    const removed = await api.request("DELETE", `/days/${D_MINUS_2}/log/entries/${second}`);
    expect(removed.statusCode).toBe(204);
    const sheet = await logOf(D_MINUS_2);
    expect(sheet.closed).toBe(false);
    expect(entryOf(sheet, entryId)).toBeDefined();
    expect(entryOf(sheet, second)).toBeUndefined();
    expect(calories(sheet)).toMatchObject({ total: 1000, status: "yellow" });
  });
});

describe("a closed day stays closed (REQ-016/AC-002)", () => {
  // cites: REQ-016/AC-002, R-013, IF-001@2.3.0#changeLogEntry
  it("refuses a change to closed day D, which stays closed", async () => {
    const { entryId } = await closedDayAt1300();
    await moveTo(D_PLUS_1);
    const changed = await api.request("PATCH", `/days/${D}/log/entries/${entryId}`, { grams: 500 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().code).toBe("day.closed");
    const sheet = await logOf(D);
    expect(sheet.closed).toBe(true);
    expect(sheet.editable).toBe(false);
    expect(entryOf(sheet, entryId).grams).toBe(1300);
  });

  // cites: REQ-016/AC-002, R-013, IF-001@2.3.0#addLogEntry
  it("refuses a new log entry on closed day D", async () => {
    const { productId, entryId } = await closedDayAt1300();
    await moveTo(D_PLUS_1);
    const res = await api.request("POST", `/days/${D}/log/entries`, { meal: "lunch", product_id: productId, grams: 100 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    const sheet = await logOf(D);
    expect(sheet.meals.flatMap((m: any) => m.entries)).toHaveLength(1);
    expect(entryOf(sheet, entryId)).toBeDefined();
  });

  // cites: REQ-016/AC-002, R-013, IF-001@2.3.0#removeLogEntry
  it("refuses removing a log entry of closed day D", async () => {
    const { entryId } = await closedDayAt1300();
    const res = await api.request("DELETE", `/days/${D}/log/entries/${entryId}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    const sheet = await logOf(D);
    expect(entryOf(sheet, entryId)).toBeDefined();
    expect(calories(sheet)).toMatchObject({ total: 1300 });
  });

  // cites: REQ-016/AC-002, R-013, IF-001@2.3.0#closeDay
  it("does not reopen closed day D: closing it again is refused and it stays closed", async () => {
    await closedDayAt1300();
    const again = await api.request("POST", `/days/${D}/close`);
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("day.closed");
    expect((await logOf(D)).closed).toBe(true);
  });
});

describe("open past days in the list of days (REQ-016)", () => {
  // cites: REQ-016/AC-003, IF-001@2.3.0#addPlanEntry, IF-001@2.3.0#getDayPlan, IF-001@2.3.0#getDayLog, IF-001@2.3.0#listDays
  it("keeps day D open after it has passed with a plan and nothing logged", async () => {
    await setCalorieRange();
    const productId = await newProductId();
    const planned = await api.request("POST", `/days/${D}/plan/entries`, { meal: "lunch", product_id: productId, grams: 200 });
    expect(planned.statusCode).toBe(201);
    await moveTo(D_PLUS_2);
    const log = await logOf(D);
    expect(log.closed).toBe(false);
    expect(log.closed_at).toBeNull();
    const plan = await api.request("GET", `/days/${D}/plan`);
    expect(plan.statusCode).toBe(200);
    expect(plan.json().closed).toBe(false);
    expect(itemOf(await listed(), D)).toMatchObject({ state: "open", closed_at: null });
  });

  // cites: REQ-016/AC-004, IF-001@2.3.0#listDays, IF-001@2.3.0#DayListItem
  it("lists day D, before today and not closed, as open", async () => {
    await moveTo(D_MINUS_1);
    await setCalorieRange();
    await moveTo(D);
    const item = itemOf(await listed(), D_MINUS_1);
    expect(item).toMatchObject({ state: "open", open_past: true, closed_at: null });
  });

  // cites: REQ-016/AC-005, IF-001@2.3.0#listDays, IF-001@2.3.0#getOpenDays
  it("lists closed day D as closed and does not list it among the open days", async () => {
    await moveTo(D_MINUS_1);
    await setCalorieRange();
    await closeDayOf(D_MINUS_1);
    await moveTo(D);
    const item = itemOf(await listed(), D_MINUS_1);
    expect(item).toMatchObject({ state: "closed", open_past: false });
    expect(typeof item.closed_at).toBe("string");
    const open = await api.request("GET", `/days/open?before=${D}`);
    expect(open.statusCode).toBe(200);
    expect(open.json().days).toStrictEqual([]);
  });

  // cites: REQ-016/AC-006, R-013, IF-001@2.3.0#closeDay, IF-001@2.3.0#getOpenDays, IF-001@2.3.0#listDays
  it("closing day D leaves day D-1 open", async () => {
    await moveTo(D_MINUS_1);
    await setCalorieRange();
    await moveTo(D);
    const sheet = await closeDayOf(D);
    expect(sheet.closed).toBe(true);
    const items = await listed();
    expect(itemOf(items, D)).toMatchObject({ state: "closed" });
    expect(itemOf(items, D_MINUS_1)).toMatchObject({ state: "open", open_past: true });
    const open = await api.request("GET", `/days/open?before=${D_PLUS_1}`);
    expect(open.statusCode).toBe(200);
    expect(open.json().days).toStrictEqual([D_MINUS_1]);
  });
});
