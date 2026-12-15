// API tests for the suggested list of the weekly shopping plan (S-QA-004): REQ-018/AC-002, AC-003, AC-004, AC-017,
// AC-024, AC-026, AC-027, AC-028 and AC-037 with IF-001@2.3.0. The planning day is Saturday 2026-12-12 (the clock
// seam), so the history is the four weeks from 2026-11-14 to 2026-12-11. The history is meal log entries on earlier
// days, added with addLogEntry (a dish with addLogDishProducts, because addLogEntry refuses a dish). It lasts as long as
// the database schema, so each test starts its own API. Nothing is written to a store directly. No daily balance is
// saved in any test, so nothing is scaled. All data is made up.
import { afterEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const opened: Api[] = [];

afterEach(async () => {
  while (opened.length > 0) {
    const api = opened.pop();
    if (api) await api.close();
  }
});

const PLANNING_DAY = "2026-12-12";
const TOMORROW = "2026-12-13";
/** One day inside each of the four history weeks, oldest first (the weeks start 2026-11-14, 11-21, 11-28 and 12-05). */
const WEEK_DAYS = ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"];

interface Plan {
  entries: Array<{ id: string; product: { id: string }; grams: number | null; weight_grams: number }>;
  totals: Array<{ nutrient: string; minimum: number | null; maximum: number | null }>;
}

async function freshApi(): Promise<Api> {
  const api = await startApi({ now: () => new Date(`${PLANNING_DAY}T12:00:00Z`) });
  opened.push(api);
  await api.login();
  return api;
}

/** Saves a product with a unique name and returns its id. */
async function saveProduct(api: Api, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api.request("POST", "/products", newProduct(overrides));
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

/** Logs grams of a product at a meal of a day. */
async function logGrams(api: Api, date: string, meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${date}/log/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

/** Starts a new weekly shopping plan and returns it. */
async function startPlan(api: Api): Promise<Plan> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
  return res.json() as Plan;
}

function productIds(plan: Plan): string[] {
  return plan.entries.map((e) => e.product.id).sort();
}

function weightOf(plan: Plan, productId: string): number | undefined {
  return plan.entries.find((e) => e.product.id === productId)?.weight_grams;
}

describe("suggested list of the weekly shopping plan", () => {
  // cites: REQ-018/AC-002, R-016, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#changeShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("products A and B logged in each of the last 4 weeks are on the new plan, and an entry can be changed", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    const b = await saveProduct(api);
    for (const day of WEEK_DAYS) {
      await logGrams(api, day, "dinner", a, 200);
      await logGrams(api, day, "lunch", b, 300);
    }
    const plan = await startPlan(api);
    expect(productIds(plan)).toStrictEqual([a, b].sort());

    const entryOfA = plan.entries.find((e) => e.product.id === a);
    const change = await api.request("PATCH", `/shopping/plan/entries/${entryOfA?.id}`, { grams: 250 });
    expect(change.statusCode).toBe(200);
    const read = await api.request("GET", "/shopping/plan");
    expect(read.statusCode).toBe(200);
    expect(weightOf(read.json() as Plan, a)).toBe(250);
  });

  // cites: REQ-018/AC-003, R-016, R-018, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addLogEntry
  it("only the last 2 weeks have entries: the suggestion uses those 2 weeks", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    await logGrams(api, WEEK_DAYS[2] as string, "dinner", a, 300);
    await logGrams(api, WEEK_DAYS[3] as string, "dinner", a, 300);
    const plan = await startPlan(api);
    expect(productIds(plan)).toStrictEqual([a]);
    expect(weightOf(plan, a)).toBe(300);
  });

  // cites: REQ-018/AC-004, R-016, IF-001@2.3.0#startShoppingPlan
  it("the log has no entries: the plan starts empty", async () => {
    const api = await freshApi();
    const plan = await startPlan(api);
    expect(plan.entries).toHaveLength(0);
  });

  // cites: REQ-018/AC-017, R-013, R-015, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#addPlanEntry
  it("a day plan for tomorrow does not change the weekly calories range of 14000 to 16800 or the suggestion", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    const d = await saveProduct(api);
    for (const day of WEEK_DAYS) await logGrams(api, day, "dinner", a, 400);
    const range = await api.request("PUT", "/target-ranges/calories", { minimum: 2000, maximum: 2400 });
    expect(range.statusCode).toBe(200);
    const dayPlan = await api.request("POST", `/days/${TOMORROW}/plan/entries`, { meal: "dinner", product_id: d, grams: 500 });
    expect(dayPlan.statusCode).toBe(201);

    const plan = await startPlan(api);
    const calories = plan.totals.find((t) => t.nutrient === "calories");
    expect(calories?.minimum).toBe(14000);
    expect(calories?.maximum).toBe(16800);
    expect(productIds(plan)).toStrictEqual([a]);
    expect(weightOf(plan, a)).toBe(400);
  });

  // cites: REQ-018/AC-024, R-020, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addLogEntry
  it("no daily balance saved, A averages 700 g a week at dinner and nowhere else: A is suggested at 700 g", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    for (const day of WEEK_DAYS) await logGrams(api, day, "dinner", a, 700);
    const plan = await startPlan(api);
    expect(productIds(plan)).toStrictEqual([a]);
    expect(weightOf(plan, a)).toBe(700);
  });

  // cites: REQ-018/AC-026, R-022, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#editProduct, IF-001@2.3.0#addLogEntry
  it("product P logged at dinner then changed to P2: neither P nor P2 is on the suggested list", async () => {
    const api = await freshApi();
    const p = await saveProduct(api, { calories: 100 });
    const control = await saveProduct(api);
    for (const day of WEEK_DAYS) {
      await logGrams(api, day, "dinner", p, 500);
      await logGrams(api, day, "breakfast", control, 100);
    }
    const edit = await api.request("PATCH", `/products/${p}`, { calories: 150 });
    expect(edit.statusCode).toBe(201);
    const p2 = edit.json().product.id as string;
    expect(p2).not.toBe(p);

    const plan = await startPlan(api);
    const ids = productIds(plan);
    expect(ids).toStrictEqual([control]);
    expect(ids).not.toContain(p);
    expect(ids).not.toContain(p2);
  });

  // cites: REQ-018/AC-027, R-018, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addLogEntry
  it("only 2 weeks have entries, with 800 g of A at dinner in total: A is suggested at 400 g", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    await logGrams(api, "2026-11-28", "dinner", a, 300);
    await logGrams(api, "2026-12-05", "dinner", a, 500);
    const plan = await startPlan(api);
    expect(productIds(plan)).toStrictEqual([a]);
    expect(weightOf(plan, a)).toBe(400);
  });

  // cites: REQ-018/AC-028, R-018, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addLogEntry
  it("A logged at breakfast on the planning day and not in the four weeks before: A is not suggested", async () => {
    const api = await freshApi();
    const a = await saveProduct(api);
    await logGrams(api, PLANNING_DAY, "breakfast", a, 150);
    const plan = await startPlan(api);
    expect(productIds(plan)).not.toContain(a);
    expect(plan.entries).toHaveLength(0);
  });

  // cites: REQ-018/AC-037, R-007, R-016, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#createDish, IF-001@2.3.0#addLogDishProducts
  it("the dish omelette (2 eggs and 50 g cheese) logged at breakfast once a week: eggs and cheese are suggested, no dish", async () => {
    const api = await freshApi();
    const eggs = await saveProduct(api, { piece_weight: 60 });
    const cheese = await saveProduct(api);
    const dish = await api.request("POST", "/dishes", {
      name: "omelette",
      lines: [{ product_id: eggs, pieces: 2 }, { product_id: cheese, grams: 50 }],
    });
    expect(dish.statusCode).toBe(201);
    const dishId = dish.json().id as string;
    for (const day of WEEK_DAYS) {
      const res = await api.request("POST", `/days/${day}/log/dish-products`, { meal: "breakfast", dish_id: dishId });
      expect(res.statusCode).toBe(201);
    }

    const plan = await startPlan(api);
    expect(productIds(plan)).toStrictEqual([eggs, cheese].sort());
    expect(plan.entries).toHaveLength(2);
    expect(weightOf(plan, eggs)).toBe(120);
    expect(weightOf(plan, cheese)).toBe(50);
  });
});
