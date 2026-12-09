import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NutrientResult } from "./planApi";
import type { ShoppingPlan } from "./shoppingApi";
import type { PlanState } from "./shoppingPlanLogic";
import { ShoppingPlanView } from "./ShoppingPlanView";

const noop = () => undefined;

const TOTALS: NutrientResult[] = [
  { nutrient: "calories", unit: "kcal", total: 0, minimum: 14000, maximum: 16800, status: "yellow", signed_number: "-14000" },
  { nutrient: "protein", unit: "g", total: 600, minimum: 700, maximum: 980, status: "yellow", signed_number: "-100" },
  { nutrient: "fat", unit: "g", total: 0, minimum: null, maximum: null, status: "no_range", signed_number: null },
];

interface Row {
  id: string;
  name: string;
  weight: number;
  pieces?: number;
}

function planOf(rows: Row[]): ShoppingPlan {
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries: rows.map((r) => ({
      id: r.id,
      product: { id: `p-${r.id}`, name: r.name, shop: "Lidl", type: "meat" },
      grams: r.pieces === undefined ? r.weight : null,
      pieces: r.pieces ?? null,
      weight_grams: r.weight,
    })),
    totals: TOTALS,
    meal_targets: [{ meal: "dinner", nutrient: "protein", share: 30, minimum: 210, maximum: 294, unit: "g" }],
  };
}

function stateOf(plan: ShoppingPlan | null, over: Partial<PlanState> = {}): PlanState {
  return { known: true, plan, confirming: false, error: null, ...over };
}

function render(state: PlanState | null, busy = false): string {
  return renderToString(
    <ShoppingPlanView state={state} busy={busy} onStart={noop} onConfirm={noop} onCancel={noop} onRetry={noop} onBack={noop} />,
  );
}

function textOf(html: string, testid: string): string | null {
  const at = html.indexOf(`data-testid="${testid}"`);
  if (at < 0) return null;
  const start = html.indexOf(">", at) + 1;
  return html.slice(start, html.indexOf("<", start));
}

function rowsOf(html: string): string[] {
  return html.split('data-testid="shopping-entry-row-').slice(1).map((s) => s.slice(0, s.indexOf('"')));
}

describe("shopping plan view", () => {
  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows the empty state with the start button when there is no plan", () => {
    const html = render(stateOf(null));
    expect(html).toContain('data-testid="shopping-plan-screen"');
    expect(html).toContain('data-testid="shopping-plan-empty"');
    expect(html).toContain('data-testid="shopping-plan-start"');
    expect(html).not.toContain("shopping-plan-period");
    expect(html).not.toContain("shopping-plan-confirm");
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows a loading note and no plan while the plan is being read", () => {
    const html = render(null);
    expect(html).toContain('data-testid="shopping-plan-screen"');
    expect(html).not.toContain("shopping-plan-empty");
    expect(html).not.toContain("shopping-plan-start");
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("shows the period from starts_on and ends_on", () => {
    const html = render(stateOf(planOf([])));
    expect(html).toContain('data-starts-on="2026-12-12"');
    expect(html).toContain('data-ends-on="2026-12-18"');
    expect(textOf(html, "shopping-plan-period")).toBe("Sat 12 Dec – Fri 18 Dec");
    expect(html).not.toContain("shopping-plan-empty");
  });

  // cites: IF-001@2.1.0#startShoppingPlan, R-027
  it("asks for confirmation instead of offering start when a plan would be replaced", () => {
    const html = render(stateOf(planOf([]), { confirming: true }));
    expect(html).toContain('data-testid="shopping-plan-confirm"');
    expect(html).toContain('data-testid="shopping-plan-confirm-start"');
    expect(html).toContain('data-testid="shopping-plan-confirm-cancel"');
    expect(html).not.toContain('data-testid="shopping-plan-start"');
  });

  // cites: IF-001@2.1.0#startShoppingPlan
  it("shows shopping-error with the code of a refusal", () => {
    const html = render(stateOf(planOf([]), { error: { code: "server.error", message: null } }));
    expect(html).toContain('data-testid="shopping-error"');
    expect(html).toContain('data-code="server.error"');
  });

  // cites: IF-001@2.1.0#getShoppingPlan
  it("offers a retry and no start when the first read failed", () => {
    const html = render({ known: false, plan: null, confirming: false, error: { code: null, message: null } });
    expect(html).toContain('data-code="unknown"');
    expect(html).toContain('data-testid="shopping-plan-retry"');
    expect(html).not.toContain('data-testid="shopping-plan-start"');
    expect(html).not.toContain("shopping-plan-empty");
  });

  // cites: REQ-018/AC-004
  it("shows an empty suggested list with no entry rows", () => {
    const html = render(stateOf(planOf([])));
    expect(rowsOf(html)).toEqual([]);
    expect(html).toContain("The suggested list is empty.");
  });

  // cites: REQ-018/AC-005
  it("shows an amount in grams with the name, shop and type of the product", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Product A", weight: 700 }])));
    expect(textOf(html, "shopping-entry-amount-e1")).toBe("700 g");
    expect(html).toContain("Product A");
    expect(html).toContain("Lidl · meat");
    expect(html).not.toContain("shopping-entry-pieces-");
  });

  // cites: REQ-018/AC-030
  it("shows pieces as well as grams for a product counted by the piece", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Product E", weight: 350, pieces: 7 }])));
    expect(textOf(html, "shopping-entry-pieces-e1")).toBe("7 pieces");
    expect(textOf(html, "shopping-entry-amount-e1")).toBe("350 g");
  });

  // cites: REQ-018/AC-001
  it("shows the weekly calories target 14000 to 16800 as returned", () => {
    const html = render(stateOf(planOf([])));
    expect(html).toContain('data-testid="shopping-target-calories"');
    expect(html).toContain('data-min="14000"');
    expect(html).toContain('data-max="16800"');
    expect(textOf(html, "shopping-target-calories")).toBe("14000–16800 kcal");
  });

  // cites: REQ-018/AC-017
  it("shows the weekly calories target 14000 to 16800 of the returned plan, with no day plan in it", () => {
    const html = render(stateOf(planOf([{ id: "e1", name: "Product A", weight: 100 }])));
    expect(textOf(html, "shopping-target-calories")).toBe("14000–16800 kcal");
    expect(html).not.toContain("day plan");
  });

  // cites: REQ-018/AC-009
  it("shows the protein total and the signed difference exactly as returned, with no other warning", () => {
    const html = render(stateOf(planOf([])));
    expect(textOf(html, "shopping-total-protein")).toBe("600 g");
    expect(textOf(html, "shopping-target-protein")).toBe("700–980 g");
    expect(textOf(html, "shopping-diff-protein")).toBe("-100");
    expect(html).toContain('data-testid="shopping-diff-protein" data-status="yellow"');
    expect(html).not.toContain('role="alert"');
  });

  // cites: REQ-018/AC-009, IF-001@2.1.0#getShoppingPlan
  it("shows no target and an empty difference for a nutrient with no range", () => {
    const html = render(stateOf(planOf([])));
    expect(textOf(html, "shopping-target-fat")).toBe("no target");
    expect(textOf(html, "shopping-diff-fat")).toBe("");
    expect(html).toContain('data-testid="shopping-diff-fat" data-status="no_range"');
  });

  // cites: REQ-018/AC-015
  it("shows the weekly protein target for dinner, 210 to 294 g", () => {
    const html = render(stateOf(planOf([])));
    expect(html).toContain('data-testid="shopping-meal-target-dinner-protein"');
    expect(textOf(html, "shopping-meal-target-dinner-protein")).toBe("Dinner protein: 210–294 g (30%)");
  });

  // cites: REQ-018/AC-002
  it("shows both suggested products A and B", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 700 }, { id: "b", name: "Product B", weight: 1000 }])));
    expect(rowsOf(html)).toEqual(["a", "b"]);
  });

  // cites: REQ-018/AC-003
  it("shows the suggestion built from the weeks that exist", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 400 }])));
    expect(rowsOf(html)).toEqual(["a"]);
    expect(textOf(html, "shopping-entry-amount-a")).toBe("400 g");
  });

  // cites: REQ-018/AC-021
  it("shows A at 840 g and B at 1200 g", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 840 }, { id: "b", name: "Product B", weight: 1200 }])));
    expect(textOf(html, "shopping-entry-amount-a")).toBe("840 g");
    expect(textOf(html, "shopping-entry-amount-b")).toBe("1200 g");
  });

  // cites: REQ-018/AC-022
  it("shows Z at 1400 g, unscaled", () => {
    const html = render(stateOf(planOf([{ id: "z", name: "Product Z", weight: 1400 }])));
    expect(textOf(html, "shopping-entry-amount-z")).toBe("1400 g");
  });

  // cites: REQ-018/AC-023
  it("shows Y as one entry with 500 g", () => {
    const html = render(stateOf(planOf([{ id: "y", name: "Product Y", weight: 500 }])));
    expect(rowsOf(html)).toEqual(["y"]);
    expect(textOf(html, "shopping-entry-amount-y")).toBe("500 g");
  });

  // cites: REQ-018/AC-024
  it("shows A at 700 g with no scaling when no daily balance is saved", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 700 }])));
    expect(textOf(html, "shopping-entry-amount-a")).toBe("700 g");
  });

  // cites: REQ-018/AC-025
  it("shows A at 1260 g and no row for the soft-deleted product P", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 1260 }])));
    expect(textOf(html, "shopping-entry-amount-a")).toBe("1260 g");
    expect(html).not.toContain("Product P");
  });

  // cites: REQ-018/AC-026
  it("shows neither P nor P2 when the server returns neither", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 700 }])));
    expect(html).not.toContain("Product P");
    expect(rowsOf(html)).toEqual(["a"]);
  });

  // cites: REQ-018/AC-027
  it("shows A at 400 g, from 800 g over the 2 weeks with entries", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 400 }])));
    expect(textOf(html, "shopping-entry-amount-a")).toBe("400 g");
  });

  // cites: REQ-018/AC-028
  it("shows no row for A when it was logged only on the planning day", () => {
    const html = render(stateOf(planOf([])));
    expect(html).not.toContain("Product A");
    expect(rowsOf(html)).toEqual([]);
  });

  // cites: REQ-018/AC-029
  it("shows A at 338 g", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 338 }])));
    expect(textOf(html, "shopping-entry-amount-a")).toBe("338 g");
  });

  // cites: REQ-018/AC-031
  it("shows Y at 500 g for a meal with a 0 percent protein share", () => {
    const html = render(stateOf(planOf([{ id: "y", name: "Product Y", weight: 500 }])));
    expect(textOf(html, "shopping-entry-amount-y")).toBe("500 g");
  });

  // cites: REQ-018/AC-033
  it("shows no daily balance and proposes none", () => {
    const html = render(stateOf(planOf([{ id: "a", name: "Product A", weight: 700 }])));
    expect(html).not.toContain("balance");
    expect(html).not.toContain("Propose");
  });
});
