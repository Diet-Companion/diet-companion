import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ZONE = "Europe/Rome";

interface EntryBody {
  product: { name: string };
  mark: string | null;
  status: string;
}

interface PlanBody {
  ended: boolean;
  entries: EntryBody[];
}

const item = (name: string): NewProduct => ({
  name,
  shop: "Shop A",
  calories: 100,
  protein: 10,
  fat: 5,
  source: "manual",
});

/** Starts a plan at `startAt` with one unmarked, one bought and one cancelled entry; the clock is then moved by the test. */
async function setup(startAt: string) {
  const state = { now: new Date(startAt) };
  let p = 0;
  let s = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const shopping = new InMemoryShoppingPlanStore(() => `s-${++s}`);
  const app = buildApp({
    store: products,
    shoppingPlanStore: shopping,
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
  });
  expect((await app.inject({ method: "POST", url: "/shopping/plan" })).statusCode).toBe(201);
  for (const name of ["Unmarked", "Bought", "Cancelled"]) {
    const saved = await products.add(item(name));
    const res = await app.inject({
      method: "POST",
      url: "/shopping/plan/entries",
      payload: { product_id: saved.id, grams: 100 },
    });
    expect(res.statusCode).toBe(201);
  }
  const first = (await app.inject({ method: "GET", url: "/shopping/plan" })).json() as {
    entries: { id: string; product: { name: string } }[];
  };
  const ids: Record<string, string> = {};
  for (const entry of first.entries) ids[entry.product.name] = entry.id;
  for (const [name, status] of [
    ["Bought", "bought"],
    ["Cancelled", "cancelled"],
  ] as const) {
    const res = await app.inject({
      method: "PUT",
      url: `/shopping/plan/entries/${ids[name]}/mark`,
      payload: { status },
    });
    expect(res.statusCode).toBe(200);
  }
  return { app, shopping, state };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function readAt(ctx: Ctx, at: string): Promise<{ plan: PlanBody; by: (name: string) => EntryBody }> {
  ctx.state.now = new Date(at);
  const plan = (await ctx.app.inject({ method: "GET", url: "/shopping/plan" })).json() as PlanBody;
  const by = (name: string): EntryBody => {
    const found = plan.entries.find((entry) => entry.product.name === name);
    if (!found) throw new Error(`no entry for ${name}`);
    return found;
  };
  return { plan, by };
}

const storedMarks = async (ctx: Ctx): Promise<(string | null)[]> =>
  ((await ctx.shopping.read())?.entries ?? []).map((entry) => entry.mark);

describe("the status at the end of the week across the spring clock change", () => {
  // Saturday 2027-03-27 noon in Rome (UTC+1). Clocks go forward on Sunday 2027-03-28. The week ends Friday 2027-04-02 (UTC+2).
  const START = "2027-03-27T11:00:00.000Z";

  // cites: REQ-020/AC-017, ADR-029/C-003
  it("spring: on Friday 23:30 CEST the unmarked entry is unmarked and the others keep their marks", async () => {
    const ctx = await setup(START);
    expect((await ctx.shopping.read())?.ends_on).toBe("2027-04-02");
    const { plan, by } = await readAt(ctx, "2027-04-02T21:30:00.000Z");
    expect(plan.ended).toBe(false);
    expect(by("Unmarked")).toMatchObject({ mark: null, status: "unmarked" });
    expect(by("Bought")).toMatchObject({ mark: "bought", status: "bought" });
    expect(by("Cancelled")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });

  // cites: REQ-020/AC-017, ADR-029/C-003
  it("spring: on Saturday at 00:00 and 00:30 CEST the unmarked entry reads as cancelled and its stored mark stays null", async () => {
    const ctx = await setup(START);
    for (const at of ["2027-04-02T22:00:00.000Z", "2027-04-02T22:30:00.000Z"]) {
      const { plan, by } = await readAt(ctx, at);
      expect(plan.ended).toBe(true);
      expect(by("Unmarked")).toMatchObject({ mark: null, status: "cancelled" });
      expect(by("Bought")).toMatchObject({ mark: "bought", status: "bought" });
      expect(by("Cancelled")).toMatchObject({ mark: "cancelled", status: "cancelled" });
    }
    expect(await storedMarks(ctx)).toEqual([null, "bought", "cancelled"]);
  });
});

describe("the status at the end of the week across the autumn clock change", () => {
  // Saturday 2026-10-24 noon in Rome (UTC+2). Clocks go back on Sunday 2026-10-25. The week ends Friday 2026-10-30 (UTC+1).
  const START = "2026-10-24T10:00:00.000Z";

  // cites: REQ-020/AC-017, ADR-029/C-003
  it("autumn: on Friday 23:30 CET the unmarked entry is unmarked and the others keep their marks", async () => {
    const ctx = await setup(START);
    expect((await ctx.shopping.read())?.ends_on).toBe("2026-10-30");
    const { plan, by } = await readAt(ctx, "2026-10-30T22:30:00.000Z");
    expect(plan.ended).toBe(false);
    expect(by("Unmarked")).toMatchObject({ mark: null, status: "unmarked" });
    expect(by("Bought")).toMatchObject({ mark: "bought", status: "bought" });
    expect(by("Cancelled")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });

  // cites: REQ-020/AC-017, ADR-029/C-003
  it("autumn: on Saturday at 00:00 CET the unmarked entry reads as cancelled and its stored mark stays null", async () => {
    const ctx = await setup(START);
    const { plan, by } = await readAt(ctx, "2026-10-30T23:00:00.000Z");
    expect(plan.ended).toBe(true);
    expect(by("Unmarked")).toMatchObject({ mark: null, status: "cancelled" });
    expect(by("Bought")).toMatchObject({ mark: "bought", status: "bought" });
    expect(by("Cancelled")).toMatchObject({ mark: "cancelled", status: "cancelled" });
    expect(await storedMarks(ctx)).toEqual([null, "bought", "cancelled"]);
  });
});
