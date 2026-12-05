import { describe, expect, it } from "vitest";
import type { LookupValues, ProductLookupProvider } from "@diet-companion/label-reader";
import { buildApp } from "./app.js";
import { InMemoryProductStore } from "./products.js";

const ANY = "любой";
const NONE: LookupValues = {
  calories: null,
  protein: null,
  fat: null,
  carbohydrate: null,
  sugars: null,
  fibre: null,
  salt: null,
};
const ALL: Partial<LookupValues> = { calories: 57, protein: 0.4, fat: 0.1 };

/** A lookup provider scripted with one result for every name; it records each call. */
class ScriptedLookup implements ProductLookupProvider {
  readonly calls: Array<{ name: string; runId?: string }> = [];
  constructor(private readonly result: Partial<LookupValues> | Error) {}
  async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
    this.calls.push({ name, runId });
    if (this.result instanceof Error) throw this.result;
    return { ...NONE, ...this.result };
  }
}

function setup(result: Partial<LookupValues> | Error, owner = true) {
  let n = 0;
  const store = new InMemoryProductStore(() => `id-${++n}`);
  const provider = new ScriptedLookup(result);
  const app = buildApp({ store, lookupProvider: provider, isOwner: owner ? () => true : undefined });
  return { app, store, provider };
}

type App = ReturnType<typeof setup>["app"];

function lookup(app: App, body: unknown, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: "/products/lookup", payload: body as object, headers });
}

async function seed(store: InMemoryProductStore, name: string, shop: string) {
  await store.add({ name, shop, calories: 100, protein: 1, fat: 1, source: "manual" });
}

describe("addProductByLookup", () => {
  // cites: REQ-004/AC-001
  it("saves a product found with calories, protein and fat, with source lookup and no review step", async () => {
    const { app, store, provider } = setup({ ...ALL, carbohydrate: 15, salt: 0 });
    const res = await lookup(app, { name: "  pear " });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      name: "pear",
      shop: ANY,
      calories: 57,
      protein: 0.4,
      fat: 0.1,
      carbohydrate: 15,
      salt: 0,
      source: "lookup",
    });
    expect(res.json()).not.toHaveProperty("sugars");
    expect(store.list()).toHaveLength(1);
    expect(provider.calls).toEqual([{ name: "pear", runId: undefined }]);
  });

  // cites: REQ-004/AC-002
  it("saves the product with shop любой", async () => {
    const { app, store } = setup(ALL);
    await lookup(app, { name: "pear" });
    expect(store.list()[0]!.shop).toBe(ANY);
  });

  // cites: REQ-004/AC-004
  it("answers 422 values_missing for all three and saves nothing when nothing is found", async () => {
    const { app, store } = setup({});
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: "product.values_missing",
      missing: ["calories", "protein", "fat"],
      recognised: { name: "pear", shop: ANY },
    });
    expect(store.list()).toHaveLength(0);
  });

  // cites: REQ-004/AC-004, REQ-004/AC-005
  it("saves with source lookup through createProduct once the missing values are supplied", async () => {
    const { app, store } = setup({ calories: 57, fat: 0.1 });
    const first = await lookup(app, { name: "pear" });
    const { recognised } = first.json() as { recognised: Record<string, unknown> };
    const res = await app.inject({
      method: "POST",
      url: "/products",
      payload: { ...recognised, protein: 0.4, source: "lookup" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: "pear", shop: ANY, calories: 57, protein: 0.4, fat: 0.1, source: "lookup" });
    expect(store.list()).toHaveLength(1);
  });

  // cites: REQ-004/AC-005
  it("lists protein only as missing and returns the values found", async () => {
    const { app } = setup({ calories: 57, fat: 0.1 });
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: "product.values_missing",
      missing: ["protein"],
      recognised: { name: "pear", shop: ANY, calories: 57, fat: 0.1 },
    });
    expect(res.json().recognised).not.toHaveProperty("protein");
  });

  // cites: REQ-004/AC-006
  it("does not save a product while protein is missing", async () => {
    const { app, store } = setup({ calories: 57, fat: 0.1 });
    await lookup(app, { name: "pear" });
    expect(store.list()).toHaveLength(0);
  });

  // cites: REQ-004/AC-007
  it("answers 409 and does not call the provider when the same name and shop exist", async () => {
    const { app, store, provider } = setup(ALL);
    await seed(store, "pear", ANY);
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "product.duplicate_name_shop" });
    expect(provider.calls).toHaveLength(0);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ name: "pear", calories: 100, source: "manual" });
  });

  // cites: REQ-004/AC-008
  it("answers 409 for the same name in another letter case with extra spaces, without a provider call", async () => {
    const { app, store, provider } = setup(ALL);
    await seed(store, "pear", ANY);
    const res = await lookup(app, { name: " PEAR " });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "product.duplicate_name_shop" });
    expect(provider.calls).toHaveLength(0);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ name: "pear", calories: 100 });
  });

  // cites: REQ-004/AC-009
  it("saves the product when the same name exists only in another shop", async () => {
    const { app, store } = setup(ALL);
    await seed(store, "pear", "Shop A");
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: "pear", shop: ANY, source: "lookup" });
    expect(store.list()).toHaveLength(2);
    expect(store.list()[0]).toMatchObject({ name: "pear", shop: "Shop A", calories: 100, source: "manual" });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("answers 502 lookup.unavailable and saves nothing when the provider fails", async () => {
    const { app, store, provider } = setup(new Error("provider down"));
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "lookup.unavailable" });
    expect(provider.calls).toHaveLength(1);
    expect(store.list()).toHaveLength(0);
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("answers 400 request.invalid without a provider call for a bad body", async () => {
    const { app, provider } = setup(ALL);
    const bodies = [{}, { name: "   " }, { name: 5 }, { name: "pear", shop: "Shop A" }, [], { name: "x".repeat(201) }];
    for (const body of bodies) {
      const res = await lookup(app, body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "request.invalid" });
    }
    expect(provider.calls).toHaveLength(0);
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("accepts a name of exactly 200 characters", async () => {
    const { app } = setup(ALL);
    expect((await lookup(app, { name: "x".repeat(200) })).statusCode).toBe(201);
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("refuses a request without an Owner session and does not call the provider", async () => {
    const { app, provider } = setup(ALL, false);
    const res = await lookup(app, { name: "pear" });
    expect(res.statusCode).toBe(401);
    expect(provider.calls).toHaveLength(0);
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("passes the run id to the provider", async () => {
    const { app, provider } = setup(ALL);
    await lookup(app, { name: "pear" }, { "x-run-id": "run-1" });
    expect(provider.calls).toEqual([{ name: "pear", runId: "run-1" }]);
  });

  // cites: IF-001@1.7.0#createProduct, R-003
  it("answers the same 409 from createProduct for a lookup save that races on the same name", async () => {
    const { app, store } = setup(ALL);
    await seed(store, "pear", ANY);
    const res = await app.inject({
      method: "POST",
      url: "/products",
      payload: { name: "pear", shop: ANY, calories: 57, protein: 0.4, fat: 0.1, source: "lookup" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "product.duplicate_name_shop" });
  });
});
