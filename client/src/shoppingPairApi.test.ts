import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createShoppingApi } from "./shoppingApi";

function fake(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { api: createShoppingApi(fn, () => "run-1"), calls };
}

const LIDL_REF = { entry_id: "eA", product_id: "pA", name: "A", shop: "Lidl" };
const CONAD_REF = { entry_id: "eB", product_id: "pB", name: "B", shop: "Conad" };

/** A plan with A (600 g, Lidl) and B (800 g, Conad) as alternatives; B does not count. */
function pairedPlan() {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries: [
      {
        id: "eA",
        product: { id: "pA", name: "A", shop: "Lidl", type: null },
        grams: 600,
        pieces: null,
        weight_grams: 600,
        alternative: CONAD_REF,
        counts_towards_targets: true,
      },
      {
        id: "eB",
        product: { id: "pB", name: "B", shop: "Conad", type: null },
        grams: 800,
        pieces: null,
        weight_grams: 800,
        alternative: LIDL_REF,
        counts_towards_targets: false,
      },
    ],
    totals: [],
    meal_targets: [],
  };
}

describe("shopping pair api", () => {
  // cites: REQ-018/AC-032, IF-001@2.1.0#pairShoppingEntries
  it("pairs with a PUT and the partner id, and returns the full plan", async () => {
    const { api, calls } = fake(200, pairedPlan());
    const result = await api.pairShoppingEntries("eA", "eB");
    expect(calls[0]?.url).toBe("/shopping/plan/entries/eA/alternative");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(calls[0]?.init?.headers).toEqual({ "X-Run-Id": "run-1", "Content-Type": "application/json" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ alternative_entry_id: "eB" });
    expect(result.kind).toBe("ok");
  });

  // cites: REQ-018/AC-032, IF-001@2.1.0#pairShoppingEntries
  it("keeps each entry's alternative with its name and shop", async () => {
    const { api } = fake(200, pairedPlan());
    const result = await api.pairShoppingEntries("eA", "eB");
    const entries = result.kind === "ok" ? result.plan.entries : [];
    expect(entries[0]?.alternative).toEqual({ entry_id: "eB", product_id: "pB", name: "B", shop: "Conad" });
    expect(entries[1]?.alternative).toEqual({ entry_id: "eA", product_id: "pA", name: "A", shop: "Lidl" });
  });

  // cites: REQ-018/AC-013
  it("keeps the partner's amount as the server returned it", async () => {
    const { api } = fake(200, pairedPlan());
    const result = await api.pairShoppingEntries("eA", "eB");
    const entries = result.kind === "ok" ? result.plan.entries : [];
    expect(entries.map((e) => e.weight_grams)).toEqual([600, 800]);
  });

  // cites: REQ-018/AC-014
  it("keeps counts_towards_targets per entry", async () => {
    const { api } = fake(200, pairedPlan());
    const result = await api.pairShoppingEntries("eA", "eB");
    const entries = result.kind === "ok" ? result.plan.entries : [];
    expect(entries.map((e) => e.counts_towards_targets)).toEqual([true, false]);
  });

  // cites: REQ-018/AC-035
  it("reads an entry with a null alternative as an ordinary entry", async () => {
    const plan = pairedPlan();
    const [first] = plan.entries;
    if (!first) throw new Error("no entry");
    const body = { ...plan, entries: [{ ...first, alternative: null, counts_towards_targets: true }] };
    const { api } = fake(200, body);
    const result = await api.removeShoppingEntry("eB");
    const entry = result.kind === "ok" ? result.plan.entries[0] : undefined;
    expect(entry?.alternative).toBeNull();
    expect(entry?.counts_towards_targets).toBe(true);
  });

  // cites: IF-001@2.1.0#unpairShoppingEntries
  it("unpairs with a DELETE and no body", async () => {
    const { api, calls } = fake(200, pairedPlan());
    const result = await api.unpairShoppingEntries("eA");
    expect(calls[0]?.url).toBe("/shopping/plan/entries/eA/alternative");
    expect(calls[0]?.init?.method).toBe("DELETE");
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(result.kind).toBe("ok");
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("maps 400 shopping.pair_invalid to pair_invalid with its reasons", async () => {
    const body = { code: "shopping.pair_invalid", message: "no", reasons: ["no_protein", "already_paired"] };
    const { api } = fake(400, body);
    expect(await api.pairShoppingEntries("eA", "eB")).toEqual({
      kind: "pair_invalid",
      reasons: ["no_protein", "already_paired"],
      message: "no",
    });
  });

  // cites: IF-001@2.1.0#unpairShoppingEntries
  it("maps the not_paired refusal of an unpair", async () => {
    const { api } = fake(400, { code: "shopping.pair_invalid", message: "x", reasons: ["not_paired"] });
    expect(await api.unpairShoppingEntries("eA")).toEqual({ kind: "pair_invalid", reasons: ["not_paired"], message: "x" });
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("maps 404 shopping.entry_not_found and shopping.plan_not_found", async () => {
    const gone = fake(404, { code: "shopping.entry_not_found", message: "x" });
    expect(await gone.api.pairShoppingEntries("e9", "eB")).toEqual({ kind: "entry_not_found", message: "x" });
    const none = fake(404, { code: "shopping.plan_not_found", message: "y" });
    expect(await none.api.unpairShoppingEntries("e9")).toEqual({ kind: "no_plan", message: "y" });
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it("maps 401, an unknown error and a network failure", async () => {
    expect(await fake(401, {}).api.pairShoppingEntries("eA", "eB")).toEqual({ kind: "unauthorized" });
    const other = fake(400, { code: "request.invalid", message: "z" });
    expect(await other.api.pairShoppingEntries("eA", "eB")).toEqual({ kind: "failed", code: "request.invalid", message: "z" });
    const offline = createShoppingApi(
      async () => {
        throw new Error("offline");
      },
      () => "run-1",
    );
    expect(await offline.unpairShoppingEntries("eA")).toEqual({ kind: "failed", code: null, message: null });
  });
});
