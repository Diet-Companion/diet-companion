// API tests for REQ-004: add a product by online lookup (S-QA-004). The lookup provider is faked at its seam.
// The prompts and the 'online' wording on screen cannot be observed through IF-001; the client tests cover them.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { newProduct, startApi, type Api, type ApiOptions } from "./support/api.js";

const ANY = "любой";
const unique = (prefix: string): string => `${prefix} ${randomUUID().slice(0, 8)}`;

/** Starts an API with its own fake lookup, logs in, and always closes it. */
async function withApi(lookup: ApiOptions["lookup"], run: (api: Api) => Promise<void>): Promise<void> {
  const api = await startApi({ lookup });
  try {
    await api.login();
    await run(api);
  } finally {
    await api.close();
  }
}

/** The listed products whose name equals the given one, ignoring letter case and extra spaces. */
async function listByName(api: Api, name: string): Promise<unknown[]> {
  const res = await api.request("GET", "/products");
  const norm = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
  return (res.json() as Array<{ name: string }>).filter((p) => norm(p.name) === norm(name));
}

describe("add a product by online lookup", () => {
  // cites: REQ-004/AC-001, REQ-004/AC-002, IF-001@1.7.0#addProductByLookup
  it("saves the found values under the typed name with source lookup and shop любой", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, protein: 0.4, fat: 0.1 } }, async (api) => {
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name, shop: ANY, calories: 57, protein: 0.4, fat: 0.1, source: "lookup" });
      expect(await listByName(api, name)).toHaveLength(1);
    });
  });

  // cites: REQ-004/AC-004, IF-001@1.7.0#addProductByLookup
  it("asks for calories, protein and fat when nothing is found, and saves nothing", async () => {
    const name = unique("pear");
    await withApi({}, async (api) => {
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("product.values_missing");
      expect(res.json().missing).toEqual(["calories", "protein", "fat"]);
      expect(await listByName(api, name)).toHaveLength(0);
    });
  });

  // cites: REQ-004/AC-004, R-002, IF-001@1.7.0#addProductByLookup, IF-001@1.7.0#createProduct
  it("saves the typed values with source lookup and shop любой after a not-found lookup", async () => {
    const name = unique("pear");
    await withApi({}, async (api) => {
      const missing = await api.request("POST", "/products/lookup", { name });
      expect(missing.statusCode).toBe(422);
      const created = await api.request(
        "POST",
        "/products",
        newProduct({ name, shop: ANY, calories: 60, protein: 1, fat: 2, source: "lookup" }),
      );
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ name, shop: ANY, calories: 60, protein: 1, fat: 2, source: "lookup" });
      expect(await listByName(api, name)).toHaveLength(1);
    });
  });

  // cites: REQ-004/AC-005, IF-001@1.7.0#addProductByLookup
  it("asks for protein only when calories and fat are found, and returns the found values", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, fat: 0.1 } }, async (api) => {
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("product.values_missing");
      expect(res.json().missing).toEqual(["protein"]);
      expect(res.json().recognised).toEqual({ name, shop: ANY, calories: 57, fat: 0.1 });
      expect(await listByName(api, name)).toHaveLength(0);
    });
  });

  // cites: REQ-004/AC-005, R-002, IF-001@1.7.0#addProductByLookup, IF-001@1.7.0#createProduct
  it("saves the found values plus the typed protein with source lookup", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, fat: 0.1 } }, async (api) => {
      const missing = await api.request("POST", "/products/lookup", { name });
      const recognised = missing.json().recognised as Record<string, unknown>;
      const created = await api.request("POST", "/products", { ...recognised, protein: 3, source: "lookup" });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ name, shop: ANY, calories: 57, protein: 3, fat: 0.1, source: "lookup" });
      expect(await listByName(api, name)).toHaveLength(1);
    });
  });

  // cites: REQ-004/AC-006, IF-001@1.7.0#addProductByLookup
  it("does not save the product when protein is missing and no follow-up is sent", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, fat: 0.1 } }, async (api) => {
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(422);
      expect(await listByName(api, name)).toHaveLength(0);
    });
  });

  // cites: REQ-004/AC-007, R-003, IF-001@1.7.0#addProductByLookup
  it("refuses a name that matches a selectable product with shop любой, unchanged, without calling the provider", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, protein: 0.4, fat: 0.1 } }, async (api) => {
      const existing = await api.request("POST", "/products", newProduct({ name, shop: ANY }));
      expect(existing.statusCode).toBe(201);
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("product.duplicate_name_shop");
      expect(await listByName(api, name)).toEqual([existing.json()]);
      expect(api.lookupCalls).toBe(0);
    });
  });

  // cites: REQ-004/AC-008, R-003, IF-001@1.7.0#addProductByLookup
  it("refuses a name differing only in letter case and spaces, unchanged, without calling the provider", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, protein: 0.4, fat: 0.1 } }, async (api) => {
      const existing = await api.request("POST", "/products", newProduct({ name, shop: ANY }));
      expect(existing.statusCode).toBe(201);
      const res = await api.request("POST", "/products/lookup", { name: `  ${name.toUpperCase()}  ` });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("product.duplicate_name_shop");
      expect(await listByName(api, name)).toEqual([existing.json()]);
      expect(api.lookupCalls).toBe(0);
    });
  });

  // cites: REQ-004/AC-009, REQ-004/AC-002, R-003, IF-001@1.7.0#addProductByLookup
  it("saves a new product with shop любой when the same name exists in another shop", async () => {
    const name = unique("pear");
    await withApi({ [name]: { calories: 57, protein: 0.4, fat: 0.1 } }, async (api) => {
      const other = await api.request("POST", "/products", newProduct({ name, shop: "Shop A" }));
      expect(other.statusCode).toBe(201);
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name, shop: ANY, source: "lookup" });
      const listed = await listByName(api, name);
      expect(listed).toHaveLength(2);
      expect(listed).toContainEqual(other.json());
    });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("answers 502 lookup.unavailable when the provider fails, and saves nothing", async () => {
    const name = unique("pear");
    await withApi(new Error("provider down"), async (api) => {
      const res = await api.request("POST", "/products/lookup", { name });
      expect(res.statusCode).toBe(502);
      expect(res.json().code).toBe("lookup.unavailable");
      expect(await listByName(api, name)).toHaveLength(0);
    });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it.each([
    ["a missing name", {}],
    ["an empty name", { name: "" }],
    ["a blank name", { name: "   " }],
    ["a name over 200 characters", { name: "a".repeat(201) }],
    ["an extra field", { name: "pear", shop: "Shop A" }],
  ])("answers 400 request.invalid for %s, without calling the provider", async (_label, body) => {
    await withApi({}, async (api) => {
      const res = await api.request("POST", "/products/lookup", body);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
      expect(api.lookupCalls).toBe(0);
    });
  });
});
