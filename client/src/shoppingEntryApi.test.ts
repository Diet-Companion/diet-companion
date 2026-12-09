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

function planBody(names: string[]) {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries: names.map((name, i) => ({
      id: `e${i}`,
      product: { id: `p${i}`, name, shop: "Lidl", type: null },
      grams: 500,
      pieces: null,
      weight_grams: 500,
    })),
    totals: [],
    meal_targets: [],
  };
}

describe("shopping entry api", () => {
  // cites: REQ-018/AC-006, IF-001@2.1.0#addShoppingEntry
  it("adds a product with grams and returns the full plan", async () => {
    const { api, calls } = fake(201, planBody(["C"]));
    const result = await api.addShoppingEntry({ product_id: "p-c", grams: 500 });
    expect(calls[0]?.url).toBe("/shopping/plan/entries");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({ "X-Run-Id": "run-1", "Content-Type": "application/json" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ product_id: "p-c", grams: 500 });
    expect(result.kind === "ok" ? result.plan.entries.map((e) => e.product.name) : null).toEqual(["C"]);
  });

  // cites: REQ-018/AC-006, IF-001@2.1.0#addShoppingEntry
  it("adds a product with pieces", async () => {
    const { api, calls } = fake(201, planBody(["E"]));
    await api.addShoppingEntry({ product_id: "p-e", pieces: 7 });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ product_id: "p-e", pieces: 7 });
  });

  // cites: REQ-018/AC-008, IF-001@2.1.0#changeShoppingEntry
  it("changes the amount of an entry with a PATCH and returns the plan", async () => {
    const { api, calls } = fake(200, planBody(["A"]));
    const result = await api.changeShoppingEntry("e0", { grams: 600 });
    expect(calls[0]?.url).toBe("/shopping/plan/entries/e0");
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ grams: 600 });
    expect(result.kind).toBe("ok");
  });

  // cites: REQ-018/AC-007, IF-001@2.1.0#removeShoppingEntry
  it("removes an entry with a DELETE and no body", async () => {
    const { api, calls } = fake(200, planBody([]));
    const result = await api.removeShoppingEntry("e0");
    expect(calls[0]?.url).toBe("/shopping/plan/entries/e0");
    expect(calls[0]?.init?.method).toBe("DELETE");
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(result.kind === "ok" ? result.plan.entries : null).toEqual([]);
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("maps 400 shopping.entry_invalid to invalid with its reasons", async () => {
    const body = { code: "shopping.entry_invalid", message: "no", reasons: ["product_already_on_plan", "amount_invalid"] };
    const { api } = fake(400, body);
    expect(await api.addShoppingEntry({ product_id: "p1", grams: 5 })).toEqual({
      kind: "invalid",
      reasons: ["product_already_on_plan", "amount_invalid"],
      message: "no",
    });
  });

  // cites: IF-001@2.1.0#changeShoppingEntry
  it("maps 404 shopping.entry_not_found and shopping.plan_not_found", async () => {
    const gone = fake(404, { code: "shopping.entry_not_found", message: "x" });
    expect(await gone.api.removeShoppingEntry("e9")).toEqual({ kind: "entry_not_found", message: "x" });
    const none = fake(404, { code: "shopping.plan_not_found", message: "y" });
    expect(await none.api.addShoppingEntry({ product_id: "p1", grams: 5 })).toEqual({ kind: "no_plan", message: "y" });
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("answers unauthorized on 401 and failed when the network fails", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.removeShoppingEntry("e0")).toEqual({ kind: "unauthorized" });
    const offline = createShoppingApi(
      async () => {
        throw new Error("offline");
      },
      () => "run-1",
    );
    expect(await offline.removeShoppingEntry("e0")).toEqual({ kind: "failed", code: null, message: null });
  });

  // cites: REQ-020/AC-013, R-006
  it("lists only the selectable products, so a soft-deleted or replaced one cannot be chosen", async () => {
    const { api, calls } = fake(200, [
      { id: "p1", name: "Oats", shop: "Lidl", selectable: true },
      { id: "p2", name: "Old", shop: "Lidl", deleted: true, selectable: false },
      { id: "p3", name: "Replaced", shop: "Lidl", selectable: false },
      { id: "p4", name: "Egg", shop: "Conad", counted_by_piece: true, piece_weight: 50 },
    ]);
    const result = await api.listSelectableProducts();
    expect(calls[0]?.url).toBe("/products");
    expect(result).toEqual({
      kind: "ok",
      products: [
        { id: "p1", name: "Oats", shop: "Lidl", by_piece: false },
        { id: "p4", name: "Egg", shop: "Conad", by_piece: true },
      ],
    });
  });
});
