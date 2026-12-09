import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NutrientResult } from "./planApi";
import type { ShoppingChoice, ShoppingPlan } from "./shoppingApi";
import { EMPTY_ADD, type PlanState } from "./shoppingPlanLogic";
import { ShoppingPlanView, type ShoppingEditProps } from "./ShoppingPlanView";

const noop = () => undefined;

const TOTALS: NutrientResult[] = [
  { nutrient: "protein", unit: "g", total: 600, minimum: 700, maximum: 980, status: "yellow", signed_number: "-100" },
];

interface Row {
  id: string;
  name: string;
  weight: number;
  pieces?: number;
  type?: string | null;
}

function planOf(rows: Row[], over: Partial<ShoppingPlan> = {}): ShoppingPlan {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries: rows.map((r) => ({
      id: r.id,
      product: { id: `p-${r.id}`, name: r.name, shop: "Lidl", type: r.type ?? null },
      grams: r.pieces === undefined ? r.weight : null,
      pieces: r.pieces ?? null,
      weight_grams: r.weight,
    })),
    totals: TOTALS,
    meal_targets: [],
    ...over,
  };
}

const CHOICES: ShoppingChoice[] = [
  { id: "p-oats", name: "Oats", shop: "Lidl", by_piece: false },
  { id: "p-egg", name: "Egg", shop: "Conad", by_piece: true },
];

function editProps(over: Partial<ShoppingEditProps> = {}): ShoppingEditProps {
  return {
    choices: CHOICES,
    add: EMPTY_ADD,
    editing: null,
    onSelect: noop,
    onAddAmount: noop,
    onAdd: noop,
    onEdit: noop,
    onEditAmount: noop,
    onSave: noop,
    onRemove: noop,
    ...over,
  };
}

function stateOf(plan: ShoppingPlan | null, over: Partial<PlanState> = {}): PlanState {
  return { known: true, plan, confirming: false, error: null, ...over };
}

function render(state: PlanState, edit: ShoppingEditProps = editProps()): string {
  const props = { state, busy: false, onStart: noop, onConfirm: noop, onCancel: noop, onRetry: noop, onBack: noop };
  return renderToString(<ShoppingPlanView {...props} edit={edit} />);
}

function rowsOf(html: string): string[] {
  return html.split('data-testid="shopping-entry-row-').slice(1).map((s) => s.slice(0, s.indexOf('"')));
}

describe("shopping plan editing view", () => {
  // cites: REQ-020/AC-013, R-006
  it("lists the selectable products it is given in the selector and nothing else", () => {
    const html = render(stateOf(planOf([])));
    expect(html).toContain('data-testid="shopping-entry-select"');
    expect(html).toContain('<option value="p-oats">Oats (Lidl)</option>');
    expect(html).toContain('<option value="p-egg">Egg (Conad)</option>');
    expect(html.split("<option").length - 1).toBe(3);
    expect(html).not.toContain("Old product");
  });

  // cites: REQ-018/AC-006
  it("asks for grams by default and for pieces for a product with a piece weight", () => {
    const grams = render(stateOf(planOf([])), editProps({ add: { productId: "p-oats", amount: "500" } }));
    expect(grams).toContain('data-testid="shopping-entry-grams"');
    expect(grams).toContain('value="500"');
    expect(grams).toContain('data-testid="shopping-entry-add"');
    const pieces = render(stateOf(planOf([])), editProps({ add: { productId: "p-egg", amount: "7" } }));
    expect(pieces).toContain('data-testid="shopping-entry-pieces"');
    expect(pieces).not.toContain('data-testid="shopping-entry-grams"');
  });

  // cites: REQ-018/AC-008, REQ-018/AC-007
  it("offers change and remove on every entry, and save with the amount while editing", () => {
    const state = stateOf(planOf([{ id: "e1", name: "A", weight: 400 }, { id: "e2", name: "E", weight: 350, pieces: 7 }]));
    const closed = render(state);
    for (const id of ["e1", "e2"]) {
      expect(closed).toContain(`data-testid="shopping-entry-edit-${id}"`);
      expect(closed).toContain(`data-testid="shopping-entry-remove-${id}"`);
    }
    expect(closed).not.toContain("shopping-entry-save-");
    const open = render(state, editProps({ editing: { entryId: "e2", amount: "7" } }));
    expect(open).toContain('data-testid="shopping-entry-save-e2"');
    expect(open).toContain('aria-label="Pieces"');
    expect(open).toContain('value="7"');
    expect(open).not.toContain("shopping-entry-save-e1");
  });

  // cites: IF-001@2.1.0#addShoppingEntry
  it("shows a refusal with its code, reasons and messages, and keeps the typed values", () => {
    const error = { code: "shopping.entry_invalid", message: null, reasons: ["product_already_on_plan", "amount_invalid"] };
    const html = render(stateOf(planOf([]), { error }), editProps({ add: { productId: "p-oats", amount: "12x" } }));
    expect(html).toContain('data-testid="shopping-error"');
    expect(html).toContain('data-code="shopping.entry_invalid"');
    expect(html).toContain('data-reasons="product_already_on_plan,amount_invalid"');
    expect(html).toContain("already on the plan; change its amount instead");
    expect(html).toContain("whole number of 1 or more");
    expect(html).toContain('value="12x"');
    expect(html).toMatch(/<option value="p-oats"[^>]*selected/);
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("keeps the generic text for an error without reasons", () => {
    const html = render(stateOf(planOf([]), { error: { code: "server.error", message: null } }));
    expect(html).toContain('data-code="server.error"');
    expect(html).not.toContain("data-reasons");
    expect(html).toContain("Nothing was changed.");
  });

  // cites: REQ-020/AC-008
  it("still offers adding and editing once the week has ended", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "A", weight: 400 }], { ended: true, today: "2026-12-23" })));
    expect(html).toContain('data-testid="shopping-entry-add"');
    expect(html).toContain('data-testid="shopping-entry-edit-e1"');
  });

  // cites: REQ-018/AC-034
  it("shows a product suggested at one meal as one entry with its grams", () => {
    const html = render(stateOf(planOf([{ id: "y", name: "Y", weight: 300 }])));
    expect(rowsOf(html)).toEqual(["y"]);
    expect(html).toContain("300 g");
  });

  // cites: REQ-018/AC-036
  it("shows an exact multiple of the piece weight as the pieces and grams the server returned", () => {
    const html = render(stateOf(planOf([{ id: "e", name: "E", weight: 300, pieces: 6 }])));
    expect(html).toContain(">6 pieces<");
    expect(html).toContain(">300 g<");
  });

  // cites: REQ-018/AC-037
  it("shows the products of a dish and no dish entry", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Eggs", weight: 100 }, { id: "e2", name: "Cheese", weight: 50 }])));
    expect(rowsOf(html)).toEqual(["e1", "e2"]);
    expect(html).not.toContain("omelette");
  });

  // cites: REQ-020/AC-009, REQ-020/AC-011
  it("shows a plan without a removed or soft-deleted product and with no notice", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "A", weight: 400 }])));
    expect(html).not.toContain("Product P");
    expect(html).not.toContain('data-testid="shopping-error"');
    expect(html).not.toContain('role="alert"');
  });

  // cites: REQ-020/AC-014
  it("shows the new name of a product after an in-place edit", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Rolled oats", weight: 400 }])));
    expect(rowsOf(html)).toEqual(["e1"]);
    expect(html).toContain("<strong>Rolled oats</strong>");
  });

  // cites: REQ-020/AC-015
  it("shows the new type of a product that stays on the plan", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Cod", weight: 400, type: "fish" }])));
    expect(html).toContain("Lidl · fish");
  });

  // cites: REQ-020/AC-016
  it("shows the period the server returned, Saturday to Friday", () => {
    const html = render(stateOf(planOf([])));
    expect(html).toContain('data-starts-on="2026-12-12"');
    expect(html).toContain('data-ends-on="2026-12-18"');
    expect(html).toContain("Sat 12 Dec – Fri 18 Dec");
  });
});
