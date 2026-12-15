// API tests for REQ-020: the weekly shopping plan, its marks and its week (S-QA-004). Each test starts its own plan
// (with no meal log a new plan is empty) and creates its own products through the API.
// Not covered: what a product edit, delete or restore does to the plan (the plan store is in memory in this setup).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

let api: Api;
// The clock seam reads this variable. Days are set at 12:00 UTC.
let clockNow = new Date("2026-12-12T12:00:00Z");

async function setDay(day: string): Promise<void> {
  clockNow = new Date(`${day}T12:00:00Z`);
  // The session may have ended with the move of the clock: log in again.
  await api.login();
}

beforeAll(async () => {
  api = await startApi({ now: () => clockNow });
  await api.login();
});

afterAll(async () => {
  await api.close();
});

beforeEach(async () => {
  await setDay("2026-12-12");
});
async function createProduct(label: string): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `${label} ${randomUUID().slice(0, 8)}` }));
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

async function startPlan(): Promise<any> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function getPlan(): Promise<any> {
  const res = await api.request("GET", "/shopping/plan");
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function addProduct(productId: string): Promise<any> {
  const res = await api.request("POST", "/shopping/plan/entries", { product_id: productId, grams: 100 });
  expect(res.statusCode).toBe(201);
  return res.json();
}

function entryOf(plan: any, productId: string): any {
  const found = (plan.entries as any[]).find((e) => e.product.id === productId);
  expect(found).toBeDefined();
  return found;
}

async function mark(entryId: string, status: string): Promise<any> {
  const res = await api.request("PUT", `/shopping/plan/entries/${entryId}/mark`, { status });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe("shopping plan marks and week API", () => {
  // cites: REQ-020/AC-002, R-027, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#getShoppingPlan
  it("starting a new plan removes the old one at once: a new plan id and none of the old entries", async () => {
    const a = await createProduct("Product A");
    const first = await startPlan();
    await addProduct(a);
    const second = await startPlan();
    expect(second.id).not.toBe(first.id);
    expect(second.entries).toHaveLength(0);
    const read = await getPlan();
    expect(read.id).toBe(second.id);
    expect(read.entries).toHaveLength(0);
  });

  // cites: REQ-020/AC-003, R-028, IF-001@2.3.0#markShoppingEntry
  it("marking unmarked product A as bought gives it status bought", async () => {
    const a = await createProduct("Product A");
    await startPlan();
    const plan = await addProduct(a);
    expect(entryOf(plan, a).status).toBe("unmarked");
    const marked = await mark(entryOf(plan, a).id, "bought");
    expect(entryOf(marked, a).status).toBe("bought");
    expect(entryOf(await getPlan(), a).status).toBe("bought");
  });

  // cites: REQ-020/AC-004, R-028, IF-001@2.3.0#markShoppingEntry
  it("marking unmarked product A as cancelled gives it status cancelled", async () => {
    const a = await createProduct("Product A");
    await startPlan();
    const plan = await addProduct(a);
    expect(entryOf(plan, a).status).toBe("unmarked");
    const marked = await mark(entryOf(plan, a).id, "cancelled");
    expect(entryOf(marked, a).status).toBe("cancelled");
    expect(entryOf(await getPlan(), a).status).toBe("cancelled");
  });

  // cites: REQ-020/AC-005, R-028, IF-001@2.3.0#pairShoppingEntries, IF-001@2.3.0#markShoppingEntry
  it("marking A as bought leaves its alternative B unmarked", async () => {
    const a = await createProduct("Product A");
    const b = await createProduct("Product B");
    await startPlan();
    await addProduct(a);
    const plan = await addProduct(b);
    const pairRes = await api.request("PUT", `/shopping/plan/entries/${entryOf(plan, a).id}/alternative`, {
      alternative_entry_id: entryOf(plan, b).id,
    });
    expect(pairRes.statusCode).toBe(200);
    const paired = pairRes.json();
    expect(entryOf(paired, a).status).toBe("unmarked");
    expect(entryOf(paired, b).status).toBe("unmarked");
    const marked = await mark(entryOf(paired, a).id, "bought");
    expect(entryOf(marked, a).status).toBe("bought");
    expect(entryOf(marked, b).status).toBe("unmarked");
  });

  // cites: REQ-020/AC-006, R-028, IF-001@2.3.0#unmarkShoppingEntry
  it("undoing A's bought mark makes it unmarked", async () => {
    const a = await createProduct("Product A");
    await startPlan();
    const plan = await addProduct(a);
    const marked = await mark(entryOf(plan, a).id, "bought");
    expect(entryOf(marked, a).status).toBe("bought");
    const res = await api.request("DELETE", `/shopping/plan/entries/${entryOf(marked, a).id}/mark`);
    expect(res.statusCode).toBe(200);
    expect(entryOf(res.json(), a).status).toBe("unmarked");
    expect(entryOf(await getPlan(), a).status).toBe("unmarked");
  });

  // cites: REQ-020/AC-008, IF-001@2.3.0#addShoppingEntry
  it("a plan made on Saturday can take product C on the following Wednesday", async () => {
    const c = await createProduct("Product C");
    await startPlan();
    await setDay("2026-12-16");
    const res = await api.request("POST", "/shopping/plan/entries", { product_id: c, grams: 100 });
    expect(res.statusCode).toBe(201);
    expect(entryOf(res.json(), c).product.id).toBe(c);
    expect(entryOf(await getPlan(), c).product.id).toBe(c);
  });

  // cites: REQ-020/AC-016, R-029, IF-001@2.3.0#startShoppingPlan
  it("a plan started on Saturday 2026-12-12 covers 2026-12-12 to 2026-12-18", async () => {
    const plan = await startPlan();
    expect(plan.starts_on).toBe("2026-12-12");
    expect(plan.ends_on).toBe("2026-12-18");
    const read = await getPlan();
    expect(read.starts_on).toBe("2026-12-12");
    expect(read.ends_on).toBe("2026-12-18");
  });

  // cites: REQ-020/AC-017, R-028, R-029, IF-001@2.3.0#getShoppingPlan
  it("unmarked A is still unmarked on Friday 2026-12-18 itself", async () => {
    const a = await createProduct("Product A");
    await startPlan();
    await addProduct(a);
    await setDay("2026-12-18");
    expect(entryOf(await getPlan(), a).status).toBe("unmarked");
  });

  // cites: REQ-020/AC-017, R-028, R-029, IF-001@2.3.0#getShoppingPlan
  it("unmarked A has status cancelled once Friday 2026-12-18 has ended", async () => {
    const a = await createProduct("Product A");
    await startPlan();
    await addProduct(a);
    await setDay("2026-12-19");
    expect(entryOf(await getPlan(), a).status).toBe("cancelled");
  });

  // cites: REQ-020/AC-018, R-030, IF-001@2.3.0#getShoppingPlan
  it("on Sunday 2026-12-20 the plan still exists with A bought and B cancelled", async () => {
    const a = await createProduct("Product A");
    const b = await createProduct("Product B");
    const started = await startPlan();
    await addProduct(a);
    const plan = await addProduct(b);
    await mark(entryOf(plan, a).id, "bought");
    await mark(entryOf(plan, b).id, "cancelled");
    await setDay("2026-12-20");
    const res = await api.request("GET", "/shopping/plan");
    expect(res.statusCode).toBe(200);
    const read = res.json();
    expect(read.id).toBe(started.id);
    expect(entryOf(read, a).status).toBe("bought");
    expect(entryOf(read, b).status).toBe("cancelled");
  });

  // cites: REQ-020/AC-019, R-027, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#markShoppingEntry
  it("a second plan started on the same day replaces the first with its marks", async () => {
    const a = await createProduct("Product A");
    const first = await startPlan();
    const plan = await addProduct(a);
    await mark(entryOf(plan, a).id, "bought");
    const second = await startPlan();
    expect(second.id).not.toBe(first.id);
    expect(second.entries).toHaveLength(0);
    const read = await getPlan();
    expect(read.id).toBe(second.id);
    expect(read.entries).toHaveLength(0);
  });
});
