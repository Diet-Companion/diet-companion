import { describe, expect, it } from "vitest";
import type { FetchLike, ListResult } from "./api";
import type { DishListResult } from "./dishApi";
import {
  MEALS,
  createPlanApi,
  type AmountInput,
  type DaySheet,
  type DishPickInput,
  type LineRefusal,
  type Meal,
  type PlanApi,
  type PlanDishApi,
  type PlanEntry,
  type PlanError,
  type PlanSubject,
} from "./planApi";
import {
  changeAmount,
  openPlan,
  pickDish,
  removeEntry,
  setDishPick,
  type Next,
  type PlanDeps,
  type PlanState,
} from "./planScreenLogic";
import type { RangesResult } from "./targetsApi";

const DAY = "2026-03-10";
const KEY = (meal: Meal) => `${DAY}|${meal}`;
const mark = (id: string, name: string): PlanSubject => ({ id, name, deleted: false, replaced: false });
const WHITE = mark("p-white", "egg white");
const EGG = mark("p-egg", "egg");
const OAT = mark("p-oat", "oatmeal");
const OMELETTE = mark("d-omelette", "omelette");

function product(id: string, meal: Meal, p: PlanSubject, grams: number | null, pieces: number | null = null): PlanEntry {
  return { id, meal, product: p, dish: null, grams, pieces };
}

function oldDish(id: string, meal: Meal): PlanEntry {
  return { id, meal, product: null, dish: OMELETTE, grams: null, pieces: null };
}

function fake(seed: PlanEntry[] = []) {
  let entries = [...seed];
  let n = 0;
  const server = { refuse: null as PlanError | null, lines: [] as LineRefusal[] };
  const calls = {
    pick: [] as { date: string; input: DishPickInput }[],
    change: [] as { id: string; amount: AmountInput }[],
    remove: [] as string[],
  };
  const sheet = (date: string): DaySheet => ({
    date,
    today: DAY,
    closed: false,
    editable: true,
    meals: MEALS.map((meal) => ({ meal, entries: date === DAY ? entries.filter((e) => e.meal === meal) : [] })),
  });
  const plan: PlanApi & PlanDishApi = {
    async getDayPlan(date) {
      return { kind: "ok", sheet: sheet(date) };
    },
    async addPlanEntry() {
      return { kind: "failed", message: null };
    },
    async changePlanEntry(_date, id, amount) {
      calls.change.push({ id, amount });
      if (server.refuse) return { kind: "refused", error: server.refuse };
      const found = entries.find((e) => e.id === id);
      if (!found) return { kind: "failed", message: null };
      found.grams = amount.grams ?? found.grams;
      return { kind: "ok", entry: found };
    },
    async removePlanEntry(_date, id) {
      calls.remove.push(id);
      entries = entries.filter((e) => e.id !== id);
      return { kind: "ok" };
    },
    async addPlanDishProducts(date, input) {
      calls.pick.push({ date, input });
      if (server.refuse) return { kind: "refused", error: server.refuse, lines: server.lines };
      n += 1;
      const added = [product(`n${n}a`, input.meal, WHITE, 100), product(`n${n}b`, input.meal, EGG, null, 2)];
      entries = [...entries, ...added];
      return { kind: "ok", entries: added };
    },
  };
  const deps: PlanDeps = {
    plan,
    targets: {
      getTargetRanges: async (): Promise<RangesResult> => ({
        kind: "ok",
        ranges: { as_of: DAY, setup_complete: true, calories: null, protein: null, fat: null },
      }),
    },
    products: { listProducts: async (): Promise<ListResult> => ({ kind: "ok", products: [] }) },
    dishes: {
      listDishes: async (): Promise<DishListResult> => ({
        kind: "ok",
        dishes: [
          {
            id: OMELETTE.id,
            name: OMELETTE.name,
            lines: [],
            total_weight_grams: 0,
            replaced_by: null,
            deleted: false,
            selectable: true,
            has_unselectable_product: false,
          },
        ],
      }),
    },
  };
  return { server, calls, deps };
}

async function opened(deps: PlanDeps): Promise<PlanState> {
  const o = await openPlan(deps);
  if (o.kind !== "ok") throw new Error("plan did not open");
  return o.state;
}

function stateOf(next: Next): PlanState {
  if (next.kind !== "state") throw new Error("expected a state");
  return next.state;
}

function entriesOf(state: PlanState, meal: Meal): PlanEntry[] {
  return state.days.find((d) => d.date === DAY)?.meals.find((m) => m.meal === meal)?.entries ?? [];
}

function shape(list: PlanEntry[]): (string | number | null | undefined)[][] {
  return list.map((e) => [e.product?.name, e.grams, e.pieces]);
}

async function pick(deps: PlanDeps, state: PlanState, meal: Meal): Promise<PlanState> {
  return stateOf(await pickDish(deps, setDishPick(state, DAY, meal, OMELETTE.id), DAY, meal));
}

describe("plan dish pick", () => {
  // cites: REQ-013/AC-009
  it("picks a dish into an empty meal with one call and shows two ordinary product entries", async () => {
    const { deps, calls } = fake();
    const next = await pick(deps, await opened(deps), "breakfast");
    expect(calls.pick).toEqual([{ date: DAY, input: { meal: "breakfast", dish_id: "d-omelette" } }]);
    expect(shape(entriesOf(next, "breakfast"))).toEqual([
      ["egg white", 100, null],
      ["egg", null, 2],
    ]);
    expect(entriesOf(next, "breakfast").every((e) => e.dish === null)).toBe(true);
    expect(next.dishPicks?.[KEY("breakfast")]).toBeUndefined();
    expect(next.error).toBeNull();
  });

  // cites: REQ-013/AC-009
  it("picks a dish into a meal that has entries and keeps them", async () => {
    const { deps } = fake([product("o1", "breakfast", OAT, 50)]);
    const next = await pick(deps, await opened(deps), "breakfast");
    expect(shape(entriesOf(next, "breakfast"))).toEqual([
      ["oatmeal", 50, null],
      ["egg white", 100, null],
      ["egg", null, 2],
    ]);
  });

  // cites: REQ-013/AC-009
  it("makes no call when no dish is chosen", async () => {
    const { deps, calls } = fake();
    const state = await opened(deps);
    expect(stateOf(await pickDish(deps, state, DAY, "lunch"))).toBe(state);
    expect(calls.pick).toEqual([]);
  });

  // cites: REQ-013/AC-010
  it("changes one prefilled entry with changePlanEntry only, and the other stays", async () => {
    const { deps, calls } = fake();
    const picked = await pick(deps, await opened(deps), "breakfast");
    const white = entriesOf(picked, "breakfast")[0];
    if (!white) throw new Error("no entry");
    const next = stateOf(await changeAmount(deps, { ...picked, edits: { [white.id]: "150" } }, DAY, white));
    expect(calls.change).toEqual([{ id: white.id, amount: { grams: 150 } }]);
    expect(calls.pick).toHaveLength(1);
    expect(shape(entriesOf(next, "breakfast"))).toEqual([
      ["egg white", 150, null],
      ["egg", null, 2],
    ]);
  });

  // cites: REQ-013/AC-011
  it("removes one prefilled entry and the other stays unchanged", async () => {
    const { deps, calls } = fake();
    const picked = await pick(deps, await opened(deps), "breakfast");
    const white = entriesOf(picked, "breakfast")[0];
    if (!white) throw new Error("no entry");
    const next = stateOf(await removeEntry(deps, picked, DAY, white));
    expect(calls.remove).toEqual([white.id]);
    expect(shape(entriesOf(next, "breakfast"))).toEqual([["egg", null, 2]]);
  });

  // cites: REQ-013/AC-017, REQ-006/AC-027
  it("opens a plan with an old whole-dish entry unchanged and removes it without adding products", async () => {
    const { deps, calls } = fake([oldDish("w1", "breakfast")]);
    const state = await opened(deps);
    expect(entriesOf(state, "breakfast")).toEqual([oldDish("w1", "breakfast")]);
    const next = stateOf(await removeEntry(deps, state, DAY, oldDish("w1", "breakfast")));
    expect(calls.remove).toEqual(["w1"]);
    expect(entriesOf(next, "breakfast")).toEqual([]);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts
  it("shows day.closed and keeps the choice when the pick is refused", async () => {
    const { deps, server } = fake();
    server.refuse = { code: "day.closed", reasons: [], message: null };
    const next = await pick(deps, await opened(deps), "lunch");
    expect(next.error?.code).toBe("day.closed");
    expect(entriesOf(next, "lunch")).toEqual([]);
    expect(next.dishPicks?.[KEY("lunch")]).toBe("d-omelette");
  });

  // cites: IF-001@2.0.0#addPlanDishProducts
  it("shows entry.invalid with dish_not_selectable and the reasons of refused lines", async () => {
    const { deps, server } = fake();
    server.refuse = { code: "entry.invalid", reasons: ["dish_not_selectable"], message: null };
    server.lines = [{ index: 1, reason: "piece_without_weight" }];
    const next = await pick(deps, await opened(deps), "lunch");
    expect(next.error?.code).toBe("entry.invalid");
    expect(next.error?.reasons).toEqual(["dish_not_selectable", "piece_without_weight"]);
    expect(entriesOf(next, "lunch")).toEqual([]);
  });

  // cites: IF-001@2.0.0#changePlanEntry
  it("shows entry.invalid with amount_on_dish for a change of an old whole-dish entry", async () => {
    const old = oldDish("w1", "dinner");
    const { deps, server } = fake([old]);
    server.refuse = { code: "entry.invalid", reasons: ["amount_on_dish"], message: null };
    const next = stateOf(await changeAmount(deps, await opened(deps), DAY, old));
    expect(next.error?.code).toBe("entry.invalid");
    expect(next.error?.reasons).toEqual(["amount_on_dish"]);
    expect(entriesOf(next, "dinner")).toEqual([old]);
  });
});

function http(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === null ? null : JSON.stringify(body), { status });
  };
  return { api: createPlanApi(fn, () => "run-1"), calls };
}

const WIRE_WHITE = { id: "p-white", name: "egg white", deleted: false, replaced_by: null };
const WIRE_EGG = { id: "p-egg", name: "egg", deleted: false, replaced_by: null };

describe("plan api: addPlanDishProducts", () => {
  // cites: REQ-013/AC-009, IF-001@2.0.0#addPlanDishProducts
  it("posts only meal and dish_id and returns the added entries in order", async () => {
    const { api, calls } = http(201, {
      entries: [
        { id: "e1", meal: "breakfast", position: 0, product: WIRE_WHITE, dish: null, grams: 100, pieces: null },
        { id: "e2", meal: "breakfast", position: 1, product: WIRE_EGG, dish: null, grams: null, pieces: 2 },
      ],
    });
    const result = await api.addPlanDishProducts("2026-03-11", { meal: "breakfast", dish_id: "d-omelette" });
    expect(calls[0]?.url).toBe("/days/2026-03-11/plan/dish-products");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ meal: "breakfast", dish_id: "d-omelette" });
    expect(result.kind === "ok" && result.entries.map((e) => [e.id, e.product?.name, e.grams, e.pieces])).toEqual([
      ["e1", "egg white", 100, null],
      ["e2", "egg", null, 2],
    ]);
  });

  // cites: IF-001@2.0.0#addPlanDishProducts
  it("returns the code of day.closed, and entry.invalid with its reasons and lines", async () => {
    const input = { meal: "lunch" as const, dish_id: "d1" };
    const closed = await http(409, { code: "day.closed", message: "x" }).api.addPlanDishProducts("d", input);
    expect(closed).toEqual({ kind: "refused", error: { code: "day.closed", reasons: [], message: "x" }, lines: [] });
    const invalid = await http(400, {
      code: "entry.invalid",
      message: "x",
      reasons: ["piece_without_weight"],
      lines: [{ index: 1, reason: "piece_without_weight" }, { bad: true }],
    }).api.addPlanDishProducts("d", input);
    expect(invalid).toEqual({
      kind: "refused",
      error: { code: "entry.invalid", reasons: ["piece_without_weight"], message: "x" },
      lines: [{ index: 1, reason: "piece_without_weight" }],
    });
  });

  // cites: IF-001@2.0.0#addPlanDishProducts
  it("answers unauthorized on 401 and failed on a body that is not an entry list", async () => {
    const input = { meal: "lunch" as const, dish_id: "d1" };
    expect(await http(401, { code: "auth.required", message: "x" }).api.addPlanDishProducts("d", input)).toEqual({ kind: "unauthorized" });
    expect(await http(201, { entries: [{ id: 1 }] }).api.addPlanDishProducts("d", input)).toEqual({ kind: "failed", message: null });
  });
});
