import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ANY = "любой";
// Saturday 2026-12-12 at noon in Rome.
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");

const product = (name: string, shop: string): NewProduct => ({
  name,
  shop,
  calories: 100,
  protein: 10,
  fat: 5,
  source: "manual",
});

interface ListBody {
  groups: { shop: string; position: number }[];
}

/** shop_order knows only "Known A" then "Known B"; the other shops have no shop_order row. */
async function listShops(shopsOnPlan: string[]): Promise<string[]> {
  let p = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    shoppingPlanStore: shopping,
    isOwner: () => true,
    clock: () => SATURDAY,
    timeZone: "Europe/Rome",
    shopOrder: async () => [
      { shop_key: "known a", shop: "Known A" },
      { shop_key: "known b", shop: "Known B" },
    ],
  });
  await app.inject({ method: "POST", url: "/shopping/plan" });
  for (const [index, shop] of shopsOnPlan.entries()) {
    const saved = await products.add(product(`Item ${index}`, shop));
    const res = await app.inject({
      method: "POST",
      url: "/shopping/plan/entries",
      payload: { product_id: saved.id, grams: 100 },
    });
    expect(res.statusCode).toBe(201);
  }
  const res = await app.inject({ method: "GET", url: "/shopping/list" });
  expect(res.statusCode).toBe(200);
  return (res.json() as ListBody).groups.map((group) => group.shop);
}

describe("getShoppingList shop missing from shop_order", () => {
  // cites: ADR-027/C-006, R-025, R-026
  it("puts a shop with no shop_order row after the known new shops and before 'любой'", async () => {
    expect(await listShops([ANY, "Orphan", "Known B", "Lidl", "Known A"])).toEqual([
      "Lidl",
      "Known A",
      "Known B",
      "Orphan",
      ANY,
    ]);
  });

  // cites: ADR-027/C-006, R-025, R-026
  it("orders two shops with no shop_order row by normalised name, whatever the order they were created in", async () => {
    expect(await listShops(["Zulu Mart", ANY, "Known B", "alpha mart", "Known A"])).toEqual([
      "Known A",
      "Known B",
      "alpha mart",
      "Zulu Mart",
      ANY,
    ]);
  });
});
