import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore } from "./products.js";

function setup() {
  let n = 0;
  const store = new InMemoryProductStore(() => `id-${++n}`);
  const app = buildApp({ store, isOwner: () => true });
  return { app, store };
}

type App = ReturnType<typeof setup>["app"];

const BODY = { name: "Product A", shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" };

const create = (app: App, body: object) => app.inject({ method: "POST", url: "/products", payload: body });
const edit = (app: App, id: string, body: object) =>
  app.inject({ method: "PATCH", url: `/products/${id}`, payload: body });

describe("product type on createProduct", () => {
  // cites: REQ-002/AC-020, REQ-019/AC-006
  it("saves the product with type fish", async () => {
    const { app, store } = setup();
    const res = await create(app, { ...BODY, type: "fish" });
    expect(res.statusCode).toBe(201);
    expect(res.json().type).toBe("fish");
    expect(store.list()[0]?.type).toBe("fish");
    const read = await app.inject({ method: "GET", url: `/products/${res.json().id}` });
    expect(read.json().type).toBe("fish");
  });

  // cites: REQ-002/AC-021
  it("saves no type when the type is left out", async () => {
    const { app, store } = setup();
    const res = await create(app, BODY);
    expect(res.statusCode).toBe(201);
    expect(res.json().type).toBeNull();
    expect(store.list()[0]).not.toHaveProperty("type");
  });

  // cites: REQ-002/AC-021
  it("saves no type when the type is null", async () => {
    const { app, store } = setup();
    const res = await create(app, { ...BODY, type: null });
    expect(res.statusCode).toBe(201);
    expect(res.json().type).toBeNull();
    expect(store.list()[0]).not.toHaveProperty("type");
  });

  // cites: REQ-002/AC-022
  it("refuses type snacks and saves nothing", async () => {
    const { app, store } = setup();
    const res = await create(app, { ...BODY, type: "snacks" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("product.type_invalid");
    expect(res.json().allowed).toEqual(["fruits", "vegetable", "meat", "fish", "bread", "other"]);
    expect(store.list()).toHaveLength(0);
  });

  // cites: REQ-002/AC-022
  it("refuses an empty string and a number as the type", async () => {
    const { app, store } = setup();
    expect((await create(app, { ...BODY, type: "" })).json().code).toBe("product.type_invalid");
    expect((await create(app, { ...BODY, type: 5 })).json().code).toBe("product.type_invalid");
    expect(store.list()).toHaveLength(0);
  });
});

describe("product type on editProduct", () => {
  // cites: REQ-002/AC-020, R-005
  it("applies a change to only the type in place, with the same id", async () => {
    const { app, store } = setup();
    const p = await store.add({ ...BODY, source: "manual" });
    const res = await edit(app, p.id, { type: "meat" });
    expect(res.statusCode).toBe(200);
    expect(res.json().versioned).toBe(false);
    expect(res.json().replaced_id).toBeNull();
    expect(res.json().product.id).toBe(p.id);
    expect(res.json().product.type).toBe("meat");
    expect(store.list()).toHaveLength(1);
  });

  // cites: REQ-002/AC-021
  it("clears the type with null, in place", async () => {
    const { app, store } = setup();
    const p = await store.add({ ...BODY, source: "manual", type: "bread" });
    const res = await edit(app, p.id, { type: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().versioned).toBe(false);
    expect(res.json().product.type).toBeNull();
  });

  // cites: REQ-002/AC-020
  it("keeps the type on the new version after a nutrient edit", async () => {
    const { app, store } = setup();
    const p = await store.add({ ...BODY, source: "manual", type: "fish" });
    const res = await edit(app, p.id, { calories: 120 });
    expect(res.statusCode).toBe(201);
    expect(res.json().versioned).toBe(true);
    expect(res.json().product.id).not.toBe(p.id);
    expect(res.json().product.type).toBe("fish");
  });

  // cites: REQ-002/AC-022
  it("refuses type snacks and changes nothing", async () => {
    const { app, store } = setup();
    const p = await store.add({ ...BODY, source: "manual", type: "fish" });
    const res = await edit(app, p.id, { type: "snacks", calories: 120 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("product.type_invalid");
    expect(store.list()).toHaveLength(1);
    expect((await store.get(p.id))?.product).toMatchObject({ type: "fish", calories: 100 });
  });
});

describe("shop order", () => {
  // cites: REQ-019/AC-006
  it("adds a new shop once, normalised", async () => {
    const { app, store } = setup();
    await create(app, { ...BODY, shop: "Shop  New" });
    expect(store.shopOrder()).toEqual([{ shop_key: "shop new", shop: "Shop New" }]);
  });

  // cites: REQ-019/AC-006, R-003
  it("adds nothing for the same shop in different letter case", async () => {
    const { app, store } = setup();
    await create(app, { ...BODY, shop: "Shop New" });
    const res = await create(app, { ...BODY, name: "Product B", shop: "SHOP new " });
    expect(res.statusCode).toBe(201);
    expect(store.shopOrder()).toHaveLength(1);
  });

  // cites: REQ-019/AC-006
  it("adds the shop of an in-place shop change and of a versioned edit, in order", async () => {
    const { app, store } = setup();
    const p = await store.add({ ...BODY, source: "manual" });
    await edit(app, p.id, { shop: "Second" });
    await edit(app, p.id, { shop: "Third", calories: 120 });
    expect(store.shopOrder().map((s) => s.shop_key)).toEqual(["shop a", "second", "third"]);
  });

  // cites: REQ-019/AC-006
  it("adds the shop of a lookup save", async () => {
    const { store } = setup();
    await store.add({ ...BODY, shop: "любой", source: "lookup" });
    expect(store.shopOrder().map((s) => s.shop_key)).toEqual(["любой"]);
  });
});
