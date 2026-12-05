import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LookupView } from "./LookupView";
import type { LookupState } from "./lookupLogic";

const noop = () => undefined;

function render(state: LookupState): string {
  return renderToString(
    <LookupView
      state={state}
      onSubmitName={noop}
      onSubmitMissing={noop}
      onCancel={noop}
      onRetry={noop}
      onRestart={noop}
      onBack={noop}
    />,
  );
}

function missing(list: ("calories" | "protein" | "fat")[]): LookupState {
  return {
    name: "missing",
    typedName: "pear",
    missing: list,
    recognised: { name: "pear", shop: "любой" },
    values: {},
    errors: {},
    fault: null,
  };
}

describe("add by lookup view", () => {
  // cites: REQ-004/AC-001
  it("the form has the name field and the submit", () => {
    const html = render({ name: "form" });
    expect(html).toContain('data-testid="lookup-name"');
    expect(html).toContain('data-testid="lookup-submit"');
  });

  // cites: REQ-004/AC-001, REQ-004/AC-002
  it("the saved product shows name, shop любой, source online with data-source lookup, and its values", () => {
    const html = render({
      name: "saved",
      product: { id: "p-1", name: "pear", shop: "любой", calories: 52, protein: 0.4, fat: 0.2, source: "lookup" },
    });
    expect(html).toContain('data-testid="lookup-saved"');
    expect(html).toContain('data-testid="lookup-saved-name">pear<');
    expect(html).toContain('data-testid="lookup-saved-shop">любой<');
    expect(html).toContain('data-testid="lookup-saved-source"');
    expect(html).toContain('data-source="lookup">online<');
    expect(html).toContain('data-testid="lookup-saved-value-calories">52<');
    expect(html).toContain('data-testid="lookup-saved-value-protein">0.4<');
    expect(html).toContain('data-testid="lookup-saved-value-fat">0.2<');
  });

  // cites: REQ-004/AC-004
  it("nothing found: three prompts, a submit and a cancel", () => {
    const html = render(missing(["calories", "protein", "fat"]));
    expect(html).toContain('data-testid="lookup-missing-calories"');
    expect(html).toContain('data-testid="lookup-missing-protein"');
    expect(html).toContain('data-testid="lookup-missing-fat"');
    expect(html).toContain('data-testid="lookup-missing-submit"');
    expect(html).toContain('data-testid="lookup-missing-cancel"');
  });

  // cites: REQ-004/AC-005
  it("only protein missing: a prompt for protein and none for calories or fat", () => {
    const html = render(missing(["protein"]));
    expect(html).toContain('data-testid="lookup-missing-protein"');
    expect(html).not.toContain('data-testid="lookup-missing-calories"');
    expect(html).not.toContain('data-testid="lookup-missing-fat"');
  });

  // cites: REQ-004/AC-007, REQ-004/AC-008
  it("the duplicate message carries the code product.duplicate_name_shop", () => {
    const html = render({ name: "duplicate", message: null });
    expect(html).toContain('data-testid="lookup-duplicate"');
    expect(html).toContain('data-code="product.duplicate_name_shop"');
  });

  // cites: IF-001@1.7.0#addProductByLookup
  it("an unavailable lookup shows an error with its code and a retry", () => {
    const html = render({
      name: "error",
      fault: { code: "lookup.unavailable", message: null },
      retryName: "pear",
    });
    expect(html).toContain('data-testid="lookup-error"');
    expect(html).toContain('data-code="lookup.unavailable"');
    expect(html).toContain('data-testid="lookup-retry"');
  });
});
