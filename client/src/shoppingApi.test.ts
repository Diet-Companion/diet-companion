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

const TOTALS = [
  { nutrient: "calories", unit: "kcal", total: 0, minimum: 14000, maximum: 16800, status: "yellow", signed_number: "-14000" },
  { nutrient: "protein", unit: "g", total: 600, minimum: 700, maximum: 980, status: "yellow", signed_number: "-100" },
  { nutrient: "fat", unit: "g", total: 0, minimum: null, maximum: null, status: "no_range", signed_number: null },
];

const MEAL_TARGET = { meal: "dinner", nutrient: "protein", share: 30, minimum: 210, maximum: 294, unit: "g" };

function entryBody(id: string, name: string, grams: number | null, pieces: number | null, weight: number) {
  return {
    id,
    position: 0,
    product: { id: `p-${id}`, name, shop: "Lidl", type: "meat", calories: 100, protein: 20, fat: 5, source: "manual" },
    grams,
    pieces,
    weight_grams: weight,
    mark: null,
    status: "unmarked",
    alternative: null,
    counts_towards_targets: true,
  };
}

function planBody(entries: unknown[]) {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries,
    totals: TOTALS,
    meal_targets: [MEAL_TARGET],
  };
}

describe("shopping api", () => {
  // cites: IF-001@2.1.0#getShoppingPlan, REQ-018/AC-005
  it("reads the plan with its entries in the order returned", async () => {
    const body = planBody([entryBody("e2", "B", 1000, null, 1000), entryBody("e1", "A", 700, null, 700)]);
    const { api, calls } = fake(200, body);
    const result = await api.getShoppingPlan();
    expect(calls[0]?.url).toBe("/shopping/plan");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.plan.entries.map((e) => e.id)).toEqual(["e2", "e1"]);
    expect(result.plan.entries[0]?.weight_grams).toBe(1000);
    expect(result.plan.entries[0]?.product).toEqual({ id: "p-e2", name: "B", shop: "Lidl", type: "meat" });
    expect(result.plan.starts_on).toBe("2026-12-12");
    expect(result.plan.ends_on).toBe("2026-12-18");
    expect(result.plan.totals).toEqual(TOTALS);
    expect(result.plan.meal_targets).toEqual([MEAL_TARGET]);
  });

  // cites: IF-001@2.1.0#getShoppingPlan, REQ-018/AC-030
  it("keeps the pieces of an entry counted by the piece", async () => {
    const { api } = fake(200, planBody([entryBody("e1", "E", null, 7, 350)]));
    const result = await api.getShoppingPlan();
    expect(result.kind === "ok" ? result.plan.entries[0] : null).toMatchObject({ grams: null, pieces: 7, weight_grams: 350 });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("maps 404 shopping.plan_not_found to no plan", async () => {
    const { api } = fake(404, { code: "shopping.plan_not_found", message: "x" });
    expect(await api.getShoppingPlan()).toEqual({ kind: "no_plan" });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("answers unauthorized on 401", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.getShoppingPlan()).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("answers failed with the code for any other refusal", async () => {
    const { api } = fake(500, { code: "server.error", message: "boom" });
    expect(await api.getShoppingPlan()).toEqual({ kind: "failed", code: "server.error", message: "boom" });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("answers failed when the body is not a plan", async () => {
    const { api } = fake(200, { id: "plan-1" });
    expect(await api.getShoppingPlan()).toEqual({ kind: "failed", code: null, message: null });
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("answers failed when the request cannot be sent", async () => {
    const api = createShoppingApi(
      async () => {
        throw new Error("offline");
      },
      () => "run-1",
    );
    expect(await api.getShoppingPlan()).toEqual({ kind: "failed", code: null, message: null });
  });

  // cites: IF-001@2.1.0#startShoppingPlan, REQ-018/AC-002
  it("starts a plan with a POST that sends no body and reads the suggested entries", async () => {
    const body = planBody([entryBody("e1", "A", 700, null, 700), entryBody("e2", "B", 1000, null, 1000)]);
    const { api, calls } = fake(201, body);
    const result = await api.startShoppingPlan();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/shopping/plan");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(result.kind === "ok" ? result.plan.entries.map((e) => e.product.name) : null).toEqual(["A", "B"]);
  });

  // cites: IF-001@2.1.0#startShoppingPlan, REQ-018/AC-004
  it("reads a started plan with an empty list", async () => {
    const { api } = fake(201, planBody([]));
    const result = await api.startShoppingPlan();
    expect(result.kind === "ok" ? result.plan.entries : null).toEqual([]);
  });

  // cites: IF-001@2.1.0#startShoppingPlan
  it("answers unauthorized on 401 when starting", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.startShoppingPlan()).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.1.0#startShoppingPlan
  it("answers failed with the code when starting is refused", async () => {
    const { api } = fake(400, { code: "request.invalid", message: "x" });
    expect(await api.startShoppingPlan()).toEqual({ kind: "failed", code: "request.invalid", message: "x" });
  });
});
