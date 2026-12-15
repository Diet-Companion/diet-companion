// API tests for what a product edit, soft delete or restore does to the weekly shopping plan (S-QA-004).
// REQ-020/AC-009 to AC-015 and REQ-005/AC-007, AC-008, AC-012, with IF-001@2.3.0. Each test creates its own products
// and starts its own plan (with no meal log a new plan is empty), and keeps a second product Q on the plan wherever
// P leaves it. Not covered here: that the app shows no notice (REQ-020/AC-009, second line), which is client-tested.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

let api: Api;
// The clock seam: a fixed Saturday, 12:00 UTC.
const clockNow = new Date("2026-12-12T12:00:00Z");

beforeAll(async () => {
  api = await startApi({ now: () => clockNow });
  await api.login();
});

afterAll(async () => {
  await api.close();
});

async function createProduct(label: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `${label} ${randomUUID().slice(0, 8)}`, ...overrides }));
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

async function startPlan(): Promise<void> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
}

async function getPlan(): Promise<any> {
  const res = await api.request("GET", "/shopping/plan");
  expect(res.statusCode).toBe(200);
  return res.json();
}
async function addToPlan(productId: string): Promise<any> {
  const res = await api.request("POST", "/shopping/plan/entries", { product_id: productId, grams: 100 });
  expect(res.statusCode).toBe(201);
  return res.json();
}

function productIds(plan: any): string[] {
  return (plan.entries as any[]).map((e) => e.product.id as string);
}

function entryOf(plan: any, productId: string): any {
  const found = (plan.entries as any[]).find((e) => e.product.id === productId);
  expect(found).toBeDefined();
  return found;
}

/** A fresh plan holding P (given overrides) and a second product Q. */
async function planWithPAndQ(overrides: Record<string, unknown> = {}): Promise<{ p: string; q: string }> {
  const p = await createProduct("Product P", overrides);
  const q = await createProduct("Product Q");
  await startPlan();
  await addToPlan(p);
  await addToPlan(q);
  expect(productIds(await getPlan())).toContain(p);
  return { p, q };
}

/** A nutrient edit: records a new product P2 and returns its id. */
async function nutrientEdit(p: string): Promise<string> {
  const res = await api.request("PATCH", `/products/${p}`, { calories: 120 });
  expect(res.statusCode).toBe(201);
  const body = res.json() as { versioned: boolean; product: { id: string } };
  expect(body.versioned).toBe(true);
  return body.product.id;
}

async function softDelete(p: string): Promise<void> {
  const res = await api.request("DELETE", `/products/${p}`);
  expect(res.statusCode).toBe(200);
}

async function restore(p: string): Promise<void> {
  const res = await api.request("POST", `/products/${p}/restore`);
  expect(res.statusCode).toBe(200);
}

describe("what product changes do to the shopping plan", () => {
  // cites: REQ-020/AC-009, REQ-005/AC-007, IF-001@2.3.0#editProduct, IF-001@2.3.0#getShoppingPlan
  it("a change to P's nutrient values removes P from the plan and leaves the other product", async () => {
    const { p, q } = await planWithPAndQ();
    await nutrientEdit(p);
    const ids = productIds(await getPlan());
    expect(ids).not.toContain(p);
    expect(ids).toContain(q);
  });

  // cites: REQ-020/AC-009, REQ-005/AC-007, R-006, IF-001@2.3.0#deleteProduct, IF-001@2.3.0#getShoppingPlan
  it("a soft delete of P removes P from the plan and leaves the other product", async () => {
    const { p, q } = await planWithPAndQ();
    await softDelete(p);
    const ids = productIds(await getPlan());
    expect(ids).not.toContain(p);
    expect(ids).toContain(q);
  });

  // cites: REQ-005/AC-008, R-004, IF-001@2.3.0#editProduct, IF-001@2.3.0#getShoppingPlan
  it("the new product recorded by a nutrient edit is not put on the plan", async () => {
    const { p, q } = await planWithPAndQ();
    const p2 = await nutrientEdit(p);
    const ids = productIds(await getPlan());
    expect(ids).not.toContain(p2);
    expect(ids).not.toContain(p);
    expect(ids).toContain(q);
  });

  // cites: REQ-020/AC-010, REQ-005/AC-008, IF-001@2.3.0#editProduct, IF-001@2.3.0#addShoppingEntry
  it("the new product recorded by a nutrient edit can then be added to the plan", async () => {
    const { p, q } = await planWithPAndQ();
    const p2 = await nutrientEdit(p);
    const plan = await addToPlan(p2);
    expect(productIds(plan)).toContain(p2);
    expect(productIds(plan)).toContain(q);
    expect(productIds(plan)).not.toContain(p);
    expect(productIds(await getPlan())).toContain(p2);
  });

  // cites: REQ-020/AC-011, R-006, IF-001@2.3.0#deleteProduct, IF-001@2.3.0#restoreProduct, IF-001@2.3.0#getShoppingPlan
  it("restoring a soft-deleted P does not put it back on the plan", async () => {
    const { p, q } = await planWithPAndQ();
    await softDelete(p);
    expect(productIds(await getPlan())).not.toContain(p);
    await restore(p);
    const ids = productIds(await getPlan());
    expect(ids).not.toContain(p);
    expect(ids).toContain(q);
  });

  // cites: REQ-020/AC-012, R-006, IF-001@2.3.0#restoreProduct, IF-001@2.3.0#addShoppingEntry
  it("a restored P can be added to the plan", async () => {
    const { p, q } = await planWithPAndQ();
    await softDelete(p);
    await restore(p);
    const plan = await addToPlan(p);
    expect(productIds(plan)).toContain(p);
    expect(productIds(plan)).toContain(q);
    expect(productIds(await getPlan())).toContain(p);
  });

  // cites: REQ-020/AC-013, R-006, IF-001@2.3.0#addShoppingEntry, IF-001@2.3.0#getShoppingPlan
  it("a soft-deleted P cannot be added to the plan and the plan is unchanged", async () => {
    const { p } = await planWithPAndQ();
    await softDelete(p);
    const before = productIds(await getPlan());
    const res = await api.request("POST", "/shopping/plan/entries", { product_id: p, grams: 100 });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; reasons: string[] };
    expect(body.code).toBe("shopping.entry_invalid");
    expect(body.reasons).toContain("product_not_selectable");
    expect(productIds(await getPlan())).toStrictEqual(before);
  });

  // cites: REQ-020/AC-014, R-005, IF-001@2.3.0#editProduct, IF-001@2.3.0#getShoppingPlan
  it("a change of only P's name keeps P on the plan with the new name", async () => {
    const { p } = await planWithPAndQ();
    const newName = `Renamed ${randomUUID().slice(0, 8)}`;
    const res = await api.request("PATCH", `/products/${p}`, { name: newName });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { versioned: boolean }).versioned).toBe(false);
    const entry = entryOf(await getPlan(), p);
    expect(entry.product.name).toBe(newName);
  });

  // cites: REQ-005/AC-012, R-005, IF-001@2.3.0#editProduct, IF-001@2.3.0#getShoppingPlan
  it("a change of P's brand, shop and portion example keeps P on the plan and the plan shows the new data", async () => {
    const { p } = await planWithPAndQ();
    const res = await api.request("PATCH", `/products/${p}`, {
      brand: "Brand Z",
      shop: "Shop Z",
      portion_size: 150,
      portion_calories: 200,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { versioned: boolean }).versioned).toBe(false);
    const entry = entryOf(await getPlan(), p);
    expect(entry.product.brand).toBe("Brand Z");
    expect(entry.product.shop).toBe("Shop Z");
    expect(entry.product.portion_size).toBe(150);
    expect(entry.product.portion_calories).toBe(200);
  });

  // cites: REQ-020/AC-015, R-005, IF-001@2.3.0#editProduct, IF-001@2.3.0#getShoppingPlan
  it("a change of only P's type from other to fish keeps P on the plan with type fish", async () => {
    const { p } = await planWithPAndQ({ type: "other" });
    expect(entryOf(await getPlan(), p).product.type).toBe("other");
    const res = await api.request("PATCH", `/products/${p}`, { type: "fish" });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { versioned: boolean }).versioned).toBe(false);
    expect(entryOf(await getPlan(), p).product.type).toBe("fish");
  });
});
