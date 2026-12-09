import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ZONE = "Europe/Rome";
// Saturday 2026-12-12 at noon in Rome: the week is 12-12 to 12-18.
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");
const WEDNESDAY = new Date("2026-12-16T11:00:00.000Z");
const AFTER_WEEK = new Date("2026-12-21T11:00:00.000Z");

interface PlanBody {
  id: string;
  ended: boolean;
  entries: {
    id: string;
    position: number;
    product: { id: string; name: string; type: string | null };
    grams: number | null;
    pieces: number | null;
    weight_grams: number;
    mark: string | null;
  }[];
}

function setup(owner = true) {
  const state = { now: SATURDAY };
  let p = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    shoppingPlanStore: shopping,
    isOwner: owner ? () => true : undefined,
    clock: () => state.now,
    timeZone: ZONE,
  });
  return { app, products, shopping, state };
}

type Ctx = ReturnType<typeof setup>;

const item = (name: string, extra: Partial<NewProduct> = {}): NewProduct => ({
  name,
  shop: "Shop A",
  calories: 100,
  protein: 10,
  fat: 5,
  source: "manual",
  ...extra,
});

const start = (ctx: Ctx) => ctx.app.inject({ method: "POST", url: "/shopping/plan" });
const read = (ctx: Ctx) => ctx.app.inject({ method: "GET", url: "/shopping/plan" });
const add = (ctx: Ctx, payload: object) => ctx.app.inject({ method: "POST", url: "/shopping/plan/entries", payload });
const change = (ctx: Ctx, id: string, payload: object) =>
  ctx.app.inject({ method: "PATCH", url: `/shopping/plan/entries/${id}`, payload });
const remove = (ctx: Ctx, id: string) => ctx.app.inject({ method: "DELETE", url: `/shopping/plan/entries/${id}` });
const plan = (res: { json(): unknown }): PlanBody => res.json() as PlanBody;
const names = (body: PlanBody): string[] => body.entries.map((entry) => entry.product.name);

async function started(ctx: Ctx, ...products: NewProduct[]): Promise<string[]> {
  await start(ctx);
  const ids: string[] = [];
  for (const product of products) {
    const saved = await ctx.products.add(product);
    ids.push(saved.id);
    expect((await add(ctx, { product_id: saved.id, grams: 100 })).statusCode).toBe(201);
  }
  return ids;
}

async function expectRefused(ctx: Ctx, payload: object, reasons: string[]): Promise<void> {
  const before = plan(await read(ctx));
  const res = await add(ctx, payload);
  expect(res.statusCode).toBe(400);
  expect(res.json().code).toBe("shopping.entry_invalid");
  expect(res.json().reasons).toEqual(reasons);
  expect(plan(await read(ctx))).toEqual(before);
}

describe("addShoppingEntry", () => {
  // cites: REQ-018/AC-006
  it("adds product C with 500 g after the existing entries and answers 201 with the plan", async () => {
    const ctx = setup();
    await started(ctx, item("A"));
    const c = await ctx.products.add(item("C"));
    const res = await add(ctx, { product_id: c.id, grams: 500 });
    expect(res.statusCode).toBe(201);
    const body = plan(res);
    expect(names(body)).toEqual(["A", "C"]);
    expect(body.entries[1]).toMatchObject({ grams: 500, pieces: null, weight_grams: 500, mark: null });
    expect(body.entries.map((entry) => entry.position)).toEqual([0, 1]);
    expect(names(plan(await read(ctx)))).toEqual(["A", "C"]);
  });

  // cites: REQ-018/AC-006
  it("adds a product with pieces and weighs it by its piece weight", async () => {
    const ctx = setup();
    await start(ctx);
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    const res = await add(ctx, { product_id: egg.id, pieces: 3 });
    expect(res.statusCode).toBe(201);
    expect(plan(res).entries[0]).toMatchObject({ grams: null, pieces: 3, weight_grams: 150 });
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("answers 404 shopping.plan_not_found when no plan was started", async () => {
    const ctx = setup();
    const c = await ctx.products.add(item("C"));
    const res = await add(ctx, { product_id: c.id, grams: 500 });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("shopping.plan_not_found");
  });

  // cites: IF-001@2.1.0#addShoppingEntry, IF-001@2.1.0#changeShoppingEntry, IF-001@2.1.0#removeShoppingEntry
  it("refuses the three operations without an Owner session", async () => {
    const ctx = setup(false);
    expect((await add(ctx, { product_id: "p-1", grams: 5 })).statusCode).toBe(401);
    expect((await change(ctx, "s-1", { grams: 5 })).statusCode).toBe(401);
    expect((await remove(ctx, "s-1")).statusCode).toBe(401);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses a missing product_id with subject_missing and saves nothing", async () => {
    const ctx = setup();
    await started(ctx, item("A"));
    await expectRefused(ctx, { grams: 100 }, ["subject_missing"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses an unknown product with product_not_found and saves nothing", async () => {
    const ctx = setup();
    await started(ctx, item("A"));
    await expectRefused(ctx, { product_id: "no-such-product", grams: 100 }, ["product_not_found"]);
  });

  // cites: REQ-020/AC-013, R-006
  it("refuses a soft-deleted product with product_not_selectable and saves nothing", async () => {
    const ctx = setup();
    await started(ctx, item("A"));
    const p = await ctx.products.add(item("P"));
    await ctx.products.softDelete(p.id, SATURDAY);
    await expectRefused(ctx, { product_id: p.id, grams: 100 }, ["product_not_selectable"]);
  });

  // cites: REQ-020/AC-013, R-004
  it("refuses a replaced product with product_not_selectable", async () => {
    const ctx = setup();
    await start(ctx);
    const p = await ctx.products.add(item("P"));
    await ctx.products.edit(p.id, { protein: 12 });
    await expectRefused(ctx, { product_id: p.id, grams: 100 }, ["product_not_selectable"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry, A-063
  it("refuses a product already on the plan with product_already_on_plan", async () => {
    const ctx = setup();
    const [a] = await started(ctx, item("A"));
    await expectRefused(ctx, { product_id: a, grams: 200 }, ["product_already_on_plan"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses no amount and two amounts with amount_missing", async () => {
    const ctx = setup();
    await start(ctx);
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    await expectRefused(ctx, { product_id: egg.id }, ["amount_missing"]);
    await expectRefused(ctx, { product_id: egg.id, grams: 100, pieces: 2 }, ["amount_missing"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses zero, negative, fractional and non-number amounts with amount_invalid", async () => {
    const ctx = setup();
    await start(ctx);
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    await expectRefused(ctx, { product_id: egg.id, grams: 0 }, ["amount_invalid"]);
    await expectRefused(ctx, { product_id: egg.id, grams: -5 }, ["amount_invalid"]);
    await expectRefused(ctx, { product_id: egg.id, grams: 10.5 }, ["amount_invalid"]);
    await expectRefused(ctx, { product_id: egg.id, pieces: "2" }, ["amount_invalid"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses pieces for a product with no piece weight with piece_without_weight", async () => {
    const ctx = setup();
    await start(ctx);
    const a = await ctx.products.add(item("A"));
    await expectRefused(ctx, { product_id: a.id, pieces: 2 }, ["piece_without_weight"]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("refuses a field that is not allowed with request.invalid", async () => {
    const ctx = setup();
    await start(ctx);
    const a = await ctx.products.add(item("A"));
    const res = await add(ctx, { product_id: a.id, grams: 100, mark: "bought" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("request.invalid");
    expect(plan(await read(ctx)).entries).toEqual([]);
  });

  // cites: REQ-020/AC-008
  it("adds product C on the Wednesday after a Saturday plan and after the week ended", async () => {
    const ctx = setup();
    await start(ctx);
    const c = await ctx.products.add(item("C"));
    const d = await ctx.products.add(item("D"));
    ctx.state.now = WEDNESDAY;
    const wednesday = await add(ctx, { product_id: c.id, grams: 100 });
    expect(wednesday.statusCode).toBe(201);
    expect(plan(wednesday).ended).toBe(false);
    ctx.state.now = AFTER_WEEK;
    const after = await add(ctx, { product_id: d.id, grams: 100 });
    expect(after.statusCode).toBe(201);
    expect(plan(after).ended).toBe(true);
    expect(names(plan(after))).toEqual(["C", "D"]);
  });
});

describe("changeShoppingEntry and removeShoppingEntry", () => {
  // cites: REQ-018/AC-008
  it("changes A from 400 g to 600 g", async () => {
    const ctx = setup();
    await start(ctx);
    const a = await ctx.products.add(item("A"));
    const added = plan(await add(ctx, { product_id: a.id, grams: 400 }));
    const entry = added.entries[0];
    expect(entry).toBeDefined();
    const res = await change(ctx, entry?.id ?? "", { grams: 600 });
    expect(res.statusCode).toBe(200);
    expect(plan(res).entries[0]).toMatchObject({ id: entry?.id, grams: 600, pieces: null, weight_grams: 600, mark: null });
    expect(plan(await read(ctx)).entries[0]).toMatchObject({ grams: 600 });
  });

  // cites: REQ-018/AC-008
  it("changes an amount in grams to an amount in pieces", async () => {
    const ctx = setup();
    await start(ctx);
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    const entry = plan(await add(ctx, { product_id: egg.id, grams: 400 })).entries[0];
    const res = await change(ctx, entry?.id ?? "", { pieces: 4 });
    expect(plan(res).entries[0]).toMatchObject({ grams: null, pieces: 4, weight_grams: 200 });
  });

  // cites: IF-001@2.1.0#changeShoppingEntry
  it("refuses a bad amount and an empty body, and answers 404 for an unknown entry", async () => {
    const ctx = setup();
    await start(ctx);
    const a = await ctx.products.add(item("A"));
    const entry = plan(await add(ctx, { product_id: a.id, grams: 400 })).entries[0];
    const id = entry?.id ?? "";
    const invalid = await change(ctx, id, { grams: 0 });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: "shopping.entry_invalid", reasons: ["amount_invalid"] });
    const noWeight = await change(ctx, id, { pieces: 2 });
    expect(noWeight.json().reasons).toEqual(["piece_without_weight"]);
    const both = await change(ctx, id, { grams: 5, pieces: 2 });
    expect(both.json().reasons).toEqual(["amount_missing"]);
    const empty = await change(ctx, id, {});
    expect(empty.statusCode).toBe(400);
    expect(empty.json().code).toBe("request.invalid");
    const unknown = await change(ctx, "no-such-entry", { grams: 5 });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe("shopping.entry_not_found");
    expect(plan(await read(ctx)).entries[0]).toMatchObject({ grams: 400 });
  });

  // cites: REQ-018/AC-007
  it("removes A so that it is no longer on the plan", async () => {
    const ctx = setup();
    await started(ctx, item("A"), item("B"));
    const before = plan(await read(ctx));
    const a = before.entries.find((entry) => entry.product.name === "A");
    const res = await remove(ctx, a?.id ?? "");
    expect(res.statusCode).toBe(200);
    expect(names(plan(res))).toEqual(["B"]);
    expect(names(plan(await read(ctx)))).toEqual(["B"]);
  });

  // cites: IF-001@2.1.0#removeShoppingEntry
  it("answers 404 shopping.entry_not_found for an unknown entry and changes nothing", async () => {
    const ctx = setup();
    await started(ctx, item("A"));
    const res = await remove(ctx, "no-such-entry");
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("shopping.entry_not_found");
    expect(names(plan(await read(ctx)))).toEqual(["A"]);
  });
});

describe("catalog changes and the plan", () => {
  const edit = (ctx: Ctx, id: string, payload: object) =>
    ctx.app.inject({ method: "PATCH", url: `/products/${id}`, payload });

  // cites: REQ-020/AC-009
  it("takes product P off the plan on a nutrient edit, with no notice", async () => {
    const ctx = setup();
    const [p, q] = await started(ctx, item("P"), item("Q"));
    const res = await edit(ctx, p ?? "", { protein: 12 });
    expect(res.statusCode).toBe(201);
    expect(Object.keys(res.json()).sort()).toEqual(["product", "replaced_id", "versioned"]);
    const after = plan(await read(ctx));
    expect(after.entries.map((entry) => entry.product.id)).toEqual([q]);
  });

  // cites: REQ-020/AC-009
  it("takes product P off the plan on a soft delete", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P"));
    const res = await ctx.app.inject({ method: "DELETE", url: `/products/${p}` });
    expect(res.statusCode).toBe(200);
    expect(plan(await read(ctx)).entries).toEqual([]);
  });

  // cites: REQ-020/AC-010
  it("does not add the new version, and the Owner adds P2 to the plan", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P"));
    const edited = await edit(ctx, p ?? "", { protein: 12 });
    const p2 = (edited.json() as { product: { id: string } }).product.id;
    expect(plan(await read(ctx)).entries).toEqual([]);
    const res = await add(ctx, { product_id: p2, grams: 250 });
    expect(res.statusCode).toBe(201);
    expect(plan(res).entries.map((entry) => entry.product.id)).toEqual([p2]);
  });

  // cites: REQ-020/AC-011
  it("does not put P back on the plan when it is restored", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P"));
    await ctx.app.inject({ method: "DELETE", url: `/products/${p}` });
    const restored = await ctx.app.inject({ method: "POST", url: `/products/${p}/restore` });
    expect(restored.statusCode).toBe(200);
    expect(plan(await read(ctx)).entries).toEqual([]);
  });

  // cites: REQ-020/AC-012
  it("adds P to the plan after it was restored", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P"));
    await ctx.app.inject({ method: "DELETE", url: `/products/${p}` });
    await ctx.app.inject({ method: "POST", url: `/products/${p}/restore` });
    const res = await add(ctx, { product_id: p, grams: 300 });
    expect(res.statusCode).toBe(201);
    expect(names(plan(res))).toEqual(["P"]);
  });

  // cites: REQ-020/AC-014, R-005
  it("keeps P on the plan and shows its new name after a name edit", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P"));
    const before = plan(await read(ctx)).entries[0];
    const res = await edit(ctx, p ?? "", { name: "P renamed" });
    expect(res.statusCode).toBe(200);
    const after = plan(await read(ctx));
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({ id: before?.id, grams: 100 });
    expect(names(after)).toEqual(["P renamed"]);
  });

  // cites: REQ-020/AC-015, R-005
  it("keeps P on the plan with type fish after a type edit from other", async () => {
    const ctx = setup();
    const [p] = await started(ctx, item("P", { type: "other" }));
    expect(plan(await read(ctx)).entries[0]?.product.type).toBe("other");
    const res = await edit(ctx, p ?? "", { type: "fish" });
    expect(res.statusCode).toBe(200);
    const after = plan(await read(ctx));
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]?.product.type).toBe("fish");
  });
});
