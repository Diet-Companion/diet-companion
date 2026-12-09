import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ShoppingEntry, ShoppingPlan } from "./shoppingApi";
import type { PlanState, ShoppingFailure } from "./shoppingPlanLogic";
import { ShoppingPlanView, type ShoppingPairProps } from "./ShoppingPlanView";

const noop = () => undefined;

interface Spec {
  id: string;
  name: string;
  shop: string;
  weight: number;
  partner?: string;
  counts?: boolean;
}

function planOf(specs: Spec[]): ShoppingPlan {
  const byId = new Map(specs.map((s) => [s.id, s]));
  const entries: ShoppingEntry[] = specs.map((s) => {
    const other = s.partner === undefined ? undefined : byId.get(s.partner);
    return {
      id: s.id,
      product: { id: `p-${s.id}`, name: s.name, shop: s.shop, type: null },
      grams: s.weight,
      pieces: null,
      weight_grams: s.weight,
      alternative: other
        ? { entry_id: other.id, product_id: `p-${other.id}`, name: other.name, shop: other.shop }
        : null,
      counts_towards_targets: s.counts ?? true,
    };
  });
  return {
    id: "plan-1",
    starts_on: "2026-12-12",
    ends_on: "2026-12-18",
    today: "2026-12-12",
    ended: false,
    entries,
    totals: [],
    meal_targets: [],
  };
}

const A = { id: "eA", name: "A", shop: "Lidl", weight: 600 };
const B = { id: "eB", name: "B", shop: "Conad", weight: 800 };
const C = { id: "eC", name: "C", shop: "Lidl", weight: 300 };

const PAIRED = [
  { ...A, partner: "eB" },
  { ...B, partner: "eA", counts: false },
];

function pairProps(over: Partial<ShoppingPairProps> = {}): ShoppingPairProps {
  return { chosen: {}, onChoose: noop, onPair: noop, onUnpair: noop, ...over };
}

function render(plan: ShoppingPlan, error: ShoppingFailure | null = null, pair?: ShoppingPairProps): string {
  const state: PlanState = { known: true, plan, confirming: false, error };
  const props = { state, busy: false, onStart: noop, onConfirm: noop, onCancel: noop, onRetry: noop, onBack: noop };
  return renderToString(pair ? <ShoppingPlanView {...props} pair={pair} /> : <ShoppingPlanView {...props} />);
}

function rowOf(html: string, id: string): string {
  const start = html.indexOf(`data-testid="shopping-entry-row-${id}"`);
  if (start < 0) throw new Error(`no row ${id}`);
  const end = html.indexOf("</li>", start);
  return html.slice(start, end);
}

function optionsOf(row: string): string[] {
  const select = row.slice(row.indexOf("<select"), row.indexOf("</select>"));
  return select.split("<option").slice(1).map((o) => o.slice(o.indexOf(">") + 1, o.indexOf("</option>")));
}

describe("shopping plan alternatives view", () => {
  // cites: REQ-018/AC-032
  it("shows each paired entry as an alternative to the other, with its shop", () => {
    const html = render(planOf(PAIRED), null, pairProps());
    const rowA = rowOf(html, "eA");
    const rowB = rowOf(html, "eB");
    expect(rowA).toMatch(/data-testid="shopping-entry-alt-eA"[^>]*data-entry-id="eB"[^>]*>alternative to B \(Conad\)</);
    expect(rowB).toMatch(/data-testid="shopping-entry-alt-eB"[^>]*data-entry-id="eA"[^>]*>alternative to A \(Lidl\)</);
    expect(rowA).toContain('data-testid="shopping-entry-unpair-eA"');
    expect(rowB).toContain('data-testid="shopping-entry-unpair-eB"');
    expect(rowA).not.toContain("shopping-entry-pair-select-");
    expect(rowA).not.toContain('data-testid="shopping-entry-pair-eA"');
  });

  // cites: REQ-018/AC-013
  it("shows the partner's amount as the server returned it", () => {
    const html = render(planOf(PAIRED), null, pairProps());
    expect(rowOf(html, "eA")).toContain(">600 g<");
    expect(rowOf(html, "eB")).toContain(">800 g<");
  });

  // cites: REQ-018/AC-014
  it("notes only the entry that does not count", () => {
    const html = render(planOf(PAIRED), null, pairProps());
    expect(rowOf(html, "eB")).toContain('data-testid="shopping-entry-not-counted-eB"');
    expect(rowOf(html, "eB")).toContain("Not counted");
    expect(rowOf(html, "eA")).not.toContain("not-counted");
  });

  // cites: REQ-018/AC-032
  it("offers the select and pair button on an unpaired entry, listing only other unpaired entries", () => {
    const plan = planOf([A, B, C, { id: "eD", name: "D", shop: "Conad", weight: 100, partner: "eE" }, { id: "eE", name: "E", shop: "Lidl", weight: 50, partner: "eD" }]);
    const html = render(plan, null, pairProps({ chosen: { eA: "eB" } }));
    const rowA = rowOf(html, "eA");
    expect(rowA).toContain('data-testid="shopping-entry-pair-select-eA"');
    expect(rowA).toContain('data-testid="shopping-entry-pair-eA"');
    expect(optionsOf(rowA)).toEqual(["Choose an alternative", "B (Conad)", "C (Lidl)"]);
    expect(rowA).toMatch(/<option value="eB"[^>]*selected/);
    expect(rowA).not.toContain("alternative to");
  });

  // cites: REQ-018/AC-032
  it("disables the pair button until a partner is chosen", () => {
    const html = render(planOf([A, B]), null, pairProps());
    expect(rowOf(html, "eA")).toMatch(/data-testid="shopping-entry-pair-eA"[^>]*disabled/);
    const chosen = render(planOf([A, B]), null, pairProps({ chosen: { eA: "eB" } }));
    expect(rowOf(chosen, "eA")).not.toMatch(/data-testid="shopping-entry-pair-eA"[^>]*disabled/);
  });

  // cites: IF-001@2.1.0#pairShoppingEntries
  it.each([
    ["same_entry", "its own alternative"],
    ["partner_not_found", "no longer on the plan"],
    ["already_paired", "already paired"],
    ["no_protein", "This product has no protein, so it"],
    ["not_paired", "not paired"],
  ])("shows the refusal %s with its code, reason and message", (reason, fragment) => {
    const error = { code: "shopping.pair_invalid", message: null, reasons: [reason] };
    const html = render(planOf([A, B]), error, pairProps());
    expect(html).toContain('data-testid="shopping-error"');
    expect(html).toContain('data-code="shopping.pair_invalid"');
    expect(html).toContain(`data-reasons="${reason}"`);
    expect(html).toContain(fragment);
  });

  // cites: REQ-018/AC-035
  it("shows the remaining entry as an ordinary row with no alternative text", () => {
    const html = render(planOf([A]), null, pairProps());
    const rowA = rowOf(html, "eA");
    expect(rowA).toContain(">600 g<");
    expect(rowA).not.toContain("alternative to");
    expect(rowA).not.toContain("shopping-entry-alt-");
    expect(rowA).not.toContain("not-counted");
    expect(rowA).not.toContain("shopping-entry-unpair-");
  });

  // cites: REQ-018/AC-032
  it("shows the alternative text but no pair controls when no pair handlers are given", () => {
    const html = render(planOf(PAIRED));
    expect(rowOf(html, "eA")).toContain("alternative to B (Conad)");
    expect(html).not.toContain("shopping-entry-pair-");
    expect(html).not.toContain("shopping-entry-unpair-");
  });
});
