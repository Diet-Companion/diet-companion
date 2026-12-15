// API tests for scaling the weekly shopping plan by the daily balance (S-QA-004): REQ-018/AC-011, AC-015, AC-021,
// AC-022, AC-023, AC-025, AC-029, AC-030, AC-031, AC-033, AC-034 and AC-036 with IF-001@2.3.0.
// The planning day is Saturday 2026-12-12 (the clock seam), so the history window is 2026-11-14 to 2026-12-11. Every
// test starts its own API, sets its protein range and balance, creates its own products, logs meals in all four weeks
// of the window through addLogEntry, and starts the plan. The history is the meal log, so nothing is written to a
// store directly. The logged grams of a product are the same in each of the four weeks, so its average weekly grams
// are those grams. Not tested here: the second line of REQ-018/AC-033 (the app proposes no other balance on screen),
// which is client-tested.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const PLANNING_DAY = new Date("2026-12-12T12:00:00Z");
// One day in each of the four complete Saturday-to-Friday weeks of the window.
const HISTORY_DAYS = ["2026-11-14", "2026-11-21", "2026-11-28", "2026-12-05"];

let api: Api;

beforeEach(async () => {
  api = await startApi({ now: () => PLANNING_DAY });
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

async function setProteinRange(minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", "/target-ranges/protein", { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

interface Shares {
  breakfast: number;
  brunch: number;
  lunch: number;
  afternoon_snack: number;
  dinner: number;
}

async function setProteinBalance(shares: Shares): Promise<void> {
  const res = await api.request("PUT", "/shopping/balance/protein", { shares });
  expect(res.statusCode).toBe(200);
}

/** Logs the same grams of a product at a meal on one day in each of the four weeks of the window. */
async function logEveryWeek(productId: string, meal: string, grams: number): Promise<void> {
  for (const day of HISTORY_DAYS) {
    const res = await api.request("POST", `/days/${day}/log/entries`, { meal, product_id: productId, grams });
    expect(res.statusCode).toBe(201);
  }
}

async function startPlan(): Promise<any> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
  return res.json();
}

function entriesOf(plan: any, productId: string): any[] {
  return (plan.entries as any[]).filter((e) => e.product.id === productId);
}

describe("shopping plan scaled by the daily balance", () => {
  // cites: REQ-018/AC-011, IF-001@2.3.0#setDailyBalance, IF-001@2.3.0#getDailyBalance
  it("protein 20% for each of the 5 meals is saved and is the same when read back", async () => {
    const shares = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };
    const saved = await api.request("PUT", "/shopping/balance/protein", { shares });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toStrictEqual(shares);
    const read = await api.request("GET", "/shopping/balance");
    expect(read.statusCode).toBe(200);
    expect(read.json().protein).toStrictEqual(shares);
  });

  // cites: REQ-018/AC-015, R-015, IF-001@2.3.0#startShoppingPlan
  it("daily protein 100 to 140 g and dinner 30% give a weekly protein target for dinner of 210 to 294 g", async () => {
    await setProteinRange(100, 140);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const plan = await startPlan();
    const dinner = (plan.meal_targets as any[]).find((t) => t.meal === "dinner" && t.nutrient === "protein");
    expect(dinner).toBeDefined();
    expect(dinner.minimum).toBe(210);
    expect(dinner.maximum).toBe(294);
  });

  // cites: REQ-018/AC-021, R-016, R-018, IF-001@2.3.0#startShoppingPlan
  it("with range 100 to 140 g and dinner 30%, dinner products A 700 g and B 1000 g are suggested at 840 g and 1200 g", async () => {
    // Dinner protein to reach: 7 x 120 x 30% = 252 g. History: A 700 g x 20/100 = 140 g, B 1000 g x 7/100 = 70 g,
    // so 210 g. Factor 252 / 210 = 1.2: A 700 x 1.2 = 840 g, B 1000 x 1.2 = 1200 g.
    await setProteinRange(100, 140);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const a = await createProduct({ protein: 20 });
    const b = await createProduct({ protein: 7 });
    await logEveryWeek(a.id, "dinner", 700);
    await logEveryWeek(b.id, "dinner", 1000);
    const plan = await startPlan();
    expect(plan.entries).toHaveLength(2);
    expect(entriesOf(plan, a.id)[0].grams).toBe(840);
    expect(entriesOf(plan, b.id)[0].grams).toBe(1200);
  });

  // cites: REQ-018/AC-022, R-016, IF-001@2.3.0#startShoppingPlan
  it("an afternoon snack history of only Z with 0 g protein, 1400 g a week, suggests Z at 1400 g", async () => {
    await setProteinRange(100, 140);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const z = await createProduct({ protein: 0 });
    await logEveryWeek(z.id, "afternoon_snack", 1400);
    const plan = await startPlan();
    expect(plan.entries).toHaveLength(1);
    expect(entriesOf(plan, z.id)[0].grams).toBe(1400);
  });

  // cites: REQ-018/AC-023, R-019, IF-001@2.3.0#startShoppingPlan
  it("Y at 300 g for brunch and 200 g for the afternoon snack after scaling is one entry with 500 g", async () => {
    // Range 10 to 30, midpoint 20. Brunch 30%: 7 x 20 x 30% = 42 g protein; Y has 14 g per 100 g, brunch history
    // 100 g = 14 g, factor 3: 100 x 3 = 300 g. Afternoon snack 20%: 7 x 20 x 20% = 28 g; history 50 g = 7 g,
    // factor 4: 50 x 4 = 200 g. One entry: 300 + 200 = 500 g.
    await setProteinRange(10, 30);
    await setProteinBalance({ breakfast: 20, brunch: 30, lunch: 20, afternoon_snack: 20, dinner: 10 });
    const y = await createProduct({ protein: 14 });
    await logEveryWeek(y.id, "brunch", 100);
    await logEveryWeek(y.id, "afternoon_snack", 50);
    const plan = await startPlan();
    expect(entriesOf(plan, y.id)).toHaveLength(1);
    expect(entriesOf(plan, y.id)[0].grams).toBe(500);
  });

  // cites: REQ-018/AC-025, R-006, R-022, IF-001@2.3.0#startShoppingPlan
  it("a soft-deleted product in the dinner history is not suggested and its protein is not counted, so A is 1260 g", async () => {
    // Dinner protein to reach 7 x 120 x 30% = 252 g. A 700 g x 20/100 = 140 g (P, 600 g x 10/100 = 60 g, is not
    // counted): factor 252 / 140 = 1.8, A 700 x 1.8 = 1260 g.
    await setProteinRange(100, 140);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const a = await createProduct({ protein: 20 });
    const p = await createProduct({ protein: 10 });
    await logEveryWeek(a.id, "dinner", 700);
    await logEveryWeek(p.id, "dinner", 600);
    const deleted = await api.request("DELETE", `/products/${p.id}`);
    expect(deleted.statusCode).toBe(200);
    const plan = await startPlan();
    expect(entriesOf(plan, p.id)).toHaveLength(0);
    expect(plan.entries).toHaveLength(1);
    expect(entriesOf(plan, a.id)[0].grams).toBe(1260);
  });

  // cites: REQ-018/AC-029, R-023, IF-001@2.3.0#startShoppingPlan
  it("scaling that gives A 337.5 g, not counted by the piece, suggests A at 338 g", async () => {
    // Range 80 to 100, midpoint 90. Dinner 30%: 7 x 90 x 30% = 189 g protein. A has 56 g protein per 100 g, history
    // 100 g = 56 g, factor 189 / 56 = 3.375: 100 x 3.375 = 337.5 g, rounded half up to 338 g.
    await setProteinRange(80, 100);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const a = await createProduct({ protein: 56 });
    await logEveryWeek(a.id, "dinner", 100);
    const plan = await startPlan();
    expect(entriesOf(plan, a.id)).toHaveLength(1);
    expect(entriesOf(plan, a.id)[0].grams).toBe(338);
  });

  // cites: REQ-018/AC-030, R-003, R-023, IF-001@2.3.0#startShoppingPlan
  it("E counted by the piece, 50 g each, with scaling that gives 320 g is suggested as 7 pieces, 350 g", async () => {
    // Range 80 to 120, midpoint 100. Dinner 32%: 7 x 100 x 32% = 224 g protein. E has 70 g protein per 100 g, history
    // 100 g = 70 g, factor 224 / 70 = 3.2: 100 x 3.2 = 320 g. 320 / 50 = 6.4, rounded up to 7 pieces = 350 g.
    await setProteinRange(80, 120);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 8, dinner: 32 });
    const e = await createProduct({ protein: 70, piece_weight: 50 });
    await logEveryWeek(e.id, "dinner", 100);
    const plan = await startPlan();
    expect(entriesOf(plan, e.id)).toHaveLength(1);
    expect(entriesOf(plan, e.id)[0].pieces).toBe(7);
    expect(entriesOf(plan, e.id)[0].weight_grams).toBe(350);
  });

  // cites: REQ-018/AC-031, R-021, IF-001@2.3.0#startShoppingPlan
  it("with 0% protein for the afternoon snack, Y with 500 g a week is suggested at 500 g", async () => {
    await setProteinRange(100, 140);
    await setProteinBalance({ breakfast: 25, brunch: 25, lunch: 25, afternoon_snack: 0, dinner: 25 });
    const y = await createProduct({ protein: 5 });
    await logEveryWeek(y.id, "afternoon_snack", 500);
    const plan = await startPlan();
    expect(entriesOf(plan, y.id)).toHaveLength(1);
    expect(entriesOf(plan, y.id)[0].grams).toBe(500);
  });

  // cites: REQ-018/AC-033, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#getDailyBalance
  it("a saved dinner share of 30% stays 30% after a new plan although dinner gave 40% of the protein logged", async () => {
    // History protein per week: dinner D 200 g x 20/100 = 40 g, lunch L 300 g x 20/100 = 60 g, so dinner is 40%.
    const shares = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 };
    await setProteinRange(100, 140);
    await setProteinBalance(shares);
    const d = await createProduct({ protein: 20 });
    const l = await createProduct({ protein: 20 });
    await logEveryWeek(d.id, "dinner", 200);
    await logEveryWeek(l.id, "lunch", 300);
    await startPlan();
    const read = await api.request("GET", "/shopping/balance");
    expect(read.statusCode).toBe(200);
    expect(read.json().protein.dinner).toBe(30);
    expect(read.json().protein).toStrictEqual(shares);
  });

  // cites: REQ-018/AC-034, R-019, IF-001@2.3.0#startShoppingPlan
  it("Y at 300 g for brunch with no other history is one entry with 300 g and no 0 g entry", async () => {
    // Range 10 to 30, midpoint 20. Brunch 30%: 7 x 20 x 30% = 42 g protein. Y has 14 g per 100 g, history 100 g =
    // 14 g, factor 3: 100 x 3 = 300 g.
    await setProteinRange(10, 30);
    await setProteinBalance({ breakfast: 20, brunch: 30, lunch: 20, afternoon_snack: 20, dinner: 10 });
    const y = await createProduct({ protein: 14 });
    await logEveryWeek(y.id, "brunch", 100);
    const plan = await startPlan();
    expect(plan.entries).toHaveLength(1);
    expect(entriesOf(plan, y.id)).toHaveLength(1);
    expect(entriesOf(plan, y.id)[0].grams).toBe(300);
  });

  // cites: REQ-018/AC-036, R-003, R-023, IF-001@2.3.0#startShoppingPlan
  it("E counted by the piece, 50 g each, with scaling that gives 300 g is suggested as 6 pieces, 300 g", async () => {
    // Range 80 to 120, midpoint 100. Dinner 30%: 7 x 100 x 30% = 210 g protein. E has 70 g protein per 100 g, history
    // 100 g = 70 g, factor 210 / 70 = 3: 100 x 3 = 300 g. 300 / 50 = 6 pieces exactly, no extra piece.
    await setProteinRange(80, 120);
    await setProteinBalance({ breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 10, dinner: 30 });
    const e = await createProduct({ protein: 70, piece_weight: 50 });
    await logEveryWeek(e.id, "dinner", 100);
    const plan = await startPlan();
    expect(entriesOf(plan, e.id)).toHaveLength(1);
    expect(entriesOf(plan, e.id)[0].pieces).toBe(6);
    expect(entriesOf(plan, e.id)[0].weight_grams).toBe(300);
  });
});
