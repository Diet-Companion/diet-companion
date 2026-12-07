import { describe, expect, it } from "vitest";
import type { FetchLike, ListResult } from "./api";
import type { DishListResult } from "./dishApi";
import { createLogApi, type LogApi, type LogDay, type LogDishApi, type LogEntry } from "./logApi";
import {
  changeAmount,
  confirmMeal,
  openLog,
  pickDish,
  removeEntry,
  setDishPick,
  setEdit,
  type LogDeps,
  type LogNext,
  type LogState,
} from "./logScreenLogic";
import {
  MEALS,
  type AmountInput,
  type DishPickInput,
  type LineRefusal,
  type Meal,
  type PlanError,
  type PlanSubject,
} from "./planApi";
import type { RangesResult } from "./targetsApi";

const DAY = "2026-03-10";
const KEY = (meal: Meal) => `${DAY}|${meal}`;
const mark = (id: string, name: string): PlanSubject => ({ id, name, deleted: false, replaced: false });
const WHITE = mark("p-white", "egg white");
const EGG = mark("p-egg", "egg");
const OAT = mark("p-oat", "oatmeal");
const OMELETTE = mark("d-omelette", "omelette");

function product(id: string, meal: Meal, p: PlanSubject, grams: number | null, pieces: number | null = null): LogEntry {
  return { id, meal, product: p, dish: null, grams, pieces, weightGrams: grams ?? (pieces ?? 0) * 50, caloriesPer100: null };
}

function oldDish(id: string, meal: Meal): LogEntry {
  return { id, meal, product: null, dish: OMELETTE, grams: null, pieces: null, weightGrams: null, caloriesPer100: null };
}

function fake(seed: LogEntry[] = [], planned: LogEntry[] = []) {
  let entries = [...seed];
  let n = 0;
  const server = { refuse: null as PlanError | null, lines: [] as LineRefusal[] };
  const calls = {
    pick: [] as { date: string; input: DishPickInput }[],
    change: [] as { id: string; amount: AmountInput }[],
    remove: [] as string[],
  };
  const sheet = (date: string): LogDay => ({
    date,
    today: DAY,
    closed: false,
    editable: true,
    meals: MEALS.map((meal) => ({
      meal,
      hasPlan: planned.some((e) => e.meal === meal),
      entries: entries.filter((e) => e.meal === meal),
    })),
  });
  const api: LogApi & LogDishApi = {
    async getDayLog(date) {
      return { kind: "ok", day: sheet(date) };
    },
    async addLogEntry() {
      return { kind: "failed", message: null };
    },
    async changeLogEntry(_date, id, amount) {
      calls.change.push({ id, amount });
      if (server.refuse) return { kind: "refused", error: server.refuse };
      const found = entries.find((e) => e.id === id);
      if (!found) return { kind: "failed", message: null };
      found.grams = amount.grams ?? found.grams;
      return { kind: "ok", entry: found };
    },
    async removeLogEntry(_date, id) {
      calls.remove.push(id);
      entries = entries.filter((e) => e.id !== id);
      return { kind: "ok" };
    },
    async confirmMealAsPlanned(_date, meal) {
      const copies = planned.filter((e) => e.meal === meal).map((e) => ({ ...e, id: `c-${e.id}` }));
      entries = [...entries, ...copies];
      return { kind: "ok", entries: copies };
    },
    async addLogDishProducts(date, input) {
      calls.pick.push({ date, input });
      if (server.refuse) return { kind: "refused", error: server.refuse, lines: server.lines };
      n += 1;
      const added = [product(`n${n}a`, input.meal, WHITE, 100), product(`n${n}b`, input.meal, EGG, null, 2)];
      entries = [...entries, ...added];
      return { kind: "ok", entries: added };
    },
  };
  const deps: LogDeps = {
    log: api,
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

async function opened(deps: LogDeps): Promise<LogState> {
  const o = await openLog(deps);
  if (o.kind !== "ok") throw new Error("log did not open");
  return o.state;
}

function stateOf(next: LogNext): LogState {
  if (next.kind !== "state") throw new Error("expected a state");
  return next.state;
}

function entriesOf(state: LogState, meal: Meal): LogEntry[] {
  return state.day.meals.find((m) => m.meal === meal)?.entries ?? [];
}

function shape(list: LogEntry[]): (string | number | null | undefined)[][] {
  return list.map((e) => [e.product?.name, e.grams, e.pieces]);
}

async function pick(deps: LogDeps, state: LogState, meal: Meal): Promise<LogState> {
  return stateOf(await pickDish(deps, setDishPick(state, meal, OMELETTE.id), meal));
}

describe("log dish pick", () => {
  // cites: REQ-014/AC-014
  it("picks a dish into an empty meal with one call and shows two ordinary product entries", async () => {
    const { deps, calls } = fake();
    const next = await pick(deps, await opened(deps), "dinner");
    expect(calls.pick).toEqual([{ date: DAY, input: { meal: "dinner", dish_id: "d-omelette" } }]);
    expect(shape(entriesOf(next, "dinner"))).toEqual([
      ["egg white", 100, null],
      ["egg", null, 2],
    ]);
    expect(entriesOf(next, "dinner").every((e) => e.dish === null)).toBe(true);
    expect(next.dishPicks?.[KEY("dinner")]).toBeUndefined();
    expect(next.error).toBeNull();
  });

  // cites: REQ-014/AC-014
  it("picks a dish into a meal that has entries and keeps them", async () => {
    const { deps } = fake([product("o1", "dinner", OAT, 50)]);
    const next = await pick(deps, await opened(deps), "dinner");
    expect(shape(entriesOf(next, "dinner"))).toEqual([
      ["oatmeal", 50, null],
      ["egg white", 100, null],
      ["egg", null, 2],
    ]);
  });

  // cites: REQ-014/AC-014
  it("makes no call when no dish is chosen", async () => {
    const { deps, calls } = fake();
    const state = await opened(deps);
    expect(stateOf(await pickDish(deps, state, "lunch"))).toBe(state);
    expect(calls.pick).toEqual([]);
  });

  // cites: REQ-014/AC-015
  it("changes one prefilled entry with changeLogEntry only, and the other stays", async () => {
    const { deps, calls } = fake();
    const picked = await pick(deps, await opened(deps), "dinner");
    const white = entriesOf(picked, "dinner")[0];
    if (!white) throw new Error("no entry");
    const next = stateOf(await changeAmount(deps, setEdit(picked, white.id, "150"), white));
    expect(calls.change).toEqual([{ id: white.id, amount: { grams: 150 } }]);
    expect(calls.pick).toHaveLength(1);
    expect(shape(entriesOf(next, "dinner"))).toEqual([
      ["egg white", 150, null],
      ["egg", null, 2],
    ]);
  });

  // cites: REQ-014/AC-016
  it("removes one prefilled entry and the other stays unchanged", async () => {
    const { deps, calls } = fake();
    const picked = await pick(deps, await opened(deps), "dinner");
    const white = entriesOf(picked, "dinner")[0];
    if (!white) throw new Error("no entry");
    const next = stateOf(await removeEntry(deps, picked, white));
    expect(calls.remove).toEqual([white.id]);
    expect(shape(entriesOf(next, "dinner"))).toEqual([["egg", null, 2]]);
  });

  // cites: REQ-014/AC-022
  it("opens a log with an old whole-dish entry unchanged and removes it without adding products", async () => {
    const { deps, calls } = fake([oldDish("w1", "dinner")]);
    const state = await opened(deps);
    expect(entriesOf(state, "dinner")).toEqual([oldDish("w1", "dinner")]);
    const next = stateOf(await removeEntry(deps, state, oldDish("w1", "dinner")));
    expect(calls.remove).toEqual(["w1"]);
    expect(entriesOf(next, "dinner")).toEqual([]);
  });

  // cites: REQ-014/AC-025
  it("confirms a meal planned with an old whole dish: the log holds the dish, no product entries", async () => {
    const { deps } = fake([], [oldDish("w1", "dinner")]);
    const next = stateOf(await confirmMeal(deps, await opened(deps), "dinner"));
    const held = entriesOf(next, "dinner");
    expect(held).toHaveLength(1);
    expect(held[0]?.dish?.name).toBe("omelette");
    expect(held[0]?.product).toBeNull();
  });

  // cites: REQ-014/AC-024
  it("shows entry.invalid with amount_on_dish for a change of an old whole-dish entry and keeps it", async () => {
    const old = oldDish("w1", "dinner");
    const { deps, server } = fake([old]);
    server.refuse = { code: "entry.invalid", reasons: ["amount_on_dish"], message: null };
    const next = stateOf(await changeAmount(deps, await opened(deps), old));
    expect(next.error?.code).toBe("entry.invalid");
    expect(next.error?.reasons).toEqual(["amount_on_dish"]);
    expect(entriesOf(next, "dinner")).toEqual([old]);
  });

  // cites: IF-001@2.0.0#addLogDishProducts
  it("shows day.closed and keeps the choice when the pick is refused", async () => {
    const { deps, server } = fake();
    server.refuse = { code: "day.closed", reasons: [], message: null };
    const next = await pick(deps, await opened(deps), "lunch");
    expect(next.error?.code).toBe("day.closed");
    expect(entriesOf(next, "lunch")).toEqual([]);
    expect(next.dishPicks?.[KEY("lunch")]).toBe("d-omelette");
  });

  // cites: IF-001@2.0.0#addLogDishProducts
  it("shows entry.invalid with dish_not_selectable and the reasons of refused lines", async () => {
    const { deps, server } = fake();
    server.refuse = { code: "entry.invalid", reasons: ["dish_not_selectable"], message: null };
    server.lines = [{ index: 0, reason: "piece_without_weight" }];
    const next = await pick(deps, await opened(deps), "lunch");
    expect(next.error?.code).toBe("entry.invalid");
    expect(next.error?.reasons).toEqual(["dish_not_selectable", "piece_without_weight"]);
    expect(entriesOf(next, "lunch")).toEqual([]);
  });
});

function http(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === null ? null : JSON.stringify(body), { status });
  };
  return { api: createLogApi(fn, () => "run-1"), calls };
}

const WIRE_WHITE = { id: "p-white", name: "egg white", calories: 50, deleted: false, replaced_by: null };
const WIRE_EGG = { id: "p-egg", name: "egg", calories: 140, deleted: false, replaced_by: null };

describe("log api: addLogDishProducts", () => {
  // cites: REQ-014/AC-014, IF-001@2.0.0#addLogDishProducts
  it("posts only meal and dish_id and returns the added entries in order", async () => {
    const { api, calls } = http(201, {
      entries: [
        { id: "e1", meal: "dinner", position: 0, product: WIRE_WHITE, dish: null, grams: 100, pieces: null, weight_grams: 100 },
        { id: "e2", meal: "dinner", position: 1, product: WIRE_EGG, dish: null, grams: null, pieces: 2, weight_grams: 100 },
      ],
    });
    const result = await api.addLogDishProducts("2026-03-10", { meal: "dinner", dish_id: "d-omelette" });
    expect(calls[0]?.url).toBe("/days/2026-03-10/log/dish-products");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ meal: "dinner", dish_id: "d-omelette" });
    expect(result.kind === "ok" && result.entries.map((e) => [e.id, e.product?.name, e.grams, e.pieces])).toEqual([
      ["e1", "egg white", 100, null],
      ["e2", "egg", null, 2],
    ]);
  });

  // cites: IF-001@2.0.0#addLogDishProducts
  it("returns the code of day.closed, and entry.invalid with its reasons and lines", async () => {
    const input = { meal: "dinner" as const, dish_id: "d1" };
    const closed = await http(409, { code: "day.closed", message: "x" }).api.addLogDishProducts("d", input);
    expect(closed).toEqual({ kind: "refused", error: { code: "day.closed", reasons: [], message: "x" }, lines: [] });
    const invalid = await http(400, {
      code: "entry.invalid",
      message: "x",
      reasons: ["dish_not_selectable"],
      lines: [{ index: 0, reason: "piece_without_weight" }],
    }).api.addLogDishProducts("d", input);
    expect(invalid).toEqual({
      kind: "refused",
      error: { code: "entry.invalid", reasons: ["dish_not_selectable"], message: "x" },
      lines: [{ index: 0, reason: "piece_without_weight" }],
    });
  });

  // cites: IF-001@2.0.0#addLogDishProducts
  it("answers unauthorized on 401", async () => {
    const input = { meal: "dinner" as const, dish_id: "d1" };
    expect(await http(401, { code: "auth.required", message: "x" }).api.addLogDishProducts("d", input)).toEqual({ kind: "unauthorized" });
  });
});
