import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryBalanceStore, type ShareSet } from "./balance-store.js";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import type { Meal } from "./plan-store.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";
import { InMemoryTargetStore, type TargetNutrient } from "./target-store.js";

const ZONE = "Europe/Rome";
// Saturday 2026-12-12 at noon in Rome: the week is 12-12 to 12-18 and the window 11-14 to 12-11 (REQ-018/AC-027).
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");
// One day in each of the four window weeks (11-14, 11-21, 11-28 and 12-05 start them).
const WEEK_DAYS = ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"];
const DINNER_30: ShareSet = { breakfast: 70, brunch: 0, lunch: 0, afternoon_snack: 0, dinner: 30 };

interface PlanBody {
  id: string;
  starts_on: string;
  ends_on: string;
  today: string;
  ended: boolean;
  entries: {
    id: string;
    position: number;
    product: { name: string };
    grams: number | null;
    pieces: number | null;
    weight_grams: number;
    mark: string | null;
    status: string;
    alternative: unknown;
    counts_towards_targets: boolean;
  }[];
  totals: {
    nutrient: string;
    total: number;
    minimum: number | null;
    maximum: number | null;
    status: string;
    signed_number: string | null;
  }[];
  meal_targets: { meal: string; nutrient: string; share: number; minimum: number; maximum: number; unit: string }[];
}

function setup(now: Date = SATURDAY, owner = true) {
  let p = 0;
  let d = 0;
  let e = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const dishes = new InMemoryDishStore(() => `d-${++d}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const targets = new InMemoryTargetStore();
  const balance = new InMemoryBalanceStore();
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    dishStore: dishes,
    planStore: plans,
    targetStore: targets,
    balanceStore: balance,
    shoppingPlanStore: shopping,
    isOwner: owner ? () => true : undefined,
    clock: () => now,
    timeZone: ZONE,
  });
  return { app, products, dishes, plans, targets, balance, shopping };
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

const logRow = (ctx: Ctx, day: string, meal: Meal, productId: string, amount: { grams?: number; pieces?: number }) =>
  ctx.plans.mutate(
    day,
    SATURDAY,
    (tx) =>
      tx.add({
        meal,
        product_id: productId,
        dish_id: null,
        grams: amount.grams ?? null,
        pieces: amount.pieces ?? null,
        from_dish_id: null,
      }),
    "log",
  );

async function logDays(ctx: Ctx, days: string[], meal: Meal, productId: string, grams: number): Promise<void> {
  for (const day of days) await logRow(ctx, day, meal, productId, { grams });
}

const setRange = (ctx: Ctx, nutrient: TargetNutrient, minimum: number, maximum: number) =>
  ctx.targets.save({ nutrient, minimum, maximum, effective_from: "2026-01-01" });

const start = (ctx: Ctx) => ctx.app.inject({ method: "POST", url: "/shopping/plan" });
const read = (ctx: Ctx) => ctx.app.inject({ method: "GET", url: "/shopping/plan" });
const plan = (res: { json(): unknown }): PlanBody => res.json() as PlanBody;
const amounts = (body: PlanBody) =>
  body.entries
    .map((entry) => ({ name: entry.product.name, grams: entry.grams, pieces: entry.pieces, weight: entry.weight_grams }))
    .sort((a, b) => a.name.localeCompare(b.name));

describe("startShoppingPlan and getShoppingPlan", () => {
  // cites: IF-001@2.1.0#getShoppingPlan
  it("answers 404 shopping.plan_not_found before any plan is started", async () => {
    const ctx = setup();
    const res = await read(ctx);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("shopping.plan_not_found");
  });

  // cites: IF-001@2.1.0#startShoppingPlan, IF-001@2.1.0#getShoppingPlan
  it("refuses both operations without an Owner session", async () => {
    const ctx = setup(SATURDAY, false);
    expect((await start(ctx)).statusCode).toBe(401);
    expect((await read(ctx)).statusCode).toBe(401);
  });

  // cites: REQ-020/AC-016
  it("covers Saturday 2026-12-12 to Friday 2026-12-18 when started on that Saturday", async () => {
    const ctx = setup();
    const res = await start(ctx);
    expect(res.statusCode).toBe(201);
    const body = plan(res);
    expect(body.starts_on).toBe("2026-12-12");
    expect(body.ends_on).toBe("2026-12-18");
    expect(body.today).toBe("2026-12-12");
    expect(body.ended).toBe(false);
  });

  // cites: A-062, ADR-028/C-002
  it("covers the Saturday-to-Friday week that contains a Wednesday", async () => {
    const ctx = setup(new Date("2026-12-16T11:00:00.000Z"));
    const body = plan(await start(ctx));
    expect(body.starts_on).toBe("2026-12-12");
    expect(body.ends_on).toBe("2026-12-18");
    expect(body.today).toBe("2026-12-16");
  });

  // cites: REQ-018/AC-004
  it("starts an empty plan when the log has no entries", async () => {
    const ctx = setup();
    const res = await start(ctx);
    expect(res.statusCode).toBe(201);
    expect(plan(res).entries).toEqual([]);
    expect(plan(await read(ctx)).entries).toEqual([]);
  });

  // cites: REQ-018/AC-002
  it("suggests products A and B logged in each of the last 4 weeks", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    const b = await ctx.products.add(item("B"));
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 100);
    await logDays(ctx, WEEK_DAYS, "dinner", b.id, 200);
    const body = plan(await start(ctx));
    expect(amounts(body)).toEqual([
      { name: "A", grams: 100, pieces: null, weight: 100 },
      { name: "B", grams: 200, pieces: null, weight: 200 },
    ]);
    expect(body.entries.map((entry) => entry.position)).toEqual([0, 1]);
    expect(body.entries.every((entry) => entry.mark === null && entry.status === "unmarked")).toBe(true);
    expect(body.entries.every((entry) => entry.alternative === null && entry.counts_towards_targets)).toBe(true);
  });

  // cites: REQ-018/AC-003, REQ-018/AC-027
  it("divides by the 2 weeks that have log entries when only the weeks of 11-28 and 12-05 do", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    await logDays(ctx, ["2026-11-30", "2026-12-07"], "dinner", a.id, 400);
    expect(amounts(plan(await start(ctx)))).toEqual([{ name: "A", grams: 400, pieces: null, weight: 400 }]);
  });

  // cites: REQ-018/AC-028
  it("leaves out a row logged on the planning day, which is outside the window", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    await logRow(ctx, "2026-12-12", "breakfast", a.id, { grams: 500 });
    expect(plan(await start(ctx)).entries).toEqual([]);
  });

  // cites: REQ-018/AC-037, R-007
  it("expands a whole-dish log row into the products of its lines and lists no dish", async () => {
    const ctx = setup();
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    const cheese = await ctx.products.add(item("Cheese"));
    const dish = await ctx.dishes.add(
      {
        name: "omelette",
        lines: [
          { product_id: egg.id, grams: null, pieces: 2 },
          { product_id: cheese.id, grams: 50, pieces: null },
        ],
      },
      SATURDAY,
    );
    for (const day of WEEK_DAYS) {
      await ctx.plans.mutate(
        day,
        SATURDAY,
        (tx) => tx.add({ meal: "breakfast", product_id: null, dish_id: dish.dish.id, grams: null, pieces: null, from_dish_id: null }),
        "log",
      );
    }
    expect(amounts(plan(await start(ctx)))).toEqual([
      { name: "Cheese", grams: 50, pieces: null, weight: 50 },
      { name: "Egg", grams: null, pieces: 2, weight: 100 },
    ]);
  });

  // cites: REQ-018/AC-025, R-006, R-022
  it("leaves a soft-deleted product out of the list and of the scaling", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A", { protein: 20 }));
    const p = await ctx.products.add(item("P", { protein: 10 }));
    await setRange(ctx, "protein", 100, 140);
    await ctx.balance.save("protein", DINNER_30);
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 700);
    await logDays(ctx, WEEK_DAYS, "dinner", p.id, 600);
    await ctx.products.softDelete(p.id, SATURDAY);
    expect(amounts(plan(await start(ctx)))).toEqual([{ name: "A", grams: 1260, pieces: null, weight: 1260 }]);
  });

  // cites: REQ-018/AC-026, R-022, A-067
  it("leaves a replaced product and its new version out, and still counts the weeks of its rows", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    const p = await ctx.products.add(item("P"));
    await logDays(ctx, ["2026-11-16", "2026-11-23"], "dinner", p.id, 100);
    await logDays(ctx, ["2026-11-30", "2026-12-07"], "dinner", a.id, 100);
    const edited = await ctx.products.edit(p.id, { protein: 12 });
    expect(edited?.versioned).toBe(true);
    // A: 200 g over the 4 weeks that have rows, 50 g a week.
    expect(amounts(plan(await start(ctx)))).toEqual([{ name: "A", grams: 50, pieces: null, weight: 50 }]);
  });

  // cites: REQ-018/AC-001, REQ-018/AC-015
  it("gives the weekly targets and the per-meal targets in the start and in the read", async () => {
    const ctx = setup();
    await setRange(ctx, "calories", 2000, 2400);
    await setRange(ctx, "protein", 100, 140);
    await ctx.balance.save("protein", DINNER_30);
    const started = plan(await start(ctx));
    expect(plan(await read(ctx))).toEqual(started);
    expect(started.totals.find((t) => t.nutrient === "calories")).toMatchObject({ minimum: 14000, maximum: 16800 });
    expect(started.totals.find((t) => t.nutrient === "protein")).toMatchObject({ minimum: 700, maximum: 980 });
    expect(started.meal_targets).toHaveLength(5);
    expect(started.meal_targets.every((t) => t.nutrient === "protein")).toBe(true);
    expect(started.meal_targets.find((t) => t.meal === "dinner")).toEqual({
      meal: "dinner",
      nutrient: "protein",
      share: 30,
      minimum: 210,
      maximum: 294,
      unit: "g",
    });
  });

  // cites: REQ-018/AC-017
  it("does not read day plans, whatever they hold", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    await setRange(ctx, "calories", 2000, 2400);
    for (const day of ["2026-12-13", "2026-12-01"]) {
      await ctx.plans.mutate(day, SATURDAY, (tx) =>
        tx.add({ meal: "breakfast", product_id: a.id, dish_id: null, grams: 5000, pieces: null, from_dish_id: null }),
      );
    }
    const body = plan(await start(ctx));
    expect(body.entries).toEqual([]);
    expect(body.totals.find((t) => t.nutrient === "calories")).toMatchObject({ total: 0, minimum: 14000, maximum: 16800 });
  });

  // cites: REQ-018/AC-005
  it("gives weight_grams for an amount in grams and for an amount in pieces", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 300);
    for (const day of WEEK_DAYS) await logRow(ctx, day, "dinner", egg.id, { pieces: 2 });
    expect(amounts(plan(await start(ctx)))).toEqual([
      { name: "A", grams: 300, pieces: null, weight: 300 },
      { name: "Egg", grams: null, pieces: 2, weight: 100 },
    ]);
  });

  // cites: REQ-018/AC-009, R-012, ADR-021/C-001
  it("shows the difference between the weekly protein target and a plan total of 600 g", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A", { protein: 20 }));
    await setRange(ctx, "protein", 100, 140);
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 3000);
    const body = plan(await start(ctx));
    expect(body.totals.find((t) => t.nutrient === "protein")).toMatchObject({
      total: 600,
      minimum: 700,
      maximum: 980,
      status: "yellow",
      signed_number: "-100",
    });
  });

  // cites: REQ-020/AC-002
  it("replaces the first plan at a second start, so exactly one plan exists", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 100);
    const first = plan(await start(ctx));
    const b = await ctx.products.add(item("B"));
    await logDays(ctx, WEEK_DAYS, "dinner", b.id, 100);
    const second = plan(await start(ctx));
    expect(first.entries).toHaveLength(1);
    expect(second.id).not.toBe(first.id);
    expect(amounts(second).map((entry) => entry.name)).toEqual(["A", "B"]);
    expect(plan(await read(ctx)).id).toBe(second.id);
    expect((await ctx.shopping.read())?.id).toBe(second.id);
  });

  // cites: REQ-018/AC-033
  it("leaves the saved daily balance as it was", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("A"));
    await setRange(ctx, "protein", 100, 140);
    await ctx.balance.save("protein", DINNER_30);
    await logDays(ctx, WEEK_DAYS, "dinner", a.id, 400);
    const before = await ctx.balance.read();
    expect((await start(ctx)).statusCode).toBe(201);
    expect(await ctx.balance.read()).toEqual(before);
    expect(before.protein?.dinner).toBe(30);
  });
});
