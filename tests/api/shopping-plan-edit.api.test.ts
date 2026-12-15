// API tests for editing the weekly shopping plan, its targets and alternatives (S-QA-004): REQ-018/AC-001, AC-005,
// AC-006, AC-007, AC-008, AC-009, AC-013, AC-014, AC-032 and AC-035 with IF-001@2.3.0.
// Each test starts a new plan (with no meal log it starts empty) and adds its own products through the API, so no
// test depends on another's data or order. The clock seam reads a constant. Nothing is written to a store directly.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

let api: Api;
const current: Date = new Date("2031-03-05T12:00:00Z");

beforeAll(async () => {
  api = await startApi({ now: () => current });
  await api.login();
});

afterAll(async () => {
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

/** Starts a new, empty plan: with no meal log there are no suggested entries. Returns the plan. */
async function startPlan(): Promise<any> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
  expect(res.json().entries).toHaveLength(0);
  return res.json();
}

/** Adds a product to the plan with the given grams and returns the plan. */
async function addEntry(productId: string, grams: number): Promise<any> {
  const res = await api.request("POST", "/shopping/plan/entries", { product_id: productId, grams });
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function readPlan(): Promise<any> {
  const res = await api.request("GET", "/shopping/plan");
  expect(res.statusCode).toBe(200);
  return res.json();
}

function entryOf(plan: any, productId: string): any {
  return (plan.entries as any[]).find((e) => e.product.id === productId);
}

function totalOf(plan: any, nutrient: string): any {
  const found = (plan.totals as any[]).find((t) => t.nutrient === nutrient);
  expect(found).toBeDefined();
  return found;
}

async function setRange(nutrient: string, minimum: number, maximum: number): Promise<void> {
  const res = await api.request("PUT", `/target-ranges/${nutrient}`, { minimum, maximum });
  expect(res.statusCode).toBe(200);
}

/** Creates A (20 g protein per 100 g, Lidl) at 600 g and B (15 g per 100 g, Conad), then pairs them with A as the base. */
async function pairedAB(): Promise<{ a: any; b: any; entryA: any; entryB: any }> {
  await startPlan();
  const a = await createProduct({ shop: "Lidl", protein: 20 });
  const b = await createProduct({ shop: "Conad", protein: 15 });
  await addEntry(b.id, 100);
  const entryA = entryOf(await addEntry(a.id, 600), a.id);
  const entryB = entryOf(await readPlan(), b.id);
  const pair = await api.request("PUT", `/shopping/plan/entries/${entryA.id}/alternative`, {
    alternative_entry_id: entryB.id,
  });
  expect(pair.statusCode).toBe(200);
  return { a, b, entryA, entryB };
}

describe("editing the weekly shopping plan", () => {
  // cites: REQ-018/AC-001, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#startShoppingPlan
  it("a daily calories range of 2000 to 2400 gives a weekly calories range of 14000 to 16800", async () => {
    await setRange("calories", 2000, 2400);
    const plan = await startPlan();
    expect(totalOf(plan, "calories")).toMatchObject({ minimum: 14000, maximum: 16800 });
  });

  // cites: REQ-018/AC-005, IF-001@2.3.0#addShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("the amount of product A on the plan is given in grams", async () => {
    await startPlan();
    const a = await createProduct();
    await addEntry(a.id, 400);
    const entry = entryOf(await readPlan(), a.id);
    expect(entry).toBeDefined();
    expect(entry.grams).toBe(400);
    expect(entry.weight_grams).toBe(400);
    expect(entry.pieces).toBeNull();
  });

  // cites: REQ-018/AC-006, IF-001@2.3.0#addShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("product C added with 500 g is on the plan with 500 g", async () => {
    await startPlan();
    const c = await createProduct();
    const added = await addEntry(c.id, 500);
    expect(entryOf(added, c.id).grams).toBe(500);
    const entry = entryOf(await readPlan(), c.id);
    expect(entry).toBeDefined();
    expect(entry.grams).toBe(500);
  });

  // cites: REQ-018/AC-007, IF-001@2.3.0#removeShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("product A removed from the plan is no longer on it and a second product stays", async () => {
    await startPlan();
    const a = await createProduct();
    const other = await createProduct();
    await addEntry(other.id, 200);
    const withA = await addEntry(a.id, 400);
    const entryA = entryOf(withA, a.id);
    const removed = await api.request("DELETE", `/shopping/plan/entries/${entryA.id}`);
    expect(removed.statusCode).toBe(200);
    expect(entryOf(removed.json(), a.id)).toBeUndefined();
    expect(entryOf(removed.json(), other.id)).toBeDefined();
    const plan = await readPlan();
    expect(entryOf(plan, a.id)).toBeUndefined();
    expect(entryOf(plan, other.id)).toBeDefined();
  });

  // cites: REQ-018/AC-008, IF-001@2.3.0#changeShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("product A changed from 400 g to 600 g is on the plan with 600 g", async () => {
    await startPlan();
    const a = await createProduct();
    const entryA = entryOf(await addEntry(a.id, 400), a.id);
    const changed = await api.request("PATCH", `/shopping/plan/entries/${entryA.id}`, { grams: 600 });
    expect(changed.statusCode).toBe(200);
    expect(entryOf(changed.json(), a.id).grams).toBe(600);
    expect(entryOf(await readPlan(), a.id).grams).toBe(600);
  });

  // cites: REQ-018/AC-009, R-012, IF-001@2.3.0#setTargetRange, IF-001@2.3.0#getShoppingPlan
  it("a plan protein total of 600 g against a weekly protein range of 700 to 980 g shows yellow and -100, and changes nothing", async () => {
    await setRange("protein", 100, 140);
    await startPlan();
    const a = await createProduct({ protein: 20 });
    await addEntry(a.id, 3000);
    const plan = await readPlan();
    expect(totalOf(plan, "protein")).toMatchObject({
      total: 600,
      minimum: 700,
      maximum: 980,
      status: "yellow",
      signed_number: "-100",
    });
    expect(plan.entries).toHaveLength(1);
    expect(entryOf(plan, a.id).grams).toBe(3000);
  });

  // cites: REQ-018/AC-013, R-017, IF-001@2.3.0#pairShoppingEntries
  it("A at 600 g with 20 g protein per 100 g paired with B at 15 g per 100 g makes B 800 g", async () => {
    const { a, b } = await pairedAB();
    const plan = await readPlan();
    expect(entryOf(plan, a.id).grams).toBe(600);
    expect(entryOf(plan, b.id).grams).toBe(800);
  });

  // cites: REQ-018/AC-014, R-017, IF-001@2.3.0#pairShoppingEntries, IF-001@2.3.0#getShoppingPlan
  it("A at 600 g and B at 800 g as alternatives give a plan protein total of 120 g from one of them only", async () => {
    const { b } = await pairedAB();
    const plan = await readPlan();
    expect(entryOf(plan, b.id).grams).toBe(800);
    expect(totalOf(plan, "protein").total).toBe(120);
    const counted = (plan.entries as any[]).filter((e) => e.counts_towards_targets === true);
    expect(counted).toHaveLength(1);
  });

  // cites: REQ-018/AC-032, R-024, IF-001@2.3.0#pairShoppingEntries, IF-001@2.3.0#getShoppingPlan
  it("A (Lidl) and B (Conad) paired stay two entries, each naming the other with the other's shop", async () => {
    const { a, b } = await pairedAB();
    const plan = await readPlan();
    expect(plan.entries).toHaveLength(2);
    const pairedA = entryOf(plan, a.id);
    const pairedB = entryOf(plan, b.id);
    expect(pairedA.product.shop).toBe("Lidl");
    expect(pairedB.product.shop).toBe("Conad");
    expect(pairedA.alternative).toMatchObject({ entry_id: pairedB.id, product_id: b.id, shop: "Conad" });
    expect(pairedB.alternative).toMatchObject({ entry_id: pairedA.id, product_id: a.id, shop: "Lidl" });
  });

  // cites: REQ-018/AC-035, R-024, IF-001@2.3.0#removeShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("B removed from a pair: A stays at 600 g, no longer refers to B and counts towards the weekly targets", async () => {
    const { a, b, entryB } = await pairedAB();
    const removed = await api.request("DELETE", `/shopping/plan/entries/${entryB.id}`);
    expect(removed.statusCode).toBe(200);
    const plan = await readPlan();
    expect(entryOf(plan, b.id)).toBeUndefined();
    const left = entryOf(plan, a.id);
    expect(left).toBeDefined();
    expect(left.grams).toBe(600);
    expect(left.alternative).toBeNull();
    expect(left.counts_towards_targets).toBe(true);
    expect(totalOf(plan, "protein").total).toBe(120);
  });
});
