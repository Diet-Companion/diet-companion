import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";

const ZONE = "Europe/Rome";
// Saturday 2026-12-12 at noon in Rome: the week is 12-12 to 12-18.
const SATURDAY = new Date("2026-12-12T11:00:00.000Z");
// Friday 2026-12-18 23:59 in Rome (UTC+1), and one minute later: Saturday 2026-12-19 00:00.
const FRIDAY_2359 = new Date("2026-12-18T22:59:00.000Z");
const SATURDAY_0000 = new Date("2026-12-18T23:00:00.000Z");
const SUNDAY = new Date("2026-12-20T11:00:00.000Z");

interface EntryBody {
  id: string;
  product: { name: string };
  mark: string | null;
  status: string;
  alternative: { entry_id: string } | null;
}

interface PlanBody {
  id: string;
  ended: boolean;
  entries: EntryBody[];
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

const item = (name: string): NewProduct => ({
  name,
  shop: "Shop A",
  calories: 100,
  protein: 10,
  fat: 5,
  source: "manual",
});

const start = (ctx: Ctx) => ctx.app.inject({ method: "POST", url: "/shopping/plan" });
const read = (ctx: Ctx) => ctx.app.inject({ method: "GET", url: "/shopping/plan" });
const add = (ctx: Ctx, payload: object) => ctx.app.inject({ method: "POST", url: "/shopping/plan/entries", payload });
const mark = (ctx: Ctx, id: string, payload: object) =>
  ctx.app.inject({ method: "PUT", url: `/shopping/plan/entries/${id}/mark`, payload });
const unmark = (ctx: Ctx, id: string) => ctx.app.inject({ method: "DELETE", url: `/shopping/plan/entries/${id}/mark` });
const pair = (ctx: Ctx, id: string, partner: string) =>
  ctx.app.inject({ method: "PUT", url: `/shopping/plan/entries/${id}/alternative`, payload: { alternative_entry_id: partner } });
const plan = (res: { json(): unknown }): PlanBody => res.json() as PlanBody;

function entryOf(body: PlanBody, name: string): EntryBody {
  const found = body.entries.find((entry) => entry.product.name === name);
  if (!found) throw new Error(`no entry for ${name}`);
  return found;
}

/** Starts a plan, adds one product per name and returns the entry id of a name. */
async function started(ctx: Ctx, ...names: string[]): Promise<(name: string) => string> {
  await start(ctx);
  for (const name of names) {
    const saved = await ctx.products.add(item(name));
    expect((await add(ctx, { product_id: saved.id, grams: 100 })).statusCode).toBe(201);
  }
  const body = plan(await read(ctx));
  return (name) => entryOf(body, name).id;
}

const storedMarks = async (ctx: Ctx): Promise<(string | null)[]> =>
  ((await ctx.shopping.read())?.entries ?? []).map((entry) => entry.mark);

describe("markShoppingEntry", () => {
  // cites: REQ-020/AC-003
  it("marks an unmarked entry bought and answers 200 with the plan", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    const res = await mark(ctx, id("A"), { status: "bought" });
    expect(res.statusCode).toBe(200);
    expect(entryOf(plan(res), "A")).toMatchObject({ mark: "bought", status: "bought" });
    expect(entryOf(plan(await read(ctx)), "A")).toMatchObject({ mark: "bought", status: "bought" });
  });

  // cites: REQ-020/AC-004
  it("marks an unmarked entry cancelled", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    const res = await mark(ctx, id("A"), { status: "cancelled" });
    expect(res.statusCode).toBe(200);
    expect(entryOf(plan(res), "A")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });

  // cites: REQ-020/AC-003, REQ-020/AC-004
  it("replaces an earlier mark when the entry is marked again", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    await mark(ctx, id("A"), { status: "bought" });
    const res = await mark(ctx, id("A"), { status: "cancelled" });
    expect(entryOf(plan(res), "A")).toMatchObject({ mark: "cancelled", status: "cancelled" });
    expect(await storedMarks(ctx)).toEqual(["cancelled"]);
  });

  // cites: REQ-020/AC-005
  it("marks one of two alternatives and leaves the other unmarked", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B");
    expect((await pair(ctx, id("A"), id("B"))).statusCode).toBe(200);
    const res = await mark(ctx, id("A"), { status: "bought" });
    const body = plan(res);
    expect(entryOf(body, "A")).toMatchObject({ mark: "bought", status: "bought" });
    expect(entryOf(body, "A").alternative?.entry_id).toBe(id("B"));
    expect(entryOf(body, "B")).toMatchObject({ mark: null, status: "unmarked" });
  });

  // cites: REQ-020/AC-005
  it("lets the partner be marked on its own afterwards", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B");
    await pair(ctx, id("A"), id("B"));
    await mark(ctx, id("A"), { status: "bought" });
    const body = plan(await mark(ctx, id("B"), { status: "cancelled" }));
    expect(entryOf(body, "A")).toMatchObject({ mark: "bought", status: "bought" });
    expect(entryOf(body, "B")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });

  // cites: REQ-020/AC-003
  it("refuses a status other than bought or cancelled with request.invalid and changes nothing", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    const before = plan(await read(ctx));
    for (const payload of [{ status: "unmarked" }, { status: "done" }, { status: 1 }, {}, { status: "bought", extra: 1 }]) {
      const res = await mark(ctx, id("A"), payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect(plan(await read(ctx))).toEqual(before);
    expect(await storedMarks(ctx)).toEqual([null]);
  });

  // cites: REQ-020/AC-003
  it("answers 404 shopping.entry_not_found for an unknown entry, marking or unmarking", async () => {
    const ctx = setup();
    await started(ctx, "A");
    const marked = await mark(ctx, "missing", { status: "bought" });
    expect(marked.statusCode).toBe(404);
    expect(marked.json().code).toBe("shopping.entry_not_found");
    const unmarked = await unmark(ctx, "missing");
    expect(unmarked.statusCode).toBe(404);
    expect(unmarked.json().code).toBe("shopping.entry_not_found");
  });

  // cites: REQ-020/AC-003
  it("refuses a request without an Owner session", async () => {
    const ctx = setup(false);
    const res = await mark(ctx, "any", { status: "bought" });
    expect(res.statusCode).toBe(401);
    expect((await unmark(ctx, "any")).statusCode).toBe(401);
  });
});

describe("unmarkShoppingEntry", () => {
  // cites: REQ-020/AC-006
  it("undoes a mark: the entry is unmarked again and the stored mark is null", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    await mark(ctx, id("A"), { status: "bought" });
    const res = await unmark(ctx, id("A"));
    expect(res.statusCode).toBe(200);
    expect(entryOf(plan(res), "A")).toMatchObject({ mark: null, status: "unmarked" });
    expect(await storedMarks(ctx)).toEqual([null]);
  });

  // cites: REQ-020/AC-006
  it("changes nothing for an entry that has no mark", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    const before = plan(await read(ctx));
    const res = await unmark(ctx, id("A"));
    expect(res.statusCode).toBe(200);
    expect(plan(res)).toEqual(before);
  });

  // cites: REQ-020/AC-005, REQ-020/AC-006
  it("undoes the mark of one alternative and keeps the mark of the other", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B");
    await pair(ctx, id("A"), id("B"));
    await mark(ctx, id("A"), { status: "bought" });
    await mark(ctx, id("B"), { status: "cancelled" });
    const body = plan(await unmark(ctx, id("A")));
    expect(entryOf(body, "A")).toMatchObject({ mark: null, status: "unmarked" });
    expect(entryOf(body, "B")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });
});

describe("the status at the end of the week", () => {
  // cites: REQ-020/AC-017
  it("reads an unmarked entry as unmarked on Friday 23:59 and as cancelled on Saturday 00:00, the stored mark staying null", async () => {
    const ctx = setup();
    await started(ctx, "A");
    ctx.state.now = FRIDAY_2359;
    const friday = plan(await read(ctx));
    expect(friday.ended).toBe(false);
    expect(entryOf(friday, "A")).toMatchObject({ mark: null, status: "unmarked" });
    ctx.state.now = SATURDAY_0000;
    const saturday = plan(await read(ctx));
    expect(saturday.ended).toBe(true);
    expect(entryOf(saturday, "A")).toMatchObject({ mark: null, status: "cancelled" });
    expect(await storedMarks(ctx)).toEqual([null]);
  });

  // cites: REQ-020/AC-017
  it("keeps bought and cancelled as they are on Friday 23:59 and on Saturday 00:00", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B", "C");
    await mark(ctx, id("A"), { status: "bought" });
    await mark(ctx, id("B"), { status: "cancelled" });
    for (const now of [FRIDAY_2359, SATURDAY_0000]) {
      ctx.state.now = now;
      const body = plan(await read(ctx));
      expect(entryOf(body, "A")).toMatchObject({ mark: "bought", status: "bought" });
      expect(entryOf(body, "B")).toMatchObject({ mark: "cancelled", status: "cancelled" });
    }
    expect(entryOf(plan(await read(ctx)), "C")).toMatchObject({ mark: null, status: "cancelled" });
  });

  // cites: REQ-020/AC-018
  it("keeps an ended plan with its marks when it is read on Sunday", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B");
    await mark(ctx, id("A"), { status: "bought" });
    await mark(ctx, id("B"), { status: "cancelled" });
    ctx.state.now = SUNDAY;
    const res = await read(ctx);
    expect(res.statusCode).toBe(200);
    const body = plan(res);
    expect(body.ended).toBe(true);
    expect(entryOf(body, "A")).toMatchObject({ mark: "bought", status: "bought" });
    expect(entryOf(body, "B")).toMatchObject({ mark: "cancelled", status: "cancelled" });
  });

  // cites: REQ-020/AC-006, REQ-020/AC-017
  it("marks and unmarks after the plan's last day; an unmarked entry then reads as cancelled", async () => {
    const ctx = setup();
    const id = await started(ctx, "A", "B");
    ctx.state.now = SUNDAY;
    const bought = plan(await mark(ctx, id("A"), { status: "bought" }));
    expect(entryOf(bought, "A")).toMatchObject({ mark: "bought", status: "bought" });
    await mark(ctx, id("B"), { status: "bought" });
    const undone = plan(await unmark(ctx, id("B")));
    expect(entryOf(undone, "B")).toMatchObject({ mark: null, status: "cancelled" });
    expect(await storedMarks(ctx)).toEqual(["bought", null]);
  });
});

describe("starting a plan again", () => {
  // cites: REQ-020/AC-019
  it("removes the earlier plan with its marks when another plan is started the same Saturday", async () => {
    const ctx = setup();
    const id = await started(ctx, "A");
    await mark(ctx, id("A"), { status: "bought" });
    const first = plan(await read(ctx));
    const res = await start(ctx);
    expect(res.statusCode).toBe(201);
    const second = plan(res);
    expect(second.id).not.toBe(first.id);
    expect(second.entries).toEqual([]);
    expect(plan(await read(ctx)).id).toBe(second.id);
    expect((await ctx.shopping.read())?.entries).toEqual([]);
  });
});
