import { describe, expect, it } from "vitest";
import type { EntryResult, PairResult, ShoppingEditApi, ShoppingEntry, ShoppingPairApi, ShoppingPlan } from "./shoppingApi";
import { pairEntries, pairOptions, refusalTexts, removeEntry, unpairEntry, type PlanState } from "./shoppingPlanLogic";

interface Spec {
  id: string;
  name: string;
  shop: string;
  weight: number;
  partner?: string;
  counts?: boolean;
}

function planOf(specs: Spec[]): ShoppingPlan {
  const byId = new Map(specs.map((s) => [s.id, s]));
  const entries: ShoppingEntry[] = specs.map((s) => {
    const other = s.partner === undefined ? undefined : byId.get(s.partner);
    return {
      id: s.id,
      product: { id: `p-${s.id}`, name: s.name, shop: s.shop, type: null },
      grams: s.weight,
      pieces: null,
      weight_grams: s.weight,
      alternative: other
        ? { entry_id: other.id, product_id: `p-${other.id}`, name: other.name, shop: other.shop }
        : null,
      counts_towards_targets: s.counts ?? true,
    };
  });
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries,
    totals: [],
    meal_targets: [],
  };
}

const A = { id: "eA", name: "A", shop: "Lidl", weight: 600 };
const B = { id: "eB", name: "B", shop: "Conad", weight: 800 };
const C = { id: "eC", name: "C", shop: "Lidl", weight: 300 };

function stateOf(plan: ShoppingPlan | null): PlanState {
  return { known: true, plan, confirming: false, error: null };
}

function after(outcome: { kind: string; state?: PlanState }): PlanState {
  if (outcome.kind !== "state" || !outcome.state) throw new Error("expected a state");
  return outcome.state;
}

function fakePair(answer: PairResult) {
  const calls: string[] = [];
  const api: ShoppingPairApi = {
    async pairShoppingEntries(entryId, alternativeEntryId) {
      calls.push(`pair ${entryId} ${alternativeEntryId}`);
      return answer;
    },
    async unpairShoppingEntries(entryId) {
      calls.push(`unpair ${entryId}`);
      return answer;
    },
  };
  return { api, calls };
}

function fakeEdit(answer: EntryResult): ShoppingEditApi {
  return {
    async addShoppingEntry() {
      return answer;
    },
    async changeShoppingEntry() {
      return answer;
    },
    async removeShoppingEntry() {
      return answer;
    },
    async listSelectableProducts() {
      return { kind: "ok", products: [] };
    },
  };
}

describe("shopping pair logic", () => {
  // cites: REQ-018/AC-013, REQ-018/AC-032
  it("sends the pair call and shows the plan returned, with the partner's amount", async () => {
    const before = stateOf(planOf([A, B]));
    const paired = planOf([
      { ...A, partner: "eB" },
      { ...B, partner: "eA", counts: false },
    ]);
    const { api, calls } = fakePair({ kind: "ok", plan: paired });
    const state = after(await pairEntries(api, before, "eA", "eB"));
    expect(calls).toEqual(["pair eA eB"]);
    expect(state).toEqual(stateOf(paired));
    expect(state.plan?.entries.map((e) => e.weight_grams)).toEqual([600, 800]);
    expect(state.plan?.entries.map((e) => e.alternative?.name)).toEqual(["B", "A"]);
    expect(state.plan?.entries.map((e) => e.alternative?.shop)).toEqual(["Conad", "Lidl"]);
  });

  // cites: REQ-018/AC-014
  it("keeps counts_towards_targets as returned for each entry", async () => {
    const paired = planOf([
      { ...A, partner: "eB" },
      { ...B, partner: "eA", counts: false },
    ]);
    const { api } = fakePair({ kind: "ok", plan: paired });
    const state = after(await pairEntries(api, stateOf(planOf([A, B])), "eA", "eB"));
    expect(state.plan?.entries.map((e) => e.counts_towards_targets)).toEqual([true, false]);
  });

  it("sends nothing when no partner is chosen", async () => {
    const { api, calls } = fakePair({ kind: "ok", plan: planOf([A, B]) });
    const before = stateOf(planOf([A, B]));
    expect(after(await pairEntries(api, before, "eA", ""))).toEqual(before);
    expect(calls).toEqual([]);
  });

  // cites: IF-001@2.1.0#unpairShoppingEntries
  it("unpairs and shows both entries as ordinary rows", async () => {
    const ordinary = planOf([A, B]);
    const { api, calls } = fakePair({ kind: "ok", plan: ordinary });
    const paired = stateOf(planOf([{ ...A, partner: "eB" }, { ...B, partner: "eA", counts: false }]));
    const state = after(await unpairEntry(api, paired, "eA"));
    expect(calls).toEqual(["unpair eA"]);
    expect(state).toEqual(stateOf(ordinary));
    expect(state.plan?.entries.map((e) => e.alternative)).toEqual([null, null]);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it.each([
    ["same_entry", "its own alternative"],
    ["partner_not_found", "no longer on the plan"],
    ["already_paired", "already paired"],
    ["no_protein", "This product has no protein"],
    ["not_paired", "not paired"],
  ])("keeps the plan and names the refusal reason %s", async (reason, fragment) => {
    const before = stateOf(planOf([A, B]));
    const { api } = fakePair({ kind: "pair_invalid", reasons: [reason], message: null });
    const state = after(await pairEntries(api, before, "eA", "eB"));
    expect(state.plan).toEqual(before.plan);
    expect(state.error).toEqual({ code: "shopping.pair_invalid", message: null, reasons: [reason] });
    expect(refusalTexts(state.error ?? { code: null, message: null })?.join(" ")).toContain(fragment);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("names a missing entry or plan and keeps the plan", async () => {
    const before = stateOf(planOf([A, B]));
    const gone = fakePair({ kind: "entry_not_found", message: null });
    expect(after(await pairEntries(gone.api, before, "eA", "eB")).error?.code).toBe("shopping.entry_not_found");
    const none = fakePair({ kind: "no_plan", message: null });
    expect(after(await unpairEntry(none.api, before, "eA")).error?.code).toBe("shopping.plan_not_found");
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("reports an expired session and sends nothing without a plan", async () => {
    const out = fakePair({ kind: "unauthorized" });
    expect(await pairEntries(out.api, stateOf(planOf([A, B])), "eA", "eB")).toEqual({ kind: "unauthorized" });
    const idle = fakePair({ kind: "ok", plan: planOf([A, B]) });
    await unpairEntry(idle.api, stateOf(null), "eA");
    expect(idle.calls).toEqual([]);
  });

  // cites: REQ-018/AC-035
  it("shows the other side as an ordinary entry after one side is removed", async () => {
    const paired = stateOf(planOf([{ ...A, partner: "eB" }, { ...B, partner: "eA", counts: false }]));
    const afterRemoval = planOf([A]);
    const state = after(await removeEntry(fakeEdit({ kind: "ok", plan: afterRemoval }), paired, "eB"));
    const left = state.plan?.entries[0];
    expect(state.plan?.entries.length).toBe(1);
    expect(left?.weight_grams).toBe(600);
    expect(left?.alternative).toBeNull();
    expect(left?.counts_towards_targets).toBe(true);
  });

  // cites: REQ-018/AC-032
  it("offers as partners only the other entries that are not paired", () => {
    const plan = planOf([A, B, C, { id: "eD", name: "D", shop: "Conad", weight: 100, partner: "eE" }, { id: "eE", name: "E", shop: "Lidl", weight: 50, partner: "eD" }]);
    expect(pairOptions(plan, "eA").map((e) => e.id)).toEqual(["eB", "eC"]);
    expect(pairOptions(plan, "eC").map((e) => e.id)).toEqual(["eA", "eB"]);
  });
});
