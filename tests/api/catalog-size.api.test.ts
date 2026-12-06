// API tests for REQ-007: the catalog keeps working at about 100 products and 50 dishes (S-QA-004).
// The catalog is built once per file through the API (createProduct, createDish), as A-006 says the size is an estimate, not a limit.
// REQ-007/AC-005 and AC-006 (a typical time of about 5 minutes, no pass/fail check, Q-015 a) can't be observed through the API
// and are not tested here. No test asserts a duration.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

const PRODUCT_COUNT = 100;
const DISH_COUNT = 50;

let api: Api;
const productIds: string[] = [];
const dishIds: string[] = [];

function unique(label: string): string {
  return `${label} ${randomUUID().slice(0, 8)}`;
}

async function addProduct(): Promise<{ statusCode: number; body: any }> {
  const res = await api.request("POST", "/products", newProduct({ name: unique("Prod") }));
  return { statusCode: res.statusCode, body: res.json() };
}

async function addDish(lineProductIds: string[]): Promise<{ statusCode: number; body: any }> {
  const res = await api.request("POST", "/dishes", {
    name: unique("Dish"),
    lines: lineProductIds.map((id) => ({ product_id: id, grams: 50 })),
  });
  return { statusCode: res.statusCode, body: res.json() };
}

async function listIds(path: string): Promise<string[]> {
  const res = await api.request("GET", path);
  expect(res.statusCode).toBe(200);
  return (res.json() as Array<{ id: string }>).map((item) => item.id);
}

beforeAll(async () => {
  api = await startApi();
  await api.login();
  for (let i = 0; i < PRODUCT_COUNT; i += 1) {
    const created = await addProduct();
    expect(created.statusCode).toBe(201);
    productIds.push(created.body.id);
  }
  for (let i = 0; i < DISH_COUNT; i += 1) {
    const first = productIds[i % PRODUCT_COUNT] as string;
    const second = productIds[(i + 1) % PRODUCT_COUNT] as string;
    const created = await addDish([first, second]);
    expect(created.statusCode).toBe(201);
    dishIds.push(created.body.id);
  }
}, 180_000);

afterAll(async () => {
  await api.close();
});

describe("catalog size", () => {
  // cites: REQ-007/AC-004, IF-001@1.7.0#createProduct, IF-001@1.7.0#listProducts
  it("saves a 101st product when the catalog holds 100 products, with no size-limit error, and lists them all", async () => {
    const created = await addProduct();
    expect(created.statusCode).toBe(201);
    expect(created.body.code).toBe(undefined);
    productIds.push(created.body.id);

    const listed = await listIds("/products");
    const missing = productIds.filter((id) => !listed.includes(id));
    expect(missing).toHaveLength(0);
    expect(listed).toContain(created.body.id);
  });

  // cites: REQ-007/AC-007, IF-001@1.7.0#createProduct, IF-001@1.7.0#createDish, IF-001@1.7.0#listProducts, IF-001@1.7.0#listDishes
  it("still adds a product and saves a dish with 100 products and 50 dishes, and lists every item", async () => {
    const product = await addProduct();
    expect(product.statusCode).toBe(201);
    productIds.push(product.body.id);

    const dish = await addDish([productIds[0] as string, productIds[1] as string]);
    expect(dish.statusCode).toBe(201);
    dishIds.push(dish.body.id);

    const listedProducts = await listIds("/products");
    const listedDishes = await listIds("/dishes");
    expect(productIds.filter((id) => !listedProducts.includes(id))).toHaveLength(0);
    expect(dishIds.filter((id) => !listedDishes.includes(id))).toHaveLength(0);
    expect(listedDishes).toContain(dish.body.id);
  });
});
