// API tests for suggested entries and the replace rules (S-QA-004): REQ-024/AC-002, AC-019, AC-020, AC-021, AC-023, through
// IF-001@2.2.0. Each test starts its own API with a movable clock and the fake Claude, builds all data through the API and
// scripts the fake's answers in order for the case.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const TODAY = "2026-03-18";
const TOMORROW = "2026-03-19";
const MEALS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"];

let api: Api;
let current: Date;

function at(date: string): Date {
  return new Date(`${date}T12:00:00.000Z`);
}

beforeEach(async () => {
  current = at(TODAY);
  api = await startApi({ now: () => current, complete: [] });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

function unique(name: string): string {
  return `${name} ${randomUUID().slice(0, 8)}`;
}

async function createProduct(name: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: unique(name), ...overrides }));
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function setRange(nutrient: string, minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

/** An answer that proposes the given items for the given meals. */
function answer(meals: string[], items: unknown[]): { text: string } {
  return { text: JSON.stringify({ meals: meals.map((meal) => ({ meal, items })) }) };
}

async function suggest(): Promise<any> {
  return api.request("POST", "/plan/suggestions/tomorrow");
}

async function tomorrowPlan(): Promise<any> {
  const res = await api.request("GET", `/days/${TOMORROW}/plan`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

function entriesOf(sheet: any, meal: string): any[] {
  return (sheet.meals as any[]).find((m) => m.meal === meal).entries as any[];
}

function withProduct(entries: any[], productId: string): any[] {
  return entries.filter((e) => e.product?.id === productId);
}

function calories(sheet: any): any {
  return (sheet.result.nutrients as any[]).find((n) => n.nutrient === "calories");
}

async function addOwnerEntry(meal: string, productId: string, grams: number): Promise<void> {
  const res = await api.request("POST", `/days/${TOMORROW}/plan/entries`, { meal, product_id: productId, grams });
  expect(res.statusCode).toBe(201);
}

async function changeGrams(entryId: string, grams: number): Promise<any> {
  return api.request("PATCH", `/days/${TOMORROW}/plan/entries/${entryId}`, { grams });
}

describe("changing a suggested entry", () => {
  // cites: REQ-024/AC-002, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#changePlanEntry, IF-001@2.2.0#getDayPlan
  it("holds 150 g rice at lunch after a suggested 100 g is changed, marks the entry edited and recalculates the comparison", async () => {
    await setRange("calories", 1800, 2200);
    const rice = await createProduct("test rice");
    api.scriptComplete([answer(["lunch"], [{ product_id: rice, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const suggested = withProduct(entriesOf(res.json().plan, "lunch"), rice);
    expect(suggested).toHaveLength(1);
    expect(suggested[0].grams).toBe(100);
    expect(suggested[0].suggested).toBe(true);
    expect(suggested[0].edited).toBe(false);
    expect(calories(await tomorrowPlan()).total).toBe(100);

    const changed = await changeGrams(suggested[0].id, 150);
    expect(changed.statusCode).toBe(200);
    expect(changed.json().grams).toBe(150);
    expect(changed.json().edited).toBe(true);

    const after = await tomorrowPlan();
    const lunch = entriesOf(after, "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice);
    expect(lunch[0].grams).toBe(150);
    expect(lunch[0].edited).toBe(true);
    expect(calories(after)).toMatchObject({ total: 150, minimum: 1800, maximum: 2200 });
  });

  // cites: REQ-024/AC-002, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#changePlanEntry
  it("marks a suggested entry edited also when it is changed to the same amount", async () => {
    const rice = await createProduct("test rice");
    api.scriptComplete([answer(["lunch"], [{ product_id: rice, grams: 100 }])]);
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const entry = withProduct(entriesOf(res.json().plan, "lunch"), rice)[0];
    expect(entry.edited).toBe(false);

    const changed = await changeGrams(entry.id, 100);
    expect(changed.statusCode).toBe(200);
    expect(changed.json().grams).toBe(100);
    expect(changed.json().edited).toBe(true);
    expect(entriesOf(await tomorrowPlan(), "lunch")[0].edited).toBe(true);
  });
});

describe("asking for a suggestion again", () => {
  // cites: REQ-024/AC-019, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#getDayPlan
  it("replaces the unedited suggested 100 g rice at lunch with the new lunch entries and fills dinner", async () => {
    const rice = await createProduct("test rice");
    const pasta = await createProduct("test pasta");
    const items = [{ product_id: pasta, grams: 80 }];
    api.scriptComplete([
      answer(["lunch"], [{ product_id: rice, grams: 100 }]),
      answer(["lunch", "dinner"], items),
    ]);
    const first = await suggest();
    expect(first.statusCode).toBe(200);
    expect(withProduct(entriesOf(first.json().plan, "lunch"), rice)).toHaveLength(1);
    expect(entriesOf(first.json().plan, "dinner")).toHaveLength(0);

    const second = await suggest();
    expect(second.statusCode).toBe(200);
    expect(api.completeCalls).toHaveLength(2);
    const plan = await tomorrowPlan();
    const lunch = entriesOf(plan, "lunch");
    expect(withProduct(lunch, rice)).toHaveLength(0);
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(pasta);
    expect(lunch[0].grams).toBe(80);
    expect(lunch[0].suggested).toBe(true);
    const dinner = entriesOf(plan, "dinner");
    expect(dinner.length >= 1).toBe(true);
    expect(dinner[0].product === null).toBe(false);
    expect(dinner[0].grams !== null || dinner[0].pieces !== null).toBe(true);
  });

  // cites: REQ-024/AC-020, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#changePlanEntry, IF-001@2.2.0#getDayPlan
  it("keeps lunch with 150 g rice when the suggested 100 g was changed to 150 g before asking again", async () => {
    const rice = await createProduct("test rice");
    const pasta = await createProduct("test pasta");
    api.scriptComplete([
      answer(["lunch"], [{ product_id: rice, grams: 100 }]),
      answer(MEALS, [{ product_id: pasta, grams: 80 }]),
    ]);
    const first = await suggest();
    const entry = withProduct(entriesOf(first.json().plan, "lunch"), rice)[0];
    expect((await changeGrams(entry.id, 150)).statusCode).toBe(200);

    const second = await suggest();
    expect(second.statusCode).toBe(200);
    const lunch = entriesOf(await tomorrowPlan(), "lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(rice);
    expect(lunch[0].grams).toBe(150);
    expect(lunch[0].edited).toBe(true);
  });

  // cites: REQ-024/AC-021, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#addPlanEntry, IF-001@2.2.0#getDayPlan
  it("keeps the Owner's 30 g oat flakes at breakfast and replaces the unedited suggested lunch rice", async () => {
    const rice = await createProduct("test rice");
    const oats = await createProduct("test oat flakes");
    const pasta = await createProduct("test pasta");
    await addOwnerEntry("breakfast", oats, 30);
    api.scriptComplete([
      answer(["lunch"], [{ product_id: rice, grams: 100 }]),
      answer(MEALS, [{ product_id: pasta, grams: 80 }]),
    ]);
    const first = await suggest();
    expect(first.statusCode).toBe(200);
    expect(withProduct(entriesOf(first.json().plan, "lunch"), rice)).toHaveLength(1);

    const second = await suggest();
    expect(second.statusCode).toBe(200);
    const plan = await tomorrowPlan();
    const breakfast = entriesOf(plan, "breakfast");
    expect(breakfast).toHaveLength(1);
    expect(breakfast[0].product.id).toBe(oats);
    expect(breakfast[0].grams).toBe(30);
    expect(breakfast[0].suggested).toBe(false);
    const lunch = entriesOf(plan, "lunch");
    expect(withProduct(lunch, rice)).toHaveLength(0);
    expect(lunch).toHaveLength(1);
    expect(lunch[0].product.id).toBe(pasta);
  });

  // cites: REQ-024/AC-023, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#addPlanEntry, IF-001@2.2.0#getDayPlan
  it("keeps the Owner's 30 g oat flakes at lunch and replaces the unedited suggested 100 g rice beside them", async () => {
    const rice = await createProduct("test rice");
    const oats = await createProduct("test oat flakes");
    const pasta = await createProduct("test pasta");
    api.scriptComplete([
      answer(["lunch"], [{ product_id: rice, grams: 100 }]),
      answer(MEALS, [{ product_id: pasta, grams: 80 }]),
    ]);
    const first = await suggest();
    expect(first.statusCode).toBe(200);
    await addOwnerEntry("lunch", oats, 30);
    expect(withProduct(entriesOf(await tomorrowPlan(), "lunch"), rice)).toHaveLength(1);

    const second = await suggest();
    expect(second.statusCode).toBe(200);
    const lunch = entriesOf(await tomorrowPlan(), "lunch");
    const kept = withProduct(lunch, oats);
    expect(kept).toHaveLength(1);
    expect(kept[0].grams).toBe(30);
    expect(kept[0].suggested).toBe(false);
    expect(withProduct(lunch, rice)).toHaveLength(0);
    const added = withProduct(lunch, pasta);
    expect(added).toHaveLength(1);
    expect(added[0].suggested).toBe(true);
    expect(lunch).toHaveLength(2);
  });
});
