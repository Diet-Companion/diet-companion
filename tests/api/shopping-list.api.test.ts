// API tests for the shopping list by shop and product type (S-QA-004): REQ-019/AC-001, AC-002, AC-003, AC-005,
// AC-006, AC-007, AC-008 and AC-010 with IF-001@2.3.0.
// Each test starts a new plan (with no meal log it starts empty) and adds its own products through the API, so no
// test depends on another's data or order. The clock seam reads a variable; no case needs another day. Nothing is
// written to a store directly.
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

/** Starts a new, empty plan: with no meal log there are no suggested entries. */
async function startPlan(): Promise<void> {
  const res = await api.request("POST", "/shopping/plan");
  expect(res.statusCode).toBe(201);
  expect(res.json().entries).toHaveLength(0);
}

/** Adds a product to the plan with 100 g and returns the id of its entry. */
async function addEntry(productId: string): Promise<string> {
  const res = await api.request("POST", "/shopping/plan/entries", { product_id: productId, grams: 100 });
  expect(res.statusCode).toBe(201);
  const entry = (res.json().entries as any[]).find((e) => e.product.id === productId);
  expect(entry).toBeDefined();
  return entry.id as string;
}

async function readList(): Promise<any> {
  const res = await api.request("GET", "/shopping/list");
  expect(res.statusCode).toBe(200);
  return res.json();
}

function shops(list: any): string[] {
  return (list.groups as any[]).map((g) => g.shop as string);
}

function groupOf(list: any, shop: string): any {
  const found = (list.groups as any[]).find((g) => g.shop === shop);
  expect(found).toBeDefined();
  return found;
}

function itemIds(group: any): string[] {
  return (group.items as any[]).map((i) => i.product.id as string);
}

describe("shopping list by shop and product type", () => {
  // cites: REQ-019/AC-001, IF-001@2.3.0#getShoppingList
  it("products at Lidl and at Conad are in separate groups, one per shop", async () => {
    await startPlan();
    const a = await createProduct({ shop: "Lidl" });
    const b = await createProduct({ shop: "Conad" });
    await addEntry(a.id);
    await addEntry(b.id);
    const list = await readList();
    expect(list.groups).toHaveLength(2);
    expect(itemIds(groupOf(list, "Lidl"))).toStrictEqual([a.id]);
    expect(itemIds(groupOf(list, "Conad"))).toStrictEqual([b.id]);
  });

  // cites: REQ-019/AC-002, R-025, IF-001@2.3.0#getShoppingList
  it("groups appear in the order Conad, Eurospin, Lidl", async () => {
    await startPlan();
    const lidl = await createProduct({ shop: "Lidl" });
    const conad = await createProduct({ shop: "Conad" });
    const eurospin = await createProduct({ shop: "Eurospin" });
    await addEntry(lidl.id);
    await addEntry(conad.id);
    await addEntry(eurospin.id);
    const list = await readList();
    expect(shops(list)).toStrictEqual(["Conad", "Eurospin", "Lidl"]);
  });

  // cites: REQ-019/AC-003, R-025, IF-001@2.3.0#getShoppingList
  it("the shop любой is its own group and the last one", async () => {
    await startPlan();
    const any = await createProduct({ shop: "любой" });
    const lidl = await createProduct({ shop: "Lidl" });
    await addEntry(any.id);
    await addEntry(lidl.id);
    const list = await readList();
    expect(shops(list)).toStrictEqual(["Lidl", "любой"]);
    expect(itemIds(groupOf(list, "любой"))).toStrictEqual([any.id]);
  });

  // cites: REQ-019/AC-005, R-025, IF-001@2.3.0#getShoppingList
  it("within a shop the order of types is fruits, fish, other", async () => {
    await startPlan();
    const other = await createProduct({ shop: "Lidl", type: "other" });
    const fish = await createProduct({ shop: "Lidl", type: "fish" });
    const fruits = await createProduct({ shop: "Lidl", type: "fruits" });
    await addEntry(other.id);
    await addEntry(fish.id);
    await addEntry(fruits.id);
    const list = await readList();
    expect(itemIds(groupOf(list, "Lidl"))).toStrictEqual([fruits.id, fish.id, other.id]);
  });

  // cites: REQ-019/AC-006, IF-001@2.3.0#createProduct, IF-001@2.3.0#getProduct
  it("a product saved with type fish has type fish when read back", async () => {
    const created = await createProduct({ type: "fish" });
    expect(created.type).toBe("fish");
    const res = await api.request("GET", `/products/${created.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().type).toBe("fish");
  });

  // cites: REQ-019/AC-007, IF-001@2.3.0#getShoppingList, IF-001@2.3.0#pairShoppingEntries
  it("alternatives stay in their own shop groups, each naming the other", async () => {
    await startPlan();
    const a = await createProduct({ shop: "Lidl" });
    const b = await createProduct({ shop: "Conad" });
    const entryA = await addEntry(a.id);
    const entryB = await addEntry(b.id);
    const pair = await api.request("PUT", `/shopping/plan/entries/${entryA}/alternative`, {
      alternative_entry_id: entryB,
    });
    expect(pair.statusCode).toBe(200);
    const list = await readList();
    expect(shops(list)).toStrictEqual(["Conad", "Lidl"]);
    const itemA = (groupOf(list, "Lidl").items as any[])[0];
    const itemB = (groupOf(list, "Conad").items as any[])[0];
    expect(itemA.product.id).toBe(a.id);
    expect(itemB.product.id).toBe(b.id);
    expect(itemA.alternative.entry_id).toBe(entryB);
    expect(itemB.alternative.entry_id).toBe(entryA);
  });

  // cites: REQ-019/AC-008, R-025, IF-001@2.3.0#getShoppingList
  it("a product with no type is listed after a product of type fruits", async () => {
    await startPlan();
    const d = await createProduct({ shop: "Lidl" });
    const c = await createProduct({ shop: "Lidl", type: "fruits" });
    await addEntry(d.id);
    await addEntry(c.id);
    const list = await readList();
    expect(itemIds(groupOf(list, "Lidl"))).toStrictEqual([c.id, d.id]);
  });

  // cites: REQ-019/AC-008, R-025, IF-001@2.3.0#getShoppingList
  it("a product with no type is treated as other, so it is listed after a product of type bread", async () => {
    await startPlan();
    const d = await createProduct({ shop: "Lidl" });
    const bread = await createProduct({ shop: "Lidl", type: "bread" });
    await addEntry(d.id);
    await addEntry(bread.id);
    const list = await readList();
    expect(itemIds(groupOf(list, "Lidl"))).toStrictEqual([bread.id, d.id]);
  });

  // cites: REQ-019/AC-010, R-026, IF-001@2.3.0#getShoppingList
  it("within the Lidl fruits, Product A is listed before Product B", async () => {
    await startPlan();
    const b = await createProduct({ name: "Product B", shop: "Lidl", type: "fruits" });
    const a = await createProduct({ name: "Product A", shop: "Lidl", type: "fruits" });
    await addEntry(b.id);
    await addEntry(a.id);
    const list = await readList();
    expect(itemIds(groupOf(list, "Lidl"))).toStrictEqual([a.id, b.id]);
  });
});
