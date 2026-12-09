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

function entry(id: string, over: Record<string, unknown> = {}, type: string | null = null, shop = "Lidl") {
  return {
    id,
    product: { id: `p-${id}`, name: `Name ${id}`, shop, type },
    grams: 100,
    pieces: null,
    weight_grams: 100,
    mark: null,
    status: "unmarked",
    alternative: null,
    counts_towards_targets: true,
    ...over,
  };
}

function planWith(entries: unknown[], ended = false) {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended,
    entries,
    totals: [],
    meal_targets: [],
  };
}

function listWith(groups: [string, unknown[]][]) {
  return {
    plan_id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    ended: false,
    groups: groups.map(([shop, items], position) => ({ shop, position, items })),
  };
}

describe("shopping mark api", () => {
  // cites: REQ-020/AC-003, IF-001@2.1.0#markShoppingEntry
  it("marks bought with a PUT and shows the returned status", async () => {
    const { api, calls } = fake(200, planWith([entry("eA", { mark: "bought", status: "bought" })]));
    const result = await api.markShoppingEntry("eA", "bought");
    expect(calls[0]?.url).toBe("/shopping/plan/entries/eA/mark");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ status: "bought" });
    expect(result.kind === "ok" ? result.plan.entries[0]?.status : null).toBe("bought");
  });

  // cites: REQ-020/AC-004, IF-001@2.1.0#markShoppingEntry
  it("marks cancelled with a PUT and shows the returned status", async () => {
    const { api, calls } = fake(200, planWith([entry("eA", { mark: "cancelled", status: "cancelled" })]));
    const result = await api.markShoppingEntry("eA", "cancelled");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ status: "cancelled" });
    expect(result.kind === "ok" ? result.plan.entries[0]?.status : null).toBe("cancelled");
  });

  // cites: REQ-020/AC-006, IF-001@2.1.0#unmarkShoppingEntry
  it("undoes a mark with a DELETE and no body", async () => {
    const { api, calls } = fake(200, planWith([entry("eA")]));
    const result = await api.unmarkShoppingEntry("eA");
    expect(calls[0]?.url).toBe("/shopping/plan/entries/eA/mark");
    expect(calls[0]?.init?.method).toBe("DELETE");
    expect(calls[0]?.init?.body).toBeUndefined();
    const first = result.kind === "ok" ? result.plan.entries[0] : undefined;
    expect(first?.status).toBe("unmarked");
    expect(first?.mark).toBeNull();
  });

  // cites: REQ-020/AC-017, REQ-020/AC-018
  it("keeps a cancelled status with no stored mark, and the ended flag, as returned", async () => {
    const body = planWith([entry("eA", { status: "cancelled" }), entry("eB", { mark: "bought", status: "bought" })], true);
    const { api } = fake(200, body);
    const result = await api.getShoppingPlan();
    const plan = result.kind === "ok" ? result.plan : null;
    expect(plan?.ended).toBe(true);
    expect(plan?.entries.map((e) => [e.status, e.mark])).toEqual([
      ["cancelled", null],
      ["bought", "bought"],
    ]);
  });

  // cites: REQ-020/AC-003, IF-001@2.1.0#markShoppingEntry
  it("names a missing entry and an unauthorized session", async () => {
    const gone = fake(404, { code: "shopping.entry_not_found", message: "x" });
    expect(await gone.api.markShoppingEntry("e9", "bought")).toEqual({ kind: "entry_not_found", message: "x" });
    expect(await fake(401, {}).api.unmarkShoppingEntry("e9")).toEqual({ kind: "unauthorized" });
  });
});

describe("shopping list api", () => {
  // cites: REQ-019/AC-001, REQ-019/AC-002, REQ-019/AC-003, REQ-019/AC-004, REQ-019/AC-009
  it("reads the list and keeps the groups in the order returned", async () => {
    const body = listWith([
      ["Conad", [entry("e1", {}, null, "Conad")]],
      ["Lidl", [entry("e2")]],
      ["Shop X", [entry("e3", {}, null, "Shop X")]],
      ["Shop Y", [entry("e4", {}, null, "Shop Y")]],
      ["любой", [entry("e5", {}, null, "любой")]],
    ]);
    const { api, calls } = fake(200, body);
    const result = await api.getShoppingList();
    expect(calls[0]?.url).toBe("/shopping/list");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(result.kind === "ok" ? result.list.groups.map((g) => g.shop) : null).toEqual([
      "Conad",
      "Lidl",
      "Shop X",
      "Shop Y",
      "любой",
    ]);
  });

  // cites: REQ-019/AC-005, REQ-019/AC-010
  it("keeps the items of a group in the order returned", async () => {
    const items = [entry("e1", {}, "fruits"), entry("e2", {}, "fish"), entry("e3", {}, "other")];
    const { api } = fake(200, listWith([["Lidl", items]]));
    const result = await api.getShoppingList();
    expect(result.kind === "ok" ? result.list.groups[0]?.items.map((i) => i.product.type) : null).toEqual([
      "fruits",
      "fish",
      "other",
    ]);
  });

  // cites: IF-001@2.1.0#getShoppingList
  it("maps the 404 plan_not_found to no_plan, and names the other answers", async () => {
    expect(await fake(404, { code: "shopping.plan_not_found" }).api.getShoppingList()).toEqual({ kind: "no_plan" });
    expect(await fake(401, {}).api.getShoppingList()).toEqual({ kind: "unauthorized" });
    expect(await fake(500, { code: "server.error", message: "boom" }).api.getShoppingList()).toEqual({
      kind: "failed",
      code: "server.error",
      message: "boom",
    });
    expect(await fake(200, { groups: 3 }).api.getShoppingList()).toEqual({ kind: "failed", code: null, message: null });
  });
});
