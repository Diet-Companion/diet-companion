import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ZONE = "Europe/Rome";
// Saturday 2026-12-12 at noon in Rome: the week is 12-12 to 12-18.
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");

interface EntryBody {
  id: string;
  position: number;
  product: { id: string; name: string };
  grams: number | null;
  pieces: number | null;
  weight_grams: number;
  alternative: { entry_id: string; product_id: string; name: string; shop: string } | null;
  counts_towards_targets: boolean;
}

interface PlanBody {
  entries: EntryBody[];
  totals: { nutrient: string; total: number }[];
}

function setup() {
  let p = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    shoppingPlanStore: shopping,
    isOwner: () => true,
    clock: () => SATURDAY,
    timeZone: ZONE,
  });
  return { app, products };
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

const read = (ctx: Ctx) => ctx.app.inject({ method: "GET", url: "/shopping/plan" });
const add = (ctx: Ctx, payload: object) => ctx.app.inject({ method: "POST", url: "/shopping/plan/entries", payload });
const change = (ctx: Ctx, id: string, payload: object) =>
  ctx.app.inject({ method: "PATCH", url: `/shopping/plan/entries/${id}`, payload });
const remove = (ctx: Ctx, id: string) => ctx.app.inject({ method: "DELETE", url: `/shopping/plan/entries/${id}` });
const pair = (ctx: Ctx, id: string, partner: string) =>
  ctx.app.inject({ method: "PUT", url: `/shopping/plan/entries/${id}/alternative`, payload: { alternative_entry_id: partner } });
const unpair = (ctx: Ctx, id: string) => ctx.app.inject({ method: "DELETE", url: `/shopping/plan/entries/${id}/alternative` });
const plan = (res: { json(): unknown }): PlanBody => res.json() as PlanBody;
const protein = (body: PlanBody): number | undefined => body.totals.find((t) => t.nutrient === "protein")?.total;

function entryOf(body: PlanBody, productId: string): EntryBody {
  const found = body.entries.find((entry) => entry.product.id === productId);
  if (!found) throw new Error("entry missing");
  return found;
}

/** A plan with product A (Lidl, 20 g protein per 100 g) and B (Conad, 15 g) as entries, in this order. */
async function twoEntries(ctx: Ctx, aAmount: object, bAmount: object, b: Partial<NewProduct> = {}) {
  await ctx.app.inject({ method: "POST", url: "/shopping/plan" });
  const pa = await ctx.products.add(item("A", { shop: "Lidl", protein: 20 }));
  const pb = await ctx.products.add(item("B", { shop: "Conad", protein: 15, ...b }));
  await add(ctx, { product_id: pa.id, ...aAmount });
  const body = plan(await add(ctx, { product_id: pb.id, ...bAmount }));
  return { pa, pb, a: entryOf(body, pa.id).id, b: entryOf(body, pb.id).id };
}

describe("pairShoppingEntries", () => {
  // cites: REQ-018/AC-013
  it("keeps A at 600 g and sizes B at 15 g protein per 100 g to 800 g", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const res = await pair(ctx, a, b);
    expect(res.statusCode).toBe(200);
    const body = plan(res);
    expect(entryOf(body, pa.id)).toMatchObject({ grams: 600, pieces: null });
    expect(entryOf(body, pb.id)).toMatchObject({ grams: 800, pieces: null });
    expect(plan(await read(ctx))).toEqual(body);
  });

  // cites: REQ-018/AC-013
  it("sizes a piece-counted partner in whole pieces, rounded up", async () => {
    const ctx = setup();
    const { pb, a, b } = await twoEntries(ctx, { grams: 600 }, { pieces: 1 }, { piece_weight: 60 });
    const body = plan(await pair(ctx, a, b));
    // 800 g at 60 g a piece is 13.33 pieces, so 14.
    expect(entryOf(body, pb.id)).toMatchObject({ grams: null, pieces: 14, weight_grams: 840 });
  });

  // cites: REQ-018/AC-013
  it("pairing from the other side keeps that entry's amount and resizes the first", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 100 }, { grams: 800 });
    const body = plan(await pair(ctx, b, a));
    expect(entryOf(body, pb.id)).toMatchObject({ grams: 800 });
    expect(entryOf(body, pa.id)).toMatchObject({ grams: 600 });
  });

  // cites: REQ-018/AC-032
  it("names the partner's exact product and shop on both entries", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const body = plan(await pair(ctx, a, b));
    expect(entryOf(body, pa.id).alternative).toEqual({ entry_id: b, product_id: pb.id, name: "B", shop: "Conad" });
    expect(entryOf(body, pb.id).alternative).toEqual({ entry_id: a, product_id: pa.id, name: "A", shop: "Lidl" });
    expect(body.entries).toHaveLength(2);
  });

  // cites: REQ-018/AC-032
  it("answers null alternative for an entry in no pair", async () => {
    const ctx = setup();
    const { pa } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    expect(entryOf(plan(await read(ctx)), pa.id).alternative).toBeNull();
  });

  // cites: REQ-018/AC-014
  it("counts only one of the pair in the totals, the same protein either way", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 800 });
    expect(protein(plan(await read(ctx)))).toBe(240);
    const body = plan(await pair(ctx, a, b));
    expect(protein(body)).toBe(120);
    expect(entryOf(body, pa.id).counts_towards_targets).toBe(true);
    expect(entryOf(body, pb.id).counts_towards_targets).toBe(false);
    expect(protein(plan(await unpair(ctx, a)))).toBe(240);
    expect(protein(plan(await pair(ctx, b, a)))).toBe(120);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("refuses the same entry, and nothing changes", async () => {
    const ctx = setup();
    const { a } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const before = plan(await read(ctx));
    const res = await pair(ctx, a, a);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "shopping.pair_invalid", reasons: ["same_entry"] });
    expect(plan(await read(ctx))).toEqual(before);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("refuses a partner that is not on the plan, and nothing changes", async () => {
    const ctx = setup();
    const { a } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const before = plan(await read(ctx));
    const res = await pair(ctx, a, "no-such-entry");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "shopping.pair_invalid", reasons: ["partner_not_found"] });
    expect(plan(await read(ctx))).toEqual(before);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("refuses an entry that is already in a pair, from either side, and nothing changes", async () => {
    const ctx = setup();
    const { a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const c = await ctx.products.add(item("C", { protein: 12 }));
    const third = entryOf(plan(await add(ctx, { product_id: c.id, grams: 50 })), c.id).id;
    await pair(ctx, a, b);
    const before = plan(await read(ctx));
    for (const [id, partner] of [
      [a, third],
      [third, b],
    ] as const) {
      const res = await pair(ctx, id, partner);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "shopping.pair_invalid", reasons: ["already_paired"] });
    }
    expect(plan(await read(ctx))).toEqual(before);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("refuses a product with 0 protein, and nothing changes", async () => {
    const ctx = setup();
    const { a } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const water = await ctx.products.add(item("Water", { protein: 0 }));
    const w = entryOf(plan(await add(ctx, { product_id: water.id, grams: 500 })), water.id).id;
    const before = plan(await read(ctx));
    for (const [id, partner] of [
      [a, w],
      [w, a],
    ] as const) {
      const res = await pair(ctx, id, partner);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "shopping.pair_invalid", reasons: ["no_protein"] });
    }
    expect(plan(await read(ctx))).toEqual(before);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("answers 404 for an unknown entry and request.invalid for a bad body", async () => {
    const ctx = setup();
    const { a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    expect((await pair(ctx, "no-such-entry", b)).statusCode).toBe(404);
    for (const payload of [{}, { alternative_entry_id: 5 }, { alternative_entry_id: b, other: 1 }]) {
      const res = await ctx.app.inject({ method: "PUT", url: `/shopping/plan/entries/${a}/alternative`, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
  });
});

describe("unpairShoppingEntries", () => {
  // cites: IF-001@2.1.0#unpairShoppingEntries, REQ-018/AC-014
  it("clears both pointers, keeps both amounts and counts both", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    await pair(ctx, a, b);
    const res = await unpair(ctx, b);
    expect(res.statusCode).toBe(200);
    const body = plan(res);
    expect(entryOf(body, pa.id)).toMatchObject({ grams: 600, alternative: null, counts_towards_targets: true });
    expect(entryOf(body, pb.id)).toMatchObject({ grams: 800, alternative: null, counts_towards_targets: true });
  });

  // cites: IF-001@2.1.0#unpairShoppingEntries
  it("refuses an entry in no pair with not_paired, and answers 404 for an unknown entry", async () => {
    const ctx = setup();
    const { a } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const res = await unpair(ctx, a);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "shopping.pair_invalid", reasons: ["not_paired"] });
    expect((await unpair(ctx, "no-such-entry")).statusCode).toBe(404);
  });
});

describe("changeShoppingEntry in a pair", () => {
  // cites: REQ-018/AC-013, R-017
  it("resizes the partner when either side changes", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    await pair(ctx, a, b);
    const first = plan(await change(ctx, a, { grams: 300 }));
    expect(entryOf(first, pa.id).grams).toBe(300);
    expect(entryOf(first, pb.id).grams).toBe(400);
    const second = plan(await change(ctx, b, { grams: 200 }));
    expect(entryOf(second, pb.id).grams).toBe(200);
    expect(entryOf(second, pa.id).grams).toBe(150);
    expect(plan(await read(ctx))).toEqual(second);
  });

  // cites: REQ-018/AC-013, R-017
  it("resizes a piece-counted partner in whole pieces, rounded up", async () => {
    const ctx = setup();
    const { pb, a, b } = await twoEntries(ctx, { grams: 600 }, { pieces: 1 }, { piece_weight: 60 });
    await pair(ctx, a, b);
    // 300 g of A is 60 g protein: 400 g of B, 6.67 pieces, so 7.
    expect(entryOf(plan(await change(ctx, a, { grams: 300 })), pb.id)).toMatchObject({ pieces: 7, grams: null });
  });

  // cites: R-017
  it("changes only the entry itself when it is in no pair", async () => {
    const ctx = setup();
    const { pa, pb, a } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    const body = plan(await change(ctx, a, { grams: 300 }));
    expect(entryOf(body, pa.id).grams).toBe(300);
    expect(entryOf(body, pb.id).grams).toBe(100);
  });
});

describe("an alternative leaves the plan", () => {
  // cites: REQ-018/AC-035, R-024
  it("keeps A with 600 g as an ordinary entry when B is removed", async () => {
    const ctx = setup();
    const { pa, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    await pair(ctx, a, b);
    const res = await remove(ctx, b);
    expect(res.statusCode).toBe(200);
    const body = plan(res);
    expect(body.entries).toHaveLength(1);
    expect(entryOf(body, pa.id)).toMatchObject({ grams: 600, alternative: null, counts_towards_targets: true });
    expect(protein(body)).toBe(120);
  });

  // cites: REQ-018/AC-035, R-024
  it("keeps the partner as an ordinary entry when the removed one is the first of the pair", async () => {
    const ctx = setup();
    const { pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    await pair(ctx, a, b);
    const body = plan(await remove(ctx, a));
    expect(entryOf(body, pb.id)).toMatchObject({ grams: 800, alternative: null, counts_towards_targets: true });
  });

  // cites: REQ-018/AC-035, R-024
  it("leaves the partner ordinary when the product of one side is soft-deleted", async () => {
    const ctx = setup();
    const { pa, pb, a, b } = await twoEntries(ctx, { grams: 600 }, { grams: 100 });
    await pair(ctx, a, b);
    expect((await ctx.app.inject({ method: "DELETE", url: `/products/${pb.id}` })).statusCode).toBe(200);
    const body = plan(await read(ctx));
    expect(body.entries).toHaveLength(1);
    expect(entryOf(body, pa.id)).toMatchObject({ grams: 600, alternative: null, counts_towards_targets: true });
  });
});
