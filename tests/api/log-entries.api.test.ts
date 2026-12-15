// API tests for logging what was eaten (S-QA-004): REQ-014/AC-003, AC-005, AC-006, AC-007, AC-008, AC-009, AC-011 and the
// refusals of addLogEntry in IF-001@2.3.0. Each test starts its own API with the clock on a variable (today is day D),
// builds all its data through the API and logs in again, so no closed day is shared between tests.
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

function unique(label: string): string {
  return `${label} ${randomUUID().slice(0, 8)}`;
}

async function createProduct(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod"), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function planEntry(day: string, meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${day}/plan/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

async function logEntry(day: string, body: Record<string, unknown>): Promise<any> {
  return api.request("POST", `/days/${day}/log/entries`, body);
}

async function dayLog(day: string): Promise<any> {
  const res = await api.request("GET", `/days/${day}/log`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function mealOf(sheet: any, meal: string): any {
  const found = (sheet.meals as any[]).find((m) => m.meal === meal);
  expect(found).toBeDefined();
  return found;
}

function entriesOf(sheet: any, meal: string): any[] {
  return mealOf(sheet, meal).entries;
}

function total(sheet: any, nutrient: string): number {
  const found = (sheet.result.nutrients as any[]).find((n) => n.nutrient === nutrient);
  expect(found).toBeDefined();
  return found.total;
}

// Every field the Entry schema of IF-001@2.3.0 names.
const ENTRY_FIELDS = [
  "id",
  "meal",
  "position",
  "product",
  "dish",
  "grams",
  "pieces",
  "weight_grams",
  "suggested",
  "edited",
  "by_assistant",
];

// Reads the log of the day, runs the refused request, and checks the log is the same as before.
async function expectRefusedAndUnchanged(
  day: string,
  body: Record<string, unknown>,
  status: number,
  code: string,
): Promise<any> {
  const before = await dayLog(day);
  const res = await logEntry(day, body);
  expect(res.statusCode).toBe(status);
  expect(res.json().code).toBe(code);
  expect(await dayLog(day)).toStrictEqual(before);
  return res.json();
}

describe("logging what was eaten (REQ-014)", () => {
  // cites: REQ-014/AC-003, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#getDayLog
  it("lunch has a plan: logging 200 g of soup at lunch gives a lunch log with only the soup", async () => {
    const rice = await createProduct();
    const soup = await createProduct({ name: unique("soup") });
    await planEntry(D, "lunch", rice.id, 100);
    expect(mealOf(await dayLog(D), "lunch").has_plan).toBe(true);
    const res = await logEntry(D, { meal: "lunch", product_id: soup.id, grams: 200 });
    expect(res.statusCode).toBe(201);
    const lunch = entriesOf(await dayLog(D), "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(soup.id);
    expect(lunch[0]).toMatchObject({ meal: "lunch", grams: 200, pieces: null });
  });

  // cites: REQ-014/AC-005, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#getDayLog
  it("a dish that isn't in the catalog: logging two of its products one by one gives one entry per product with its own amount", async () => {
    const first = await createProduct();
    const second = await createProduct();
    const a = await logEntry(D, { meal: "dinner", product_id: first.id, grams: 80 });
    expect(a.statusCode).toBe(201);
    const b = await logEntry(D, { meal: "dinner", product_id: second.id, grams: 150 });
    expect(b.statusCode).toBe(201);
    const dinner = entriesOf(await dayLog(D), "dinner");
    expect(dinner).toHaveLength(2);
    const ofFirst = dinner.find((e) => e.product.id === first.id);
    const ofSecond = dinner.find((e) => e.product.id === second.id);
    expect(ofFirst).toMatchObject({ grams: 80, pieces: null });
    expect(ofSecond).toMatchObject({ grams: 150, pieces: null });
  });

  // cites: REQ-014/AC-006, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#Entry, IF-001@2.3.0#getDayLog
  it("breakfast plan holds only oatmeal: logging 50 g chocolate at breakfast is saved, with no limit or warning in the response", async () => {
    const oatmeal = await createProduct();
    const chocolate = await createProduct();
    await planEntry(D, "breakfast", oatmeal.id, 60);
    const res = await logEntry(D, { meal: "breakfast", product_id: chocolate.id, grams: 50 });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.code).toBeUndefined();
    for (const key of Object.keys(body)) expect(ENTRY_FIELDS).toContain(key);
    const breakfast = entriesOf(await dayLog(D), "breakfast");
    expect(breakfast).toHaveLength(1);
    expect(breakfast[0]).toMatchObject({ id: body.id, grams: 50, pieces: null });
    expect(breakfast[0].product.id).toBe(chocolate.id);
  });

  // cites: REQ-014/AC-007, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#getDayLog
  it("an apple is planned for brunch: logged at lunch, the entry is at lunch and not at brunch", async () => {
    const apple = await createProduct();
    await planEntry(D, "brunch", apple.id, 120);
    const res = await logEntry(D, { meal: "lunch", product_id: apple.id, grams: 120 });
    expect(res.statusCode).toBe(201);
    expect(res.json().meal).toBe("lunch");
    const sheet = await dayLog(D);
    const lunch = entriesOf(sheet, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(apple.id);
    expect(entriesOf(sheet, "brunch")).toHaveLength(0);
  });

  // cites: REQ-014/AC-008, R-007, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#Entry, IF-001@2.3.0#getDayLog
  it("an egg has a piece weight of 50 g: logging 2 eggs gives an entry of 100 g with nutrients from the catalog values of the egg", async () => {
    const egg = await createProduct({ piece_weight: 50, calories: 120, protein: 12, fat: 6 });
    const res = await logEntry(D, { meal: "breakfast", product_id: egg.id, pieces: 2 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ pieces: 2, grams: null, weight_grams: 100 });
    const sheet = await dayLog(D);
    const breakfast = entriesOf(sheet, "breakfast");
    expect(breakfast).toHaveLength(1);
    expect(breakfast[0]).toMatchObject({ pieces: 2, grams: null, weight_grams: 100 });
    expect(total(sheet, "calories")).toBe(120);
    expect(total(sheet, "protein")).toBe(12);
    expect(total(sheet, "fat")).toBe(6);
  });

  // cites: REQ-014/AC-009, R-007, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("a product has no piece weight: logging it in pieces is refused with entry.invalid and nothing is saved", async () => {
    const flour = await createProduct();
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: flour.id, pieces: 3 }, 400, "entry.invalid");
    expect(body.reasons).toContain("piece_without_weight");
    expect(entriesOf(await dayLog(D), "lunch")).toHaveLength(0);
  });

  // cites: REQ-014/AC-011, R-013, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#closeDay, IF-001@2.3.0#getDayLog
  it("day D is closed: adding an entry is refused with day.closed and the log of D is unchanged", async () => {
    const first = await createProduct();
    const second = await createProduct();
    const added = await logEntry(D, { meal: "lunch", product_id: first.id, grams: 100 });
    expect(added.statusCode).toBe(201);
    const closed = await api.request("POST", `/days/${D}/close`);
    expect(closed.statusCode).toBe(200);
    api.logout();
    await api.login();
    await expectRefusedAndUnchanged(D, { meal: "dinner", product_id: second.id, grams: 50 }, 409, "day.closed");
    expect(entriesOf(await dayLog(D), "dinner")).toHaveLength(0);
  });
});

describe("refusals of addLogEntry (IF-001@2.3.0)", () => {
  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#getDayLog
  it("refuses a day after today with log.day_out_of_range and leaves the log of that day unchanged", async () => {
    const product = await createProduct();
    await expectRefusedAndUnchanged(D_PLUS_1, { meal: "lunch", product_id: product.id, grams: 100 }, 422, "log.day_out_of_range");
    expect(entriesOf(await dayLog(D_PLUS_1), "lunch")).toHaveLength(0);
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#getDayLog
  it("refuses a body with a dish_id with request.invalid and leaves the log unchanged", async () => {
    const product = await createProduct();
    const dishRes = await api.request("POST", "/dishes", {
      name: unique("dish"),
      lines: [{ product_id: product.id, grams: 100 }],
    });
    expect(dishRes.statusCode).toBe(201);
    await expectRefusedAndUnchanged(D, { meal: "dinner", dish_id: dishRes.json().id }, 400, "request.invalid");
    expect(entriesOf(await dayLog(D), "dinner")).toHaveLength(0);
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses an amount of 0 grams with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct();
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: product.id, grams: 0 }, 400, "entry.invalid");
    expect(body.reasons).toContain("amount_invalid");
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses an amount of 0 pieces with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct({ piece_weight: 50 });
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: product.id, pieces: 0 }, 400, "entry.invalid");
    expect(body.reasons).toContain("amount_invalid");
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses an amount in grams that isn't a whole number with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct();
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: product.id, grams: 150.5 }, 400, "entry.invalid");
    expect(body.reasons).toContain("amount_invalid");
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses an amount in pieces that isn't a whole number with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct({ piece_weight: 50 });
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: product.id, pieces: 1.5 }, 400, "entry.invalid");
    expect(body.reasons).toContain("amount_invalid");
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses both grams and pieces with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct({ piece_weight: 50 });
    const body = await expectRefusedAndUnchanged(
      D,
      { meal: "lunch", product_id: product.id, grams: 100, pieces: 2 },
      400,
      "entry.invalid",
    );
    expect(body.reasons).toContain("amount_missing");
  });

  // cites: IF-001@2.3.0#addLogEntry, IF-001@2.3.0#NewEntry, IF-001@2.3.0#EntryInvalid, IF-001@2.3.0#getDayLog
  it("refuses neither grams nor pieces with entry.invalid and leaves the log unchanged", async () => {
    const product = await createProduct();
    const body = await expectRefusedAndUnchanged(D, { meal: "lunch", product_id: product.id }, 400, "entry.invalid");
    expect(body.reasons).toContain("amount_missing");
  });
});
