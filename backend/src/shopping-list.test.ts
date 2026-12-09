import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct, type ProductType } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ZONE = "Europe/Rome";
// Saturday 2026-12-12 at noon in Rome: the week is 12-12 to 12-18.
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");
const ANY = "любой";

interface ItemBody {
  id: string;
  status: string;
  product: { name: string };
  alternative: { entry_id: string; name: string; shop: string } | null;
}

interface ListBody {
  plan_id: string;
  ended: boolean;
  groups: { shop: string; position: number; items: ItemBody[] }[];
}

function setup(owner = true) {
  let p = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    shoppingPlanStore: shopping,
    isOwner: owner ? () => true : undefined,
    clock: () => SATURDAY,
    timeZone: ZONE,
  });
  return { app, products, shopping };
}

type Ctx = ReturnType<typeof setup>;

const product = (name: string, shop: string, type?: ProductType): NewProduct => ({
  name,
  shop,
  calories: 100,
  protein: 10,
  fat: 5,
  source: "manual",
  ...(type ? { type } : {}),
});

/** Creates every product in the given order (so shop_order follows it), starts a plan and puts `onPlan` on it in order. */
async function seed(ctx: Ctx, products: NewProduct[], onPlan: string[] = products.map((entry) => entry.name)): Promise<void> {
  const ids = new Map<string, string>();
  for (const entry of products) ids.set(entry.name, (await ctx.products.add(entry)).id);
  await ctx.app.inject({ method: "POST", url: "/shopping/plan" });
  for (const name of onPlan) {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/shopping/plan/entries",
      payload: { product_id: ids.get(name), grams: 100 },
    });
    expect(res.statusCode).toBe(201);
  }
}

const list = (ctx: Ctx) => ctx.app.inject({ method: "GET", url: "/shopping/list" });
const body = (res: { json(): unknown }): ListBody => res.json() as ListBody;
const shops = (result: ListBody): string[] => result.groups.map((group) => group.shop);
const names = (result: ListBody, shop: string): string[] =>
  result.groups.find((group) => group.shop === shop)?.items.map((entry) => entry.product.name) ?? [];

describe("getShoppingList groups", () => {
  // cites: REQ-019/AC-001
  it("puts a Lidl product and a Conad product in separate groups, one per shop", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Lidl"), product("B", "Conad")]);
    const res = await list(ctx);
    expect(res.statusCode).toBe(200);
    const result = body(res);
    expect(result.groups).toHaveLength(2);
    expect(names(result, "Lidl")).toEqual(["A"]);
    expect(names(result, "Conad")).toEqual(["B"]);
  });

  // cites: REQ-019/AC-002, R-025
  it("orders the groups Conad, Eurospin, Lidl, with positions from 0", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Lidl"), product("B", "Conad"), product("C", "Eurospin")]);
    const result = body(await list(ctx));
    expect(shops(result)).toEqual(["Conad", "Eurospin", "Lidl"]);
    expect(result.groups.map((group) => group.position)).toEqual([0, 1, 2]);
  });

  // cites: REQ-019/AC-003, R-025
  it("makes 'любой' its own group and puts it last", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", ANY), product("B", "Lidl")]);
    const result = body(await list(ctx));
    expect(shops(result)).toEqual(["Lidl", ANY]);
    expect(names(result, ANY)).toEqual(["A"]);
  });

  // cites: REQ-019/AC-004, R-025
  it("puts a new shop before 'любой'", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Shop X"), product("B", ANY)], ["B", "A"]);
    expect(shops(body(await list(ctx)))).toEqual(["Shop X", ANY]);
  });

  // cites: REQ-019/AC-004, REQ-019/AC-009, R-025, R-026
  it("puts a new shop after Lidl and before 'любой'", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Shop X"), product("B", "Lidl"), product("C", ANY), product("D", "Conad")]);
    expect(shops(body(await list(ctx)))).toEqual(["Conad", "Lidl", "Shop X", ANY]);
  });

  // cites: REQ-019/AC-009, R-026
  it("lists two new shops in the order they were added, oldest first", async () => {
    const ctx = setup();
    await seed(
      ctx,
      [product("X1", "Shop X"), product("Y1", "Shop Y"), product("L1", "Lidl"), product("G1", ANY)],
      ["L1", "Y1", "X1", "G1"],
    );
    expect(shops(body(await list(ctx)))).toEqual(["Lidl", "Shop X", "Shop Y", ANY]);
  });

  // cites: REQ-019/AC-001, REQ-019/AC-002, R-025
  it("makes shops that differ only in letter case or spacing one group", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "lidl"), product("B", " LIDL "), product("C", "Li  dl")], ["B", "A", "C"]);
    const result = body(await list(ctx));
    expect(result.groups).toHaveLength(2);
    expect(names(result, "lidl")).toEqual(["A", "B"]);
  });

  // cites: REQ-019/AC-007
  it("keeps each of two alternatives in its own product's shop and names the other", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Lidl"), product("B", "Conad")]);
    const plan = (await ctx.app.inject({ method: "GET", url: "/shopping/plan" })).json() as { entries: { id: string; product: { name: string } }[] };
    const idOf = (name: string): string => plan.entries.find((entry) => entry.product.name === name)?.id ?? "";
    const paired = await ctx.app.inject({
      method: "PUT",
      url: `/shopping/plan/entries/${idOf("A")}/alternative`,
      payload: { alternative_entry_id: idOf("B") },
    });
    expect(paired.statusCode).toBe(200);
    const result = body(await list(ctx));
    expect(names(result, "Lidl")).toEqual(["A"]);
    expect(names(result, "Conad")).toEqual(["B"]);
    expect(result.groups.find((group) => group.shop === "Lidl")?.items[0]?.alternative).toMatchObject({
      entry_id: idOf("B"),
      name: "B",
      shop: "Conad",
    });
    expect(result.groups.find((group) => group.shop === "Conad")?.items[0]?.alternative?.entry_id).toBe(idOf("A"));
  });

  // cites: REQ-019/AC-001
  it("returns each item with its derived status and the plan's id and end flag", async () => {
    const ctx = setup();
    await seed(ctx, [product("A", "Lidl")]);
    const result = body(await list(ctx));
    expect(result.ended).toBe(false);
    expect(result.plan_id).toBe((await ctx.shopping.read())?.id);
    expect(result.groups[0]?.items[0]).toMatchObject({ status: "unmarked" });
  });

  // cites: REQ-019/AC-001
  it("answers 404 shopping.plan_not_found with no plan and 401 without an Owner session", async () => {
    const none = await list(setup());
    expect(none.statusCode).toBe(404);
    expect(none.json().code).toBe("shopping.plan_not_found");
    expect((await list(setup(false))).statusCode).toBe(401);
  });
});

describe("getShoppingList order within a shop", () => {
  // cites: REQ-019/AC-005, R-025
  it("orders Lidl products of types other, fish and fruits as fruits, fish, other", async () => {
    const ctx = setup();
    await seed(ctx, [product("O", "Lidl", "other"), product("F", "Lidl", "fish"), product("R", "Lidl", "fruits")]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["R", "F", "O"]);
  });

  // cites: REQ-019/AC-005, R-025
  it("orders all six types fruits, vegetable, meat, fish, bread, other", async () => {
    const ctx = setup();
    await seed(ctx, [
      product("t6", "Lidl", "other"),
      product("t5", "Lidl", "bread"),
      product("t4", "Lidl", "fish"),
      product("t3", "Lidl", "meat"),
      product("t2", "Lidl", "vegetable"),
      product("t1", "Lidl", "fruits"),
    ]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
  });

  // cites: REQ-019/AC-008, R-025
  it("treats a product with no type as other, after a fruits product", async () => {
    const ctx = setup();
    await seed(ctx, [product("D", "Lidl"), product("C", "Lidl", "fruits")]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["C", "D"]);
  });

  // cites: REQ-019/AC-008, R-025
  it("lists a product with no type and a product of type other by name", async () => {
    const ctx = setup();
    await seed(ctx, [product("B", "Lidl", "other"), product("A", "Lidl")]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["A", "B"]);
  });

  // cites: REQ-019/AC-010, R-026
  it("lists two fruits of Lidl alphabetically: Product A before Product B", async () => {
    const ctx = setup();
    await seed(ctx, [product("Product B", "Lidl", "fruits"), product("Product A", "Lidl", "fruits")]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["Product A", "Product B"]);
  });

  // cites: REQ-019/AC-010, R-026
  it("ignores letter case when ordering names of the same type", async () => {
    const ctx = setup();
    await seed(ctx, [product("banana", "Lidl", "fruits"), product("Cherry", "Lidl", "fruits"), product("Apple", "Lidl", "fruits")]);
    expect(names(body(await list(ctx)), "Lidl")).toEqual(["Apple", "banana", "Cherry"]);
  });
});
