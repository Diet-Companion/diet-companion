import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ListResult, ShoppingEntry, ShoppingList, ShoppingListApi } from "./shoppingApi";
import { loadList } from "./shoppingListLogic";
import type { ListState } from "./shoppingListLogic";
import { ShoppingListView } from "./ShoppingListView";

const noop = () => undefined;

function item(id: string, name: string, type: string | null, shop: string, over: Partial<ShoppingEntry> = {}): ShoppingEntry {
  return {
    id,
    product: { id: `p-${id}`, name, shop, type },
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

function listOf(groups: [string, ShoppingEntry[]][]): ShoppingList {
  return {
    plan_id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    ended: false,
    groups: groups.map(([shop, items], position) => ({ shop, position, items })),
  };
}

function render(state: ListState | null): string {
  return renderToString(<ShoppingListView state={state} onBack={noop} />);
}

function show(groups: [string, ShoppingEntry[]][]): string {
  return render({ kind: "ok", list: listOf(groups) });
}

function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

function inOrder(html: string, testIds: string[]): boolean {
  const at = testIds.map((id) => html.indexOf(`data-testid="${id}"`));
  return at.every((x, i) => x >= 0 && (i === 0 || x > (at[i - 1] ?? 0)));
}

function shopsOf(html: string, count: number): string[] {
  return Array.from({ length: count }, (_, k) => /data-shop="([^"]*)"/.exec(tagOf(html, `shopping-list-group-${k}`))?.[1] ?? "");
}

describe("shopping list view", () => {
  // cites: REQ-019/AC-001, REQ-019/AC-002
  it("shows one group per shop in the order returned", () => {
    const html = show([
      ["Conad", [item("e1", "B", null, "Conad")]],
      ["Eurospin", [item("e2", "C", null, "Eurospin")]],
      ["Lidl", [item("e3", "A", null, "Lidl")]],
    ]);
    expect(shopsOf(html, 3)).toEqual(["Conad", "Eurospin", "Lidl"]);
    expect(html).toContain("<h3>Conad</h3>");
    expect(html.includes('data-testid="shopping-list-group-3"')).toBe(false);
  });

  // cites: REQ-019/AC-003, REQ-019/AC-004, REQ-019/AC-009
  it("shows the groups Lidl, Shop X, Shop Y and любой in the order returned", () => {
    const html = show([
      ["Lidl", [item("e1", "A", null, "Lidl")]],
      ["Shop X", [item("e2", "B", null, "Shop X")]],
      ["Shop Y", [item("e3", "C", null, "Shop Y")]],
      ["любой", [item("e4", "D", null, "любой")]],
    ]);
    expect(shopsOf(html, 4)).toEqual(["Lidl", "Shop X", "Shop Y", "любой"]);
    expect(html).toContain("<h3>любой</h3>");
  });

  // cites: REQ-019/AC-005
  it("shows the items of a shop in the order returned: fruits, fish, other", () => {
    const html = show([
      ["Lidl", [item("e1", "A", "fruits", "Lidl"), item("e2", "B", "fish", "Lidl"), item("e3", "C", "other", "Lidl")]],
    ]);
    expect(inOrder(html, ["shopping-list-item-e1", "shopping-list-item-e2", "shopping-list-item-e3"])).toBe(true);
    expect(tagOf(html, "shopping-list-item-e2")).toContain('data-type="fish"');
  });

  // cites: REQ-019/AC-008
  it("shows a product with no type as other, after the fruits product", () => {
    const html = show([["Lidl", [item("eC", "C", "fruits", "Lidl"), item("eD", "D", null, "Lidl")]]]);
    expect(tagOf(html, "shopping-list-item-eC")).toContain('data-type="fruits"');
    expect(tagOf(html, "shopping-list-item-eD")).toContain('data-type="other"');
    expect(inOrder(html, ["shopping-list-item-eC", "shopping-list-item-eD"])).toBe(true);
  });

  // cites: REQ-019/AC-010
  it("shows Product A before Product B within the fruits of a shop", () => {
    const html = show([["Lidl", [item("e1", "Product A", "fruits", "Lidl"), item("e2", "Product B", "fruits", "Lidl")]]]);
    expect(html.indexOf("Product A")).toBeGreaterThan(0);
    expect(html.indexOf("Product A")).toBeLessThan(html.indexOf("Product B"));
  });

  // cites: REQ-019/AC-010
  it("does no sorting of its own: a reversed returned order is shown reversed", () => {
    const html = show([
      ["Lidl", [item("e2", "Product B", "fruits", "Lidl"), item("e1", "Product A", "fruits", "Lidl")]],
      ["Conad", [item("e3", "C", null, "Conad")]],
    ]);
    expect(inOrder(html, ["shopping-list-item-e2", "shopping-list-item-e1"])).toBe(true);
    expect(shopsOf(html, 2)).toEqual(["Lidl", "Conad"]);
  });

  // cites: REQ-019/AC-007
  it("names each alternative in its own group, with the other one's shop", () => {
    const a = item("eA", "A", null, "Lidl", { alternative: { entry_id: "eB", product_id: "p-eB", name: "B", shop: "Conad" } });
    const b = item("eB", "B", null, "Conad", { alternative: { entry_id: "eA", product_id: "p-eA", name: "A", shop: "Lidl" } });
    const html = show([
      ["Lidl", [a]],
      ["Conad", [b]],
    ]);
    const second = html.indexOf('data-testid="shopping-list-group-1"');
    const first = html.slice(0, second);
    expect(first).toContain('data-testid="shopping-list-item-eA"');
    expect(first).toContain("alternative to B (Conad)");
    expect(html.slice(second)).toContain('data-testid="shopping-list-alt-eB"');
    expect(html.slice(second)).toContain("alternative to A (Lidl)");
  });

  // cites: REQ-019/AC-001
  it("shows the amount and the returned status of an item", () => {
    const html = show([["Lidl", [item("e1", "A", null, "Lidl", { status: "bought", mark: "bought" })]]]);
    expect(tagOf(html, "shopping-list-item-status-e1")).toContain('data-status="bought"');
    expect(html).toContain("100 g");
  });

  // cites: IF-001@2.1.0#getShoppingList
  it("says there is no plan and offers the way back", () => {
    const html = render({ kind: "no_plan" });
    expect(html).toContain('data-testid="shopping-list-screen"');
    expect(html).toContain('data-testid="shopping-list-empty"');
    expect(html).toContain('data-testid="shopping-list-back"');
    expect(html.includes('data-testid="shopping-list-group-0"')).toBe(false);
  });
});

function fakeList(result: ListResult): ShoppingListApi {
  return { getShoppingList: async () => result };
}

describe("shopping list logic", () => {
  // cites: IF-001@2.1.0#getShoppingList
  it("shows the list as returned, and maps the other answers", async () => {
    const list = listOf([["Lidl", [item("e1", "A", null, "Lidl")]]]);
    expect(await loadList(fakeList({ kind: "ok", list }))).toEqual({ kind: "state", state: { kind: "ok", list } });
    expect(await loadList(fakeList({ kind: "no_plan" }))).toEqual({ kind: "state", state: { kind: "no_plan" } });
    expect(await loadList(fakeList({ kind: "unauthorized" }))).toEqual({ kind: "unauthorized" });
    const failed = await loadList(fakeList({ kind: "failed", code: "server.error", message: null }));
    expect(failed).toEqual({ kind: "state", state: { kind: "error", code: "server.error" } });
  });
});
