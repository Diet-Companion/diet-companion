import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";

const ZONE = "Europe/Rome";
// Noon in Rome on 2026-01-15 (winter, UTC+1): today is 2026-01-15.
const NOON = new Date("2026-01-15T11:00:00.000Z");
const TODAY = "2026-01-15";

type Kind = "plan" | "log";

function setup(owner = true) {
  let p = 0;
  let d = 0;
  let e = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const dishes = new InMemoryDishStore(() => `d-${++d}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const app = buildApp({
    store: products,
    dishStore: dishes,
    planStore: plans,
    isOwner: owner ? () => true : undefined,
    clock: () => NOON,
    timeZone: ZONE,
  });
  return { app, products, dishes, plans };
}

type Ctx = ReturnType<typeof setup>;
const item = (name: string, extra: Partial<NewProduct> = {}): NewProduct => ({
  name,
  shop: "Shop A",
  calories: 100,
  protein: 1,
  fat: 1,
  source: "manual",
  ...extra,
});
const pick = (ctx: Ctx, kind: Kind, date: string, payload: unknown) =>
  ctx.app.inject({ method: "POST", url: `/days/${date}/${kind}/dish-products`, payload: payload as Record<string, unknown> });
const addEntry = (ctx: Ctx, kind: Kind, date: string, payload: Record<string, unknown>) =>
  ctx.app.inject({ method: "POST", url: `/days/${date}/${kind}/entries`, payload });
const rows = async (ctx: Ctx, kind: Kind, date: string) => (await ctx.plans.read(date, kind)).entries;

/** The omelette of REQ-006/AC-019: 100 g egg white and 2 eggs of 50 g. */
async function omelette(ctx: Ctx) {
  const white = await ctx.products.add(item("Egg white"));
  const egg = await ctx.products.add(item("Egg", { piece_weight: 50 }));
  const dish = await ctx.dishes.add(
    {
      name: "omelette",
      lines: [
        { product_id: white.id, grams: 100, pieces: null },
        { product_id: egg.id, grams: null, pieces: 2 },
      ],
    },
    NOON,
  );
  return { white, egg, dish };
}

/** Where each operation ends its window: the first refused day and the error code (IF-001@2.0.0). */
const OUT_OF_RANGE: Record<Kind, [string, string]> = {
  plan: ["2026-01-17", "plan.day_out_of_range"],
  log: ["2026-01-16", "log.day_out_of_range"],
};

describe.each(["plan", "log"] as const)("dish pick into the %s", (kind) => {
  // cites: REQ-006/AC-019, REQ-006/AC-020, REQ-013/AC-009, REQ-013/AC-016, REQ-014/AC-014, REQ-014/AC-021, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts
  it("adds the omelette to an empty meal as 100 g egg white and 2 eggs, with no dish origin", async () => {
    const ctx = setup();
    const { white, egg, dish } = await omelette(ctx);
    const res = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    expect(res.statusCode).toBe(201);
    const entries = res.json().entries as { product: { id: string }; dish: unknown; grams: number | null; pieces: number | null }[];
    expect(entries.map((x) => [x.product.id, x.grams, x.pieces])).toEqual([
      [white.id, 100, null],
      [egg.id, null, 2],
    ]);
    expect(entries.every((x) => x.dish === null && !("from_dish_id" in x))).toBe(true);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.meal, x.position, x.product_id, x.dish_id, x.grams, x.pieces])).toEqual([
      ["dinner", 0, white.id, null, 100, null],
      ["dinner", 1, egg.id, null, null, 2],
    ]);
  });

  // cites: REQ-006/AC-019, REQ-006/AC-020, REQ-013/AC-015, REQ-014/AC-020
  it("adds the lines after the entries the meal already has and leaves them as they are", async () => {
    const ctx = setup();
    const { white, egg, dish } = await omelette(ctx);
    const toast = await ctx.products.add(item("Toast"));
    expect((await addEntry(ctx, kind, TODAY, { meal: "dinner", product_id: toast.id, grams: 40 })).statusCode).toBe(201);
    expect((await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id })).statusCode).toBe(201);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.position, x.product_id, x.grams, x.pieces])).toEqual([
      [0, toast.id, 40, null],
      [1, white.id, 100, null],
      [2, egg.id, null, 2],
    ]);
  });

  // cites: REQ-013/AC-016, REQ-014/AC-021, REQ-006/AC-019, A-057
  it("keeps the unit of each line: grams stay grams and pieces stay pieces", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    await pick(ctx, kind, TODAY, { meal: "breakfast", dish_id: dish.dish.id });
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.grams === null, x.pieces === null])).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  // cites: REQ-013/AC-013, REQ-014/AC-018, R-009, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts
  it("carries a line on a replaced product and one on a soft-deleted product with their exact ids", async () => {
    const ctx = setup();
    const { white, egg, dish } = await omelette(ctx);
    const newer = await ctx.products.add(item("Egg v2", { piece_weight: 50 }));
    ctx.products.seedState(egg.id, { replaced_by: newer.id, deleted_at: null });
    ctx.products.seedState(white.id, { replaced_by: null, deleted_at: NOON });
    const res = await pick(ctx, kind, TODAY, { meal: "lunch", dish_id: dish.dish.id });
    expect(res.statusCode).toBe(201);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.product_id, x.grams, x.pieces])).toEqual([
      [white.id, 100, null],
      [egg.id, null, 2],
    ]);
  });

  // cites: REQ-013/AC-016, REQ-014/AC-021, A-061, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts
  it("rounds fractional lines halves up and saves anything below 1 as 1", async () => {
    const ctx = setup();
    const a = await ctx.products.add(item("Rice"));
    const b = await ctx.products.add(item("Egg", { piece_weight: 50 }));
    const c = await ctx.products.add(item("Salt"));
    const dish = await ctx.dishes.add(
      {
        name: "bowl",
        lines: [
          { product_id: a.id, grams: 72.5, pieces: null },
          { product_id: b.id, grams: null, pieces: 1.5 },
          { product_id: c.id, grams: 0.3, pieces: null },
        ],
      },
      NOON,
    );
    const res = await pick(ctx, kind, TODAY, { meal: "lunch", dish_id: dish.dish.id });
    expect(res.statusCode).toBe(201);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.product_id, x.grams, x.pieces])).toEqual([
      [a.id, 73, null],
      [b.id, null, 2],
      [c.id, 1, null],
    ]);
  });

  // cites: REQ-006/AC-022, REQ-006/AC-023, REQ-006/AC-024, REQ-006/AC-025, R-008, ADR-025/C-003
  it("never changes the dish and creates no dish, and a later pick of the edited dish uses its new lines", async () => {
    const ctx = setup();
    const { white, dish } = await omelette(ctx);
    await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    const edited = await ctx.dishes.edit(dish.dish.id, { lines: [{ product_id: white.id, grams: 80, pieces: null }] }, NOON);
    expect(edited?.record.dish.id).toBeDefined();
    const old = await ctx.dishes.get(dish.dish.id);
    expect(old?.dish.lines.map((l) => [l.product_id, l.grams, l.pieces])).toEqual([
      [white.id, 100, null],
      [expect.any(String), null, 2],
    ]);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.product_id, x.grams])).toEqual([
      [white.id, 100],
      [expect.any(String), null],
    ]);
    const refused = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    expect(refused.json()).toMatchObject({ code: "entry.invalid", reasons: ["dish_not_selectable"] });
    const fresh = await pick(ctx, kind, TODAY, { meal: "lunch", dish_id: edited?.record.dish.id });
    expect(fresh.statusCode).toBe(201);
    expect((await ctx.dishes.listByState("selectable")).length).toBe(1);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts, ADR-025
  it("refuses an unknown or a soft-deleted dish with entry.invalid and saves nothing", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    const unknown = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: "d-99" });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ code: "entry.invalid", reasons: ["dish_not_found"] });
    await ctx.dishes.softDelete(dish.dish.id, NOON);
    const deleted = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    expect(deleted.statusCode).toBe(400);
    expect(deleted.json()).toMatchObject({ code: "entry.invalid", reasons: ["dish_not_selectable"] });
    expect(await rows(ctx, kind, TODAY)).toHaveLength(0);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts, R-007
  it("refuses pieces without a piece weight by dish line position and saves no line at all", async () => {
    const ctx = setup();
    const rice = await ctx.products.add(item("Rice"));
    const plain = await ctx.products.add(item("Plain"));
    const dish = await ctx.dishes.add(
      {
        name: "odd",
        lines: [
          { product_id: rice.id, grams: 100, pieces: null },
          { product_id: plain.id, grams: null, pieces: 2 },
        ],
      },
      NOON,
    );
    const res = await pick(ctx, kind, TODAY, { meal: "lunch", dish_id: dish.dish.id });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "entry.invalid", lines: [{ index: 1, reason: "piece_without_weight" }] });
    expect(await rows(ctx, kind, TODAY)).toHaveLength(0);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts, ADR-025
  it("refuses a malformed body, amount overrides and a line list with request.invalid", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    const bodies = [
      { dish_id: dish.dish.id },
      { meal: "dinner" },
      { meal: "snack", dish_id: dish.dish.id },
      { meal: "dinner", dish_id: 5 },
      { meal: "dinner", dish_id: dish.dish.id, extra: 1 },
      { meal: "dinner", dish_id: dish.dish.id, lines: [{ position: 0, grams: 150 }] },
    ];
    for (const payload of bodies) {
      const res = await pick(ctx, kind, TODAY, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect(await rows(ctx, kind, TODAY)).toHaveLength(0);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts, R-013
  it("refuses a day out of the window before it looks at the dish", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    const [date, code] = OUT_OF_RANGE[kind];
    const late = await pick(ctx, kind, date, { meal: "dinner", dish_id: dish.dish.id });
    expect(late.statusCode).toBe(422);
    expect(late.json().code).toBe(code);
    expect(await rows(ctx, kind, date)).toHaveLength(0);
  });

  // cites: REQ-013/AC-014, REQ-014/AC-019, R-013, IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts
  it("refuses a closed day with day.closed and saves nothing, even for an unknown dish", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    ctx.plans.seedClosed(TODAY);
    const res = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("day.closed");
    expect((await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: "d-99" })).statusCode).toBe(409);
    expect(await rows(ctx, kind, TODAY)).toHaveLength(0);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, IF-001@2.0.0#addLogDishProducts
  it("requires the Owner session", async () => {
    const ctx = setup(false);
    const res = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: "d-1" });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("auth.required");
  });
});

describe.each(["plan", "log"] as const)("a portion change after a pick into the %s", (kind) => {
  // cites: REQ-006/AC-021, IF-001@2.0.0#changePlanEntry, IF-001@2.0.0#changeLogEntry
  it("changes only the egg white entry to 150 g, keeps the 2 eggs and leaves the catalog dish as it is", async () => {
    const ctx = setup();
    const { white, egg, dish } = await omelette(ctx);
    const picked = await pick(ctx, kind, TODAY, { meal: "dinner", dish_id: dish.dish.id });
    expect(picked.statusCode).toBe(201);
    const first = (picked.json().entries as { id: string }[])[0];
    const res = await ctx.app.inject({
      method: "PATCH",
      url: `/days/${TODAY}/${kind}/entries/${first?.id}`,
      payload: { grams: 150 },
    });
    expect(res.statusCode).toBe(200);
    expect((await rows(ctx, kind, TODAY)).map((x) => [x.product_id, x.grams, x.pieces])).toEqual([
      [white.id, 150, null],
      [egg.id, null, 2],
    ]);
    const kept = await ctx.dishes.get(dish.dish.id);
    expect(kept?.dish.name).toBe("omelette");
    expect(kept?.dish.lines.map((l) => [l.product_id, l.grams, l.pieces])).toEqual([
      [white.id, 100, null],
      [egg.id, null, 2],
    ]);
    expect((await ctx.dishes.listByState("selectable")).length).toBe(1);
  });
});

describe("the day window of the pick operations", () => {
  // cites: IF-001@2.0.0#addLogDishProducts, ADR-017/C-004, A-035
  it("addLogDishProducts takes an earlier day and today, and refuses a day after today with log.day_out_of_range", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    const body = { meal: "lunch", dish_id: dish.dish.id };
    for (const date of ["2026-01-10", TODAY]) {
      expect((await pick(ctx, "log", date, body)).statusCode).toBe(201);
      expect(await rows(ctx, "log", date)).toHaveLength(2);
    }
    const late = await pick(ctx, "log", "2026-01-16", body);
    expect(late.statusCode).toBe(422);
    expect(late.json().code).toBe("log.day_out_of_range");
    expect(await rows(ctx, "log", "2026-01-16")).toHaveLength(0);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts, ADR-017/C-004, R-013
  it("addPlanDishProducts refuses D+2 and earlier days with plan.day_out_of_range and saves nothing", async () => {
    const ctx = setup();
    const { dish } = await omelette(ctx);
    const body = { meal: "lunch", dish_id: dish.dish.id };
    for (const date of ["2026-01-17", "2026-01-14", "2026-01-10"]) {
      const res = await pick(ctx, "plan", date, body);
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("plan.day_out_of_range");
      expect(await rows(ctx, "plan", date)).toHaveLength(0);
    }
  });
});
