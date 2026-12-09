import { describe, expect, it } from "vitest";
import type { GetPlanResult, ShoppingApi, ShoppingPlan, StartPlanResult } from "./shoppingApi";
import {
  UNKNOWN_STATE,
  cancelStart,
  confirmStart,
  loadPlan,
  periodText,
  pressStart,
  shortDate,
  type PlanState,
} from "./shoppingPlanLogic";

function plan(id: string, names: string[]): ShoppingPlan {
  return {
    id,
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries: names.map((name, i) => ({
      id: `e${i}`,
      product: { id: `p${i}`, name, shop: "Lidl", type: null },
      grams: 100,
      pieces: null,
      weight_grams: 100,
    })),
    totals: [],
    meal_targets: [],
  };
}

function fakeApi(get: GetPlanResult, start: StartPlanResult) {
  const calls: string[] = [];
  const api: ShoppingApi = {
    async getShoppingPlan() {
      calls.push("GET /shopping/plan");
      return get;
    },
    async startShoppingPlan() {
      calls.push("POST /shopping/plan");
      return start;
    },
  };
  return { api, calls };
}

function stateOf(outcome: Awaited<ReturnType<typeof loadPlan>>): PlanState {
  if (outcome.kind !== "state") throw new Error("expected a state");
  return outcome.state;
}

const SHOWN = { known: true, confirming: false, error: null };

describe("shopping plan logic", () => {
  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows the empty state when no plan exists", async () => {
    const { api } = fakeApi({ kind: "no_plan" }, { kind: "ok", plan: plan("p1", []) });
    expect(stateOf(await loadPlan(api))).toEqual({ ...SHOWN, plan: null });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows the plan that exists", async () => {
    const existing = plan("p1", ["A"]);
    const { api } = fakeApi({ kind: "ok", plan: existing }, { kind: "ok", plan: plan("p2", []) });
    expect(stateOf(await loadPlan(api))).toEqual({ ...SHOWN, plan: existing });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("does not offer starting when the first read failed", async () => {
    const { api, calls } = fakeApi({ kind: "failed", code: "server.error", message: null }, { kind: "ok", plan: plan("p2", []) });
    const state = stateOf(await loadPlan(api));
    expect(state).toEqual({ known: false, plan: null, confirming: false, error: { code: "server.error", message: null } });
    const pressed = stateOf(await pressStart(api, state));
    expect(pressed).toEqual(state);
    expect(calls).toEqual(["GET /shopping/plan"]);
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("reports unauthorized from a read", async () => {
    const { api } = fakeApi({ kind: "unauthorized" }, { kind: "unauthorized" });
    expect(await loadPlan(api)).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.1.0#startShoppingPlan, REQ-018/AC-002
  it("starts at once with no plan and shows the returned entries", async () => {
    const started = plan("p1", ["A", "B"]);
    const { api, calls } = fakeApi({ kind: "no_plan" }, { kind: "ok", plan: started });
    const state = stateOf(await pressStart(api, { ...UNKNOWN_STATE, known: true }));
    expect(calls).toEqual(["POST /shopping/plan"]);
    expect(state).toEqual({ ...SHOWN, plan: started });
    expect(state.plan?.entries.map((e) => e.product.name)).toEqual(["A", "B"]);
  });

  // cites: IF-001@2.1.0#startShoppingPlan, REQ-018/AC-004
  it("shows an empty suggested list as a plan with no entries", async () => {
    const { api } = fakeApi({ kind: "no_plan" }, { kind: "ok", plan: plan("p1", []) });
    const state = stateOf(await pressStart(api, { ...UNKNOWN_STATE, known: true }));
    expect(state.plan?.entries).toEqual([]);
    expect(state.error).toBeNull();
  });

  // cites: IF-001@2.1.0#startShoppingPlan, R-027
  it("asks for confirmation before starting over an existing plan", async () => {
    const existing = plan("p1", ["A"]);
    const { api, calls } = fakeApi({ kind: "ok", plan: existing }, { kind: "ok", plan: plan("p2", ["B"]) });
    const asked = stateOf(await pressStart(api, { ...SHOWN, plan: existing }));
    expect(asked.confirming).toBe(true);
    expect(asked.plan).toBe(existing);
    expect(calls).toEqual([]);
  });

  // cites: IF-001@2.1.0#startShoppingPlan, R-027
  it("replaces the plan only after the confirmation", async () => {
    const existing = plan("p1", ["A"]);
    const replacement = plan("p2", ["B"]);
    const { api, calls } = fakeApi({ kind: "ok", plan: existing }, { kind: "ok", plan: replacement });
    const asked = stateOf(await pressStart(api, { ...SHOWN, plan: existing }));
    const done = stateOf(await confirmStart(api, asked));
    expect(calls).toEqual(["POST /shopping/plan"]);
    expect(done).toEqual({ ...SHOWN, plan: replacement });
  });

  // cites: IF-001@2.1.0#startShoppingPlan, R-027
  it("sends nothing when a confirmation was not asked for", async () => {
    const existing = plan("p1", ["A"]);
    const { api, calls } = fakeApi({ kind: "ok", plan: existing }, { kind: "ok", plan: plan("p2", []) });
    const state: PlanState = { ...SHOWN, plan: existing };
    expect(stateOf(await confirmStart(api, state))).toEqual(state);
    expect(calls).toEqual([]);
  });

  // cites: IF-001@2.1.0#startShoppingPlan, R-027
  it("keeps the current plan when the Owner cancels", async () => {
    const existing = plan("p1", ["A"]);
    const { api } = fakeApi({ kind: "ok", plan: existing }, { kind: "ok", plan: plan("p2", []) });
    const asked = stateOf(await pressStart(api, { ...SHOWN, plan: existing }));
    expect(cancelStart(asked)).toEqual({ ...SHOWN, plan: existing });
  });

  // cites: IF-001@2.1.0#startShoppingPlan
  it("keeps the shown plan and names the code when starting is refused", async () => {
    const existing = plan("p1", ["A"]);
    const { api } = fakeApi({ kind: "ok", plan: existing }, { kind: "failed", code: "server.error", message: null });
    const asked = stateOf(await pressStart(api, { ...SHOWN, plan: existing }));
    const state = stateOf(await confirmStart(api, asked));
    expect(state.plan).toBe(existing);
    expect(state.confirming).toBe(false);
    expect(state.error).toEqual({ code: "server.error", message: null });
  });

  // cites: IF-001@2.1.0#startShoppingPlan
  it("reports unauthorized from starting", async () => {
    const { api } = fakeApi({ kind: "no_plan" }, { kind: "unauthorized" });
    expect(await pressStart(api, { ...UNKNOWN_STATE, known: true })).toEqual({ kind: "unauthorized" });
  });

  // cites: REQ-018/AC-017, REQ-018/AC-033, IF-001@2.1.0#startShoppingPlan
  it("starting makes one plan call and reads no day plan and no daily balance", async () => {
    const { api, calls } = fakeApi({ kind: "no_plan" }, { kind: "ok", plan: plan("p1", ["A"]) });
    await pressStart(api, { ...UNKNOWN_STATE, known: true });
    expect(calls).toEqual(["POST /shopping/plan"]);
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows the period from the plan dates as Sat 12 Dec - Fri 18 Dec", () => {
    expect(periodText(plan("p1", []))).toBe("Sat 12 Dec – Fri 18 Dec");
    expect(shortDate("2026-12-12")).toBe("Sat 12 Dec");
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("returns text that is not a date as it is", () => {
    expect(shortDate("soon")).toBe("soon");
  });
});
