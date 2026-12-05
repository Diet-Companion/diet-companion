import { describe, expect, it } from "vitest";
import type { LookupResult, NewProduct, Product, ProductResult } from "./api";
import { cancelLookup, runCreate, runLookup, type LookupApi, type MissingState } from "./lookupLogic";

function fakeApi(lookups: LookupResult[], creates: ProductResult[] = []) {
  const lookupCalls: string[] = [];
  const createCalls: NewProduct[] = [];
  const api: LookupApi = {
    async addProductByLookup(name) {
      lookupCalls.push(name);
      return lookups.shift() ?? { kind: "error", code: "test.exhausted", message: null };
    },
    async createProduct(product) {
      createCalls.push(product);
      return creates.shift() ?? { kind: "failed", message: null };
    },
  };
  return { api, lookupCalls, createCalls };
}

function saved(over: Partial<Product> = {}): Product {
  return { id: "p-1", name: "pear", shop: "любой", calories: 52, protein: 0.4, fat: 0.2, source: "lookup", ...over };
}

async function missingState(
  missing: ("calories" | "protein" | "fat")[],
  recognised: Record<string, unknown>,
): Promise<{ state: MissingState; f: ReturnType<typeof fakeApi> }> {
  const f = fakeApi([{ kind: "values_missing", missing, recognised: recognised as never }]);
  const state = await runLookup(f.api, "pear");
  if (state.name !== "missing") throw new Error(`expected the missing state, got ${state.name}`);
  return { state, f };
}

describe("lookup flow", () => {
  // cites: REQ-004/AC-001, IF-001@1.7.0#addProductByLookup
  it("all values found: one lookup call, the saved product shown, no review and no createProduct call", async () => {
    const f = fakeApi([{ kind: "saved", product: saved() }]);
    const state = await runLookup(f.api, "pear");
    expect(state).toEqual({ name: "saved", product: saved() });
    expect(f.lookupCalls).toEqual(["pear"]);
    expect(f.createCalls).toEqual([]);
  });

  // cites: REQ-004/AC-004, REQ-004/AC-002, IF-001@1.7.0#createProduct
  it("nothing found: asks for calories, protein and fat, then saves with shop любой and source lookup", async () => {
    const { state, f } = await missingState(["calories", "protein", "fat"], { name: "pear", shop: "любой" });
    expect(state.missing).toEqual(["calories", "protein", "fat"]);
    f.api.createProduct = async (p) => {
      f.createCalls.push(p);
      return { kind: "saved", product: saved({ calories: 52, protein: 0.4, fat: 0.2 }) };
    };
    const next = await runCreate(f.api, state, { calories: "52", protein: "0,4", fat: "0.2" });
    expect(f.createCalls).toEqual([
      { name: "pear", shop: "любой", calories: 52, protein: 0.4, fat: 0.2, source: "lookup" },
    ]);
    expect(next.name).toBe("saved");
  });

  // cites: REQ-004/AC-005, IF-001@1.7.0#createProduct
  it("only protein missing: one prompt; the save sends the found and the typed values", async () => {
    const { state, f } = await missingState(["protein"], { name: "pear", shop: "любой", calories: 52, fat: 0.2 });
    expect(state.missing).toEqual(["protein"]);
    f.api.createProduct = async (p) => {
      f.createCalls.push(p);
      return { kind: "saved", product: saved() };
    };
    await runCreate(f.api, state, { protein: "0.4" });
    expect(f.createCalls).toEqual([
      { name: "pear", shop: "любой", calories: 52, protein: 0.4, fat: 0.2, source: "lookup" },
    ]);
  });

  // cites: REQ-004/AC-006
  it("cancel calls nothing and returns to the form; an empty protein is not sent", async () => {
    const { state, f } = await missingState(["protein"], { name: "pear", shop: "любой", calories: 52, fat: 0.2 });
    expect(cancelLookup()).toEqual({ name: "form" });
    const next = await runCreate(f.api, state, { protein: "  " });
    expect(next.name).toBe("missing");
    expect(f.createCalls).toEqual([]);
    expect(f.lookupCalls).toEqual(["pear"]);
  });

  // cites: REQ-004/AC-004, IF-001@1.7.0#createProduct
  it("a refusal from createProduct keeps the prompt with its error code; a duplicate that appeared meanwhile shows the duplicate message", async () => {
    const { state, f } = await missingState(["protein"], { name: "pear", shop: "любой", calories: 52, fat: 0.2 });
    f.api.createProduct = async () => ({ kind: "value_invalid", invalid: ["protein"], message: null });
    const refused = await runCreate(f.api, state, { protein: "5" });
    expect(refused.name).toBe("missing");
    if (refused.name === "missing") {
      expect(refused.fault?.code).toBe("product.value_invalid");
      expect(refused.values).toEqual({ protein: "5" });
    }
    f.api.createProduct = async () => ({ kind: "duplicate", message: null });
    expect((await runCreate(f.api, state, { protein: "5" })).name).toBe("duplicate");
  });

  // cites: REQ-004/AC-007, IF-001@1.7.0#addProductByLookup
  it("a duplicate is shown as the duplicate message and nothing is saved", async () => {
    const f = fakeApi([{ kind: "duplicate", message: null }]);
    const state = await runLookup(f.api, "pear");
    expect(state).toEqual({ name: "duplicate", message: null });
    expect(f.createCalls).toEqual([]);
  });

  // cites: REQ-004/AC-008, IF-001@1.7.0#addProductByLookup
  it("a duplicate that differs only in letter case and spaces is shown as the duplicate message", async () => {
    const f = fakeApi([{ kind: "duplicate", message: null }]);
    const state = await runLookup(f.api, " PEAR ");
    expect(state.name).toBe("duplicate");
    expect(f.lookupCalls).toEqual([" PEAR "]);
    expect(f.createCalls).toEqual([]);
  });

  // cites: REQ-004/AC-009, REQ-004/AC-002
  it("the same name in another shop saves with shop любой", async () => {
    const f = fakeApi([{ kind: "saved", product: saved({ shop: "любой" }) }]);
    const state = await runLookup(f.api, "pear");
    expect(state.name).toBe("saved");
    if (state.name === "saved") {
      expect(state.product.shop).toBe("любой");
      expect(state.product.source).toBe("lookup");
    }
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("lookup unavailable shows an error with its code, and a retry calls the lookup again with the same name", async () => {
    const f = fakeApi([
      { kind: "error", code: "lookup.unavailable", message: null },
      { kind: "saved", product: saved() },
    ]);
    const first = await runLookup(f.api, "pear");
    expect(first).toEqual({
      name: "error",
      fault: { code: "lookup.unavailable", message: null },
      retryName: "pear",
    });
    const second = await runLookup(f.api, "pear");
    expect(second.name).toBe("saved");
    expect(f.lookupCalls).toEqual(["pear", "pear"]);
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("an unauthorized answer is passed on so the app can show the login", async () => {
    const f = fakeApi([{ kind: "unauthorized" }]);
    expect((await runLookup(f.api, "pear")).name).toBe("unauthorized");
  });
});
