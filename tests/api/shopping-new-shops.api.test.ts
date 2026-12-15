// API tests for the order of newly added shops in the shopping list (S-QA-004): REQ-019/AC-004 and AC-009 with
// IF-001@2.3.0. The order in which shops were added lasts as long as the database schema, so each test starts its
// own API (its own schema). With no meal log a new plan starts empty, so each test adds its own products through the
// API. Nothing is written to a store directly.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const opened: Api[] = [];

afterEach(async () => {
  while (opened.length > 0) {
    const api = opened.pop();
    if (api) await api.close();
  }
});

async function freshApi(): Promise<Api> {
  const api = await startApi({ now: () => new Date("2031-03-05T12:00:00Z") });
  opened.push(api);
  await api.login();
  return api;
}

/** Saves a product at the shop; saving the first product with a shop adds the shop. Returns the product id. */
async function saveProduct(api: Api, shop: string): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: `Prod ${randomUUID().slice(0, 8)}`, shop }));
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

/** Starts a new, empty plan and adds the products in the given order, 100 g each. */
async function planWith(api: Api, productIds: string[]): Promise<void> {
  const start = await api.request("POST", "/shopping/plan");
  expect(start.statusCode).toBe(201);
  expect(start.json().entries).toHaveLength(0);
  for (const id of productIds) {
    const res = await api.request("POST", "/shopping/plan/entries", { product_id: id, grams: 100 });
    expect(res.statusCode).toBe(201);
  }
}

async function listedShops(api: Api): Promise<string[]> {
  const res = await api.request("GET", "/shopping/list");
  expect(res.statusCode).toBe(200);
  return (res.json().groups as Array<{ shop: string }>).map((g) => g.shop);
}

describe("new shops in the shopping list", () => {
  // cites: REQ-019/AC-004, R-025, IF-001@2.3.0#getShoppingList, IF-001@2.3.0#createProduct, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addShoppingEntry
  it("the Shop X group is before the любой group", async () => {
    const api = await freshApi();
    const shopX = await saveProduct(api, "Shop X");
    const any = await saveProduct(api, "любой");
    await planWith(api, [any, shopX]);
    expect(await listedShops(api)).toStrictEqual(["Shop X", "любой"]);
  });

  // cites: REQ-019/AC-009, R-026, IF-001@2.3.0#getShoppingList, IF-001@2.3.0#createProduct, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addShoppingEntry
  it("Shop X added, then Shop Y: groups appear in the order Lidl, Shop X, Shop Y, любой", async () => {
    const api = await freshApi();
    const shopX = await saveProduct(api, "Shop X");
    const shopY = await saveProduct(api, "Shop Y");
    const lidl = await saveProduct(api, "Lidl");
    const any = await saveProduct(api, "любой");
    await planWith(api, [any, shopY, lidl, shopX]);
    expect(await listedShops(api)).toStrictEqual(["Lidl", "Shop X", "Shop Y", "любой"]);
  });

  // cites: REQ-019/AC-009, R-026, IF-001@2.3.0#getShoppingList, IF-001@2.3.0#createProduct, IF-001@2.3.0#startShoppingPlan, IF-001@2.3.0#addShoppingEntry
  it("Shop Y added, then Shop X: groups appear in the order Lidl, Shop Y, Shop X, любой", async () => {
    const api = await freshApi();
    const shopY = await saveProduct(api, "Shop Y");
    const shopX = await saveProduct(api, "Shop X");
    const lidl = await saveProduct(api, "Lidl");
    const any = await saveProduct(api, "любой");
    await planWith(api, [shopX, any, lidl, shopY]);
    expect(await listedShops(api)).toStrictEqual(["Lidl", "Shop Y", "Shop X", "любой"]);
  });
});
