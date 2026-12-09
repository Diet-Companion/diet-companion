import { describe, expect, it } from "vitest";
import type { EntryResult, ShoppingApi, ShoppingEditApi, ShoppingEntry, ShoppingPlan } from "./shoppingApi";
import {
  EMPTY_ADD,
  addEntry,
  changeEntry,
  confirmStart,
  loadPlan,
  refusalTexts,
  removeEntry,
  startEdit,
  type PlanState,
} from "./shoppingPlanLogic";

function plan(id: string, names: string[], ended = false): ShoppingPlan {
  return {
    id,
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended,
    entries: names.map((name, i) => ({
      id: `e${i}`,
      product: { id: `p-${name}`, name, shop: "Lidl", type: null },
      grams: 400,
      pieces: null,
      weight_grams: 400,
    })),
    totals: [],
    meal_targets: [],
  };
}

function firstEntry(names: string[]): ShoppingEntry {
  const entry = plan("p1", names).entries[0];
  if (!entry) throw new Error("no entry");
  return entry;
}

function fakeApi(answer: EntryResult) {
  const calls: string[] = [];
  const api: ShoppingEditApi = {
    async addShoppingEntry(request) {
      calls.push(`add ${JSON.stringify(request)}`);
      return answer;
    },
    async changeShoppingEntry(id, amount) {
      calls.push(`change ${id} ${JSON.stringify(amount)}`);
      return answer;
    },
    async removeShoppingEntry(id) {
      calls.push(`remove ${id}`);
      return answer;
    },
    async listSelectableProducts() {
      return { kind: "ok", products: [] };
    },
  };
  return { api, calls };
}

function shownWith(p: ShoppingPlan | null): PlanState {
  return { known: true, plan: p, confirming: false, error: null };
}

function stateOf(outcome: { kind: string; state?: PlanState }): PlanState {
  if (outcome.kind !== "state" || !outcome.state) throw new Error("expected a state");
  return outcome.state;
}

describe("shopping entry logic", () => {
  // cites: REQ-018/AC-006, REQ-020/AC-010
  it("adds with grams and shows the returned plan", async () => {
    const after = plan("p1", ["A", "C"]);
    const { api, calls } = fakeApi({ kind: "ok", plan: after });
    const outcome = await addEntry(api, shownWith(plan("p1", ["A"])), { productId: "p-C", amount: "500" }, "grams");
    expect(calls).toEqual(['add {"product_id":"p-C","grams":500}']);
    expect(stateOf(outcome)).toEqual(shownWith(after));
  });

  // cites: REQ-018/AC-006, REQ-020/AC-012
  it("adds with pieces", async () => {
    const { api, calls } = fakeApi({ kind: "ok", plan: plan("p1", ["E"]) });
    await addEntry(api, shownWith(plan("p1", [])), { productId: "p-E", amount: " 7 " }, "pieces");
    expect(calls).toEqual(['add {"product_id":"p-E","pieces":7}']);
  });

  // cites: REQ-020/AC-008
  it("keeps editing available after the week ended, without reading the clock", async () => {
    const ended = plan("p1", ["A"], true);
    const { api, calls } = fakeApi({ kind: "ok", plan: plan("p1", ["A", "C"], true) });
    const outcome = await addEntry(api, shownWith(ended), { productId: "p-C", amount: "300" }, "grams");
    expect(calls).toHaveLength(1);
    expect(stateOf(outcome).plan?.entries.map((e) => e.product.name)).toEqual(["A", "C"]);
  });

  // cites: REQ-018/AC-008
  it("changes an amount and shows the returned plan", async () => {
    const after = plan("p1", ["A"]);
    const { api, calls } = fakeApi({ kind: "ok", plan: after });
    const outcome = await changeEntry(api, shownWith(plan("p1", ["A"])), "e0", "600", "grams");
    expect(calls).toEqual(['change e0 {"grams":600}']);
    expect(stateOf(outcome).plan).toBe(after);
  });

  // cites: REQ-018/AC-007
  it("removes an entry at once with one call and shows the returned plan", async () => {
    const after = plan("p1", []);
    const { api, calls } = fakeApi({ kind: "ok", plan: after });
    const outcome = await removeEntry(api, shownWith(plan("p1", ["A"])), "e0");
    expect(calls).toEqual(["remove e0"]);
    expect(stateOf(outcome).plan?.entries).toEqual([]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("keeps the plan and names the code and reasons on a refusal", async () => {
    const before = plan("p1", ["A"]);
    const { api } = fakeApi({ kind: "invalid", reasons: ["product_not_selectable"], message: "m" });
    const state = stateOf(await addEntry(api, shownWith(before), { productId: "p-X", amount: "5" }, "grams"));
    expect(state.plan).toBe(before);
    expect(state.error).toEqual({ code: "shopping.entry_invalid", message: "m", reasons: ["product_not_selectable"] });
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("says to change the amount after a refusal on product_already_on_plan", () => {
    const texts = refusalTexts({ code: "shopping.entry_invalid", message: null, reasons: ["product_already_on_plan"] });
    expect(texts?.join(" ")).toContain("already on the plan; change its amount instead");
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("has a readable message for every reason and for the missing entry and plan", () => {
    const reasons = [
      "subject_missing",
      "product_not_found",
      "product_not_selectable",
      "product_already_on_plan",
      "amount_missing",
      "amount_invalid",
      "piece_without_weight",
    ];
    const texts = refusalTexts({ code: "shopping.entry_invalid", message: null, reasons }) ?? [];
    expect(new Set(texts).size).toBe(reasons.length);
    expect(refusalTexts({ code: "shopping.entry_not_found", message: null })).toHaveLength(1);
    expect(refusalTexts({ code: "shopping.plan_not_found", message: null })).toHaveLength(1);
    expect(refusalTexts({ code: null, message: null })).toBeNull();
  });

  // cites: REQ-018/AC-006
  it("refuses locally, sending nothing, when no product or no valid amount was entered", async () => {
    const { api, calls } = fakeApi({ kind: "ok", plan: plan("p1", []) });
    const before = plan("p1", []);
    const none = stateOf(await addEntry(api, shownWith(before), EMPTY_ADD, "grams"));
    expect(none.error?.reasons).toEqual(["subject_missing", "amount_missing"]);
    const text = stateOf(await addEntry(api, shownWith(before), { productId: "p1", amount: "abc" }, "grams"));
    expect(text.error?.reasons).toEqual(["amount_invalid"]);
    const change = stateOf(await changeEntry(api, shownWith(before), "e0", "", "grams"));
    expect(change.error?.reasons).toEqual(["amount_missing"]);
    expect(calls).toEqual([]);
  });

  // cites: REQ-018/AC-008
  it("opens the amount as stored, in pieces or in grams", () => {
    const byPiece = { ...firstEntry(["E"]), grams: null, pieces: 6 };
    expect(startEdit(byPiece)).toEqual({ entryId: "e0", amount: "6" });
    expect(startEdit(firstEntry(["A"]))).toEqual({ entryId: "e0", amount: "400" });
  });

  // cites: IF-001@2.1.0#removeShoppingEntry
  it("names an entry or plan that is gone and keeps the plan shown", async () => {
    const before = plan("p1", ["A"]);
    const gone = fakeApi({ kind: "entry_not_found", message: null });
    expect(stateOf(await removeEntry(gone.api, shownWith(before), "e0")).error?.code).toBe("shopping.entry_not_found");
    const none = fakeApi({ kind: "no_plan", message: null });
    expect(stateOf(await removeEntry(none.api, shownWith(before), "e0")).error?.code).toBe("shopping.plan_not_found");
  });

  // cites: REQ-020/AC-002, R-027
  it("shows exactly the one plan that replaces the old plan when a new plan is started", async () => {
    const fresh = plan("p2", ["B"]);
    const api: ShoppingApi = {
      async getShoppingPlan() {
        return { kind: "no_plan" };
      },
      async startShoppingPlan() {
        return { kind: "ok", plan: fresh };
      },
    };
    const confirming: PlanState = { ...shownWith(plan("p1", ["A"])), confirming: true };
    expect(stateOf(await confirmStart(api, confirming))).toEqual(shownWith(fresh));
  });

  // cites: REQ-020/AC-009, REQ-020/AC-011
  it("shows a plan without a product the catalog removed, with no notice", async () => {
    const api: ShoppingApi = {
      async getShoppingPlan() {
        return { kind: "ok", plan: plan("p1", ["A"]) };
      },
      async startShoppingPlan() {
        return { kind: "failed", code: null, message: null };
      },
    };
    const state = stateOf(await loadPlan(api));
    expect(state.plan?.entries.map((e) => e.product.name)).toEqual(["A"]);
    expect(state.error).toBeNull();
  });
});
