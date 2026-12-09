import { describe, expect, it } from "vitest";
import type {
  EntryResult,
  EntryStatus,
  MarkStatus,
  ShoppingApi,
  ShoppingEntry,
  ShoppingMarkApi,
  ShoppingPlan,
} from "./shoppingApi";
import { markEntry, unmarkEntry } from "./shoppingMarkLogic";
import { confirmStart, type PlanOutcome, type PlanState } from "./shoppingPlanLogic";

function entry(id: string, status: EntryStatus, mark: MarkStatus | null): ShoppingEntry {
  return {
    id,
    product: { id: `p-${id}`, name: `Name ${id}`, shop: "Lidl", type: null },
    grams: 100,
    pieces: null,
    weight_grams: 100,
    mark,
    status,
    alternative: null,
    counts_towards_targets: true,
  };
}

function planOf(entries: ShoppingEntry[], ended = false, id = "plan-1"): ShoppingPlan {
  return { id, starts_on: "2026-12-12", ends_on: "2026-12-18", today: "2026-12-12", ended, entries, totals: [], meal_targets: [] };
}

function shown(plan: ShoppingPlan | null): PlanState {
  return { known: true, plan, confirming: false, error: null };
}

function stateOf(outcome: PlanOutcome): PlanState {
  if (outcome.kind !== "state") throw new Error("not a state");
  return outcome.state;
}

function fakeMarks(result: EntryResult) {
  const calls: string[] = [];
  const api: ShoppingMarkApi = {
    async markShoppingEntry(id, status) {
      calls.push(`mark ${id} ${status}`);
      return result;
    },
    async unmarkShoppingEntry(id) {
      calls.push(`unmark ${id}`);
      return result;
    },
  };
  return { api, calls };
}

const statuses = (s: PlanState) => s.plan?.entries.map((e) => e.status);

describe("shopping mark logic", () => {
  // cites: REQ-020/AC-003
  it("marks bought: sends the call and shows the returned status", async () => {
    const before = shown(planOf([entry("eA", "unmarked", null)]));
    const { api, calls } = fakeMarks({ kind: "ok", plan: planOf([entry("eA", "bought", "bought")]) });
    const state = stateOf(await markEntry(api, before, "eA", "bought"));
    expect(calls).toEqual(["mark eA bought"]);
    expect(statuses(state)).toEqual(["bought"]);
    expect(state.error).toBeNull();
  });

  // cites: REQ-020/AC-004
  it("marks cancelled: sends the call and shows the returned status", async () => {
    const before = shown(planOf([entry("eA", "unmarked", null)]));
    const { api, calls } = fakeMarks({ kind: "ok", plan: planOf([entry("eA", "cancelled", "cancelled")]) });
    const state = stateOf(await markEntry(api, before, "eA", "cancelled"));
    expect(calls).toEqual(["mark eA cancelled"]);
    expect(statuses(state)).toEqual(["cancelled"]);
  });

  // cites: REQ-020/AC-005
  it("marking one entry of a pair changes only that row, as returned", async () => {
    const before = shown(planOf([entry("eA", "unmarked", null), entry("eB", "unmarked", null)]));
    const returned = planOf([entry("eA", "bought", "bought"), entry("eB", "unmarked", null)]);
    const { api } = fakeMarks({ kind: "ok", plan: returned });
    const state = stateOf(await markEntry(api, before, "eA", "bought"));
    expect(statuses(state)).toEqual(["bought", "unmarked"]);
    expect(state.plan?.entries[1]?.mark).toBeNull();
  });

  // cites: REQ-020/AC-006
  it("undo sends the call and shows the entry unmarked", async () => {
    const before = shown(planOf([entry("eA", "bought", "bought")]));
    const { api, calls } = fakeMarks({ kind: "ok", plan: planOf([entry("eA", "unmarked", null)]) });
    const state = stateOf(await unmarkEntry(api, before, "eA"));
    expect(calls).toEqual(["unmark eA"]);
    expect(statuses(state)).toEqual(["unmarked"]);
  });

  // cites: REQ-020/AC-017
  it("keeps a returned cancelled status with a null mark", async () => {
    const before = shown(planOf([entry("eA", "unmarked", null)]));
    const { api } = fakeMarks({ kind: "ok", plan: planOf([entry("eA", "cancelled", null)], true) });
    const state = stateOf(await unmarkEntry(api, before, "eA"));
    expect(state.plan?.entries[0]?.status).toBe("cancelled");
    expect(state.plan?.entries[0]?.mark).toBeNull();
  });

  // cites: REQ-020/AC-018
  it("an ended plan keeps its marks and its ended flag as returned", async () => {
    const returned = planOf([entry("eA", "bought", "bought"), entry("eB", "cancelled", "cancelled")], true);
    const { api } = fakeMarks({ kind: "ok", plan: returned });
    const state = stateOf(await markEntry(api, shown(returned), "eB", "cancelled"));
    expect(state.plan?.ended).toBe(true);
    expect(statuses(state)).toEqual(["bought", "cancelled"]);
  });

  // cites: REQ-020/AC-019, REQ-020/AC-002
  it("a restarted plan shows no old marks, as returned", async () => {
    const old = planOf([entry("eA", "bought", "bought")]);
    const fresh = planOf([entry("eN", "unmarked", null)], false, "plan-2");
    const api: ShoppingApi = {
      getShoppingPlan: async () => ({ kind: "ok", plan: old }),
      startShoppingPlan: async () => ({ kind: "ok", plan: fresh }),
    };
    const state = stateOf(await confirmStart(api, { ...shown(old), confirming: true }));
    expect(state.plan?.id).toBe("plan-2");
    expect(statuses(state)).toEqual(["unmarked"]);
    expect(state.plan?.entries.map((e) => e.mark)).toEqual([null]);
  });

  // cites: REQ-020/AC-003
  it("a refusal keeps the shown plan and names the error", async () => {
    const before = shown(planOf([entry("eA", "unmarked", null)]));
    const { api } = fakeMarks({ kind: "entry_not_found", message: null });
    const state = stateOf(await markEntry(api, before, "eA", "bought"));
    expect(state.plan).toEqual(before.plan);
    expect(state.error).toEqual({ code: "shopping.entry_not_found", message: null });
  });

  // cites: REQ-020/AC-003, REQ-020/AC-006
  it("sends nothing without a plan, and passes unauthorized on", async () => {
    const none = fakeMarks({ kind: "unauthorized" });
    const empty = shown(null);
    expect(stateOf(await markEntry(none.api, empty, "eA", "bought"))).toEqual(empty);
    expect(none.calls).toEqual([]);
    const before = shown(planOf([entry("eA", "bought", "bought")]));
    expect(await unmarkEntry(none.api, before, "eA")).toEqual({ kind: "unauthorized" });
  });
});
