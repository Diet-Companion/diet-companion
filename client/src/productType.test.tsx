import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScreenView } from "./App";
import { createApi, type FetchLike, type Product } from "./api";
import { SAVED_TEXT, buildPatch, editOutcome, productToValues } from "./edit";
import { buildManualProduct, screenAfterManual, type ManualValues, type Screen } from "./flow";

const noop = () => undefined;
const runId = () => "run-1";

function render(screen: Screen): string {
  return renderToString(
    <ScreenView screen={screen} onLogin={noop} onLogout={noop} onPhoto={noop} onCreate={noop} onAddAnother={noop} />,
  );
}

const FILLED: ManualValues = { name: "Product A", shop: "Shop A", calories: "100", protein: "5", fat: "3" };

const P: Product = {
  id: "p-1",
  name: "Product A",
  shop: "Shop A",
  calories: 100,
  protein: 5,
  fat: 3,
  source: "manual",
};

// A fake fetch that answers every call with one status and body, and records each JSON body sent.
function replying(status: number, body: unknown): { fetchFn: FetchLike; sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const fetchFn: FetchLike = async (_input, init) => {
    const raw = init?.body;
    sent.push(typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : {});
    return new Response(JSON.stringify(body), { status });
  };
  return { fetchFn, sent };
}

function optionTags(html: string): string[] {
  return html.match(/<option[^>]*>/g) ?? [];
}

function valueOf(tag: string): string {
  return /value="([^"]*)"/.exec(tag)?.[1] ?? "";
}

function selectedValues(html: string): string[] {
  return optionTags(html)
    .filter((tag) => /selected/.test(tag))
    .map(valueOf);
}

const MANUAL_SCREEN: Screen = { name: "manual", values: {}, errors: {}, notice: null };

describe("product type on the product forms", () => {
  // cites: REQ-002/AC-020, REQ-002/AC-021, REQ-002/AC-022
  it("offers the empty choice first, then the six types in order, on the add form", () => {
    const html = render(MANUAL_SCREEN);
    expect(html).toContain('data-testid="product-type"');
    expect(optionTags(html).map(valueOf)).toEqual(["", "fruits", "vegetable", "meat", "fish", "bread", "other"]);
  });

  // cites: REQ-002/AC-020, REQ-002/AC-021, REQ-002/AC-022
  it("offers the same choices on the edit form", () => {
    const html = render({ name: "edit", product: P, values: productToValues(P), errors: {}, notice: null });
    expect(html).toContain('data-testid="product-type"');
    expect(optionTags(html).map(valueOf)).toEqual(["", "fruits", "vegetable", "meat", "fish", "bread", "other"]);
  });

  // cites: REQ-002/AC-020, REQ-019/AC-006
  it("creating with fish sends type fish and the saved product has it", async () => {
    const built = buildManualProduct({ ...FILLED, type: "fish" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { fetchFn, sent } = replying(201, { ...P, type: "fish" });
    const result = await createApi(fetchFn, runId).createProduct(built.product);
    expect(sent[0]?.type).toBe("fish");
    expect(result.kind === "saved" && result.product.type).toBe("fish");
  });

  // cites: REQ-002/AC-021
  it("creating with the empty choice sends no type", async () => {
    const built = buildManualProduct({ ...FILLED, type: "" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect("type" in built.product).toBe(false);
    const { fetchFn, sent } = replying(201, { ...P, type: null });
    const result = await createApi(fetchFn, runId).createProduct(built.product);
    expect(sent[0] !== undefined && "type" in sent[0]).toBe(false);
    expect(result.kind === "saved" && result.product.type).toBe(null);
  });

  // cites: REQ-002/AC-022
  it("a 400 product.type_invalid shows product-type-error with its code and keeps the typed values", async () => {
    const built = buildManualProduct({ ...FILLED, type: "snacks" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { fetchFn } = replying(400, {
      code: "product.type_invalid",
      message: "Type not accepted",
      allowed: ["fruits", "vegetable", "meat", "fish", "bread", "other"],
    });
    const result = await createApi(fetchFn, runId).createProduct(built.product);
    expect(result.kind).toBe("type_invalid");
    const screen = screenAfterManual(result, { ...FILLED, type: "snacks" });
    expect(screen.name).toBe("manual");
    const html = render(screen);
    expect(html).toContain('data-testid="product-type-error"');
    expect(html).toContain('data-code="product.type_invalid"');
    expect(html).toContain('value="Product A"');
    expect(html).toContain('value="Shop A"');
  });

  // cites: REQ-002/AC-022
  it("a refused type on edit keeps the edit form with product-type-error", async () => {
    const { fetchFn } = replying(400, { code: "product.type_invalid", allowed: ["fruits"] });
    const result = await createApi(fetchFn, runId).editProduct("p-1", { type: "snacks" });
    expect(result.kind).toBe("type_invalid");
    const values = { ...productToValues(P), name: "Typed name", type: "snacks" };
    const outcome = editOutcome(result, values, P);
    expect(outcome.kind).toBe("screen");
    if (outcome.kind !== "screen") return;
    expect(outcome.screen.name).toBe("edit");
    const html = render(outcome.screen);
    expect(html).toContain('data-testid="product-type-error"');
    expect(html).toContain('data-code="product.type_invalid"');
    expect(html).toContain('value="Typed name"');
  });

  // cites: IF-001@2.1.0#editProduct
  it("the edit form starts at the product's current type, or at the empty choice", () => {
    const withType = render({
      name: "edit",
      product: { ...P, type: "fish" },
      values: productToValues({ ...P, type: "fish" }),
      errors: {},
      notice: null,
    });
    expect(selectedValues(withType)).toEqual(["fish"]);
    const withoutType = render({ name: "edit", product: P, values: productToValues(P), errors: {}, notice: null });
    expect(selectedValues(withoutType)).toEqual([""]);
  });

  // cites: IF-001@2.1.0#editProduct
  it("choosing the empty option on edit sends type null, and an unchanged type sends nothing", () => {
    const fish: Product = { ...P, type: "fish" };
    const cleared = buildPatch(fish, { ...productToValues(fish), type: "" });
    expect(cleared).toEqual({ ok: true, patch: { type: null } });
    const unchanged = buildPatch(fish, productToValues(fish));
    expect(unchanged).toEqual({ ok: true, patch: {} });
    const set = buildPatch(P, { ...productToValues(P), type: "meat" });
    expect(set).toEqual({ ok: true, patch: { type: "meat" } });
  });

  // cites: IF-001@2.1.0#editProduct
  it("a type-only edit is an in-place save with no new-version notice", async () => {
    const edited: Product = { ...P, type: "meat" };
    const { fetchFn, sent } = replying(200, { product: edited, versioned: false });
    const result = await createApi(fetchFn, runId).editProduct("p-1", { type: "meat" });
    expect(sent[0]).toEqual({ type: "meat" });
    expect(result).toEqual({ kind: "ok", product: edited, versioned: false });
    const outcome = editOutcome(result, productToValues(edited), P);
    expect(outcome.kind === "screen" && outcome.screen.name === "product" && outcome.screen.notice).toBe(SAVED_TEXT);
  });

  // cites: IF-001@2.1.0#listProducts
  it("reads type as a string, null when empty, and absent when the answer has none", async () => {
    const body = [{ ...P, type: "fish" }, { ...P, id: "p-2", type: null }, { ...P, id: "p-3" }];
    const { fetchFn } = replying(200, body);
    const result = await createApi(fetchFn, runId).listProducts("selectable");
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.products.map((p) => p.type)).toEqual(["fish", null, undefined]);
  });
});
