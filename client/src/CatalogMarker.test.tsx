import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScreenView } from "./App";
import { createApi, type Product } from "./api";
import type { Screen } from "./flow";

const noop = () => undefined;

function render(screen: Screen): string {
  return renderToString(
    <ScreenView screen={screen} onLogin={noop} onLogout={noop} onPhoto={noop} onCreate={noop} onAddAnother={noop} />,
  );
}

// Made-up products.
const ADDED: Product = {
  id: "p-1",
  name: "Corn flakes",
  shop: "Shop Alpha",
  calories: 370,
  protein: 7,
  fat: 1,
  source: "lookup",
  by_assistant: true,
};
const OTHER: Product = { id: "p-2", name: "Product A", shop: "Shop A", calories: 120, protein: 5, fat: 3, source: "manual" };

describe("the assistant marker on the catalog screen", () => {
  // cites: REQ-031/AC-017
  it("shows 'added by assistant' on 'Corn flakes' when by_assistant is true", () => {
    const html = render({ name: "catalog", view: "selectable", products: [ADDED], filter: "", notice: null });
    expect(html).toContain("Corn flakes");
    expect(html).toContain('data-testid="assistant-mark-p-1"');
    expect(html).toContain("added by assistant");
  });

  // cites: REQ-031/AC-017
  it("shows no marker on a product whose by_assistant is false or absent", () => {
    const html = render({
      name: "catalog",
      view: "selectable",
      products: [OTHER, { ...OTHER, id: "p-3", name: "Product B", by_assistant: false }],
      filter: "",
      notice: null,
    });
    expect(html).toContain('data-testid="open-p-2"');
    expect(html).not.toContain("added by assistant");
    expect(html).not.toContain("assistant-mark");
  });

  // cites: REQ-031/AC-017
  it("keeps by_assistant from the catalog read", async () => {
    const body = [
      { ...ADDED, sodium: 0, counted_by_piece: false, deleted: false, selectable: true },
      { ...OTHER, by_assistant: false },
    ];
    const fetchFn = async () => new Response(JSON.stringify(body), { status: 200 });
    const result = await createApi(fetchFn, () => "run-1").listProducts("selectable");
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.products.map((p) => p.by_assistant)).toEqual([true, false]);
  });
});
