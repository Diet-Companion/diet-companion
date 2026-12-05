import { describe, expect, it } from "vitest";
import { createApi, type FetchLike } from "./api";

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeFetch(status: number, body?: unknown) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fn, calls };
}

const runId = () => "run-test";

const product = { id: "p-1", name: "pear", shop: "любой", calories: 52, protein: 0.4, fat: 0.2, source: "lookup" };

describe("addProductByLookup", () => {
  // cites: IF-001@1.7.0#addProductByLookup
  it("posts only the name as JSON to /products/lookup with the run id", async () => {
    const f = fakeFetch(201, product);
    await createApi(f.fn, runId).addProductByLookup("pear");
    expect(f.calls[0]?.url).toBe("/products/lookup");
    expect(f.calls[0]?.init?.method).toBe("POST");
    expect(f.calls[0]?.init?.body).toBe(JSON.stringify({ name: "pear" }));
    expect(f.calls[0]?.init?.headers).toMatchObject({ "X-Run-Id": "run-test" });
  });

  // cites: REQ-004/AC-001, IF-001@1.7.0#addProductByLookup
  it("maps 201 to the saved product", async () => {
    const f = fakeFetch(201, product);
    expect(await createApi(f.fn, runId).addProductByLookup("pear")).toEqual({ kind: "saved", product });
  });

  // cites: REQ-004/AC-007, IF-001@1.7.0#addProductByLookup
  it("maps 409 product.duplicate_name_shop to a duplicate result", async () => {
    const f = fakeFetch(409, { code: "product.duplicate_name_shop", message: "exists" });
    expect(await createApi(f.fn, runId).addProductByLookup("pear")).toEqual({ kind: "duplicate", message: "exists" });
  });

  // cites: REQ-004/AC-005, IF-001@1.7.0#addProductByLookup
  it("maps 422 to the missing nutrients and the values found", async () => {
    const f = fakeFetch(422, {
      code: "product.values_missing",
      message: "missing",
      missing: ["protein"],
      recognised: { name: "pear", shop: "любой", calories: 52, fat: 0.2 },
    });
    expect(await createApi(f.fn, runId).addProductByLookup("pear")).toEqual({
      kind: "values_missing",
      missing: ["protein"],
      recognised: { name: "pear", shop: "любой", calories: 52, fat: 0.2 },
    });
  });

  // cites: REQ-004/AC-004, IF-001@1.7.0#addProductByLookup
  it("maps 422 with nothing found to all three nutrients", async () => {
    const f = fakeFetch(422, {
      code: "product.values_missing",
      message: "missing",
      missing: ["calories", "protein", "fat"],
      recognised: { name: "pear", shop: "любой" },
    });
    const result = await createApi(f.fn, runId).addProductByLookup("pear");
    expect(result).toMatchObject({ kind: "values_missing", missing: ["calories", "protein", "fat"] });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("maps 502 lookup.unavailable to an error result carrying its code", async () => {
    const f = fakeFetch(502, { code: "lookup.unavailable", message: "down" });
    expect(await createApi(f.fn, runId).addProductByLookup("pear")).toEqual({
      kind: "error",
      code: "lookup.unavailable",
      message: "down",
    });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("maps any other error to an error result carrying its code", async () => {
    const f = fakeFetch(400, { code: "request.invalid", message: "bad" });
    expect(await createApi(f.fn, runId).addProductByLookup("")).toEqual({
      kind: "error",
      code: "request.invalid",
      message: "bad",
    });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("maps 401 to unauthorized", async () => {
    const f = fakeFetch(401, { code: "auth.required", message: "no" });
    expect(await createApi(f.fn, runId).addProductByLookup("pear")).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("maps a network failure to an error result", async () => {
    const fn: FetchLike = async () => {
      throw new TypeError("offline");
    };
    expect(await createApi(fn, runId).addProductByLookup("pear")).toEqual({
      kind: "error",
      code: "request.failed",
      message: null,
    });
  });
});
