import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EntryStatus, MarkStatus, ShoppingEntry, ShoppingPlan } from "./shoppingApi";
import type { ShoppingMarkProps } from "./ShoppingMarkControls";
import type { PlanState } from "./shoppingPlanLogic";
import { ShoppingPlanView } from "./ShoppingPlanView";

const noop = () => undefined;

interface Spec {
  id: string;
  status: EntryStatus;
  mark: MarkStatus | null;
}

function planOf(specs: Spec[], ended = false): ShoppingPlan {
  const entries: ShoppingEntry[] = specs.map((s) => ({
    id: s.id,
    product: { id: `p-${s.id}`, name: `Name ${s.id}`, shop: "Lidl", type: null },
    grams: 100,
    pieces: null,
    weight_grams: 100,
    mark: s.mark,
    status: s.status,
    alternative: null,
    counts_towards_targets: true,
  }));
  return { id: "plan-1", starts_on: "2026-12-12", ends_on: "2026-12-18", today: "2026-12-12", ended, entries, totals: [], meal_targets: [] };
}

const marks: ShoppingMarkProps = { onMark: noop, onUnmark: noop };

function render(plan: ShoppingPlan, withMarks = true, withList = false): string {
  const state: PlanState = { known: true, plan, confirming: false, error: null };
  const props = { state, busy: false, onStart: noop, onConfirm: noop, onCancel: noop, onRetry: noop, onBack: noop };
  return renderToString(
    <ShoppingPlanView {...props} {...(withMarks ? { marks } : {})} {...(withList ? { onOpenList: noop } : {})} />,
  );
}

function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

function textOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  const open = html.indexOf(">", at) + 1;
  return html.slice(open, html.indexOf("<", open));
}

const has = (html: string, testId: string) => html.includes(`data-testid="${testId}"`);

describe("shopping plan marks view", () => {
  // cites: REQ-020/AC-003, REQ-020/AC-004
  it("shows an unmarked entry with both mark buttons and no undo", () => {
    const html = render(planOf([{ id: "eA", status: "unmarked", mark: null }]));
    expect(tagOf(html, "shopping-entry-status-eA")).toContain('data-status="unmarked"');
    expect(has(html, "shopping-entry-mark-bought-eA")).toBe(true);
    expect(has(html, "shopping-entry-mark-cancelled-eA")).toBe(true);
    expect(has(html, "shopping-entry-unmark-eA")).toBe(false);
  });

  // cites: REQ-020/AC-006
  it("offers the undo for an entry with a stored mark", () => {
    const html = render(planOf([{ id: "eA", status: "bought", mark: "bought" }]));
    expect(tagOf(html, "shopping-entry-status-eA")).toContain('data-status="bought"');
    expect(has(html, "shopping-entry-unmark-eA")).toBe(true);
  });

  // cites: REQ-020/AC-005
  it("shows each row of a pair with its own returned status", () => {
    const html = render(
      planOf([
        { id: "eA", status: "bought", mark: "bought" },
        { id: "eB", status: "unmarked", mark: null },
      ]),
    );
    expect(tagOf(html, "shopping-entry-status-eA")).toContain('data-status="bought"');
    expect(tagOf(html, "shopping-entry-status-eB")).toContain('data-status="unmarked"');
    expect(has(html, "shopping-entry-unmark-eB")).toBe(false);
  });

  // cites: REQ-020/AC-017
  it("reads a cancelled entry with no mark as not bought, the week ended, with no undo", () => {
    const html = render(planOf([{ id: "eA", status: "cancelled", mark: null }], true));
    expect(tagOf(html, "shopping-entry-status-eA")).toContain('data-status="cancelled"');
    expect(textOf(html, "shopping-entry-status-eA")).toBe("not bought, the week ended");
    expect(has(html, "shopping-entry-unmark-eA")).toBe(false);
  });

  // cites: REQ-020/AC-017, REQ-020/AC-004
  it("reads a cancelled entry with a stored mark as cancelled, with an undo", () => {
    const html = render(planOf([{ id: "eA", status: "cancelled", mark: "cancelled" }]));
    expect(textOf(html, "shopping-entry-status-eA")).toBe("cancelled");
    expect(has(html, "shopping-entry-unmark-eA")).toBe(true);
  });

  // cites: REQ-020/AC-018
  it("says an ended plan has ended and keeps its marks visible", () => {
    const html = render(
      planOf(
        [
          { id: "eA", status: "bought", mark: "bought" },
          { id: "eB", status: "cancelled", mark: "cancelled" },
        ],
        true,
      ),
    );
    expect(has(html, "shopping-plan-ended")).toBe(true);
    expect(tagOf(html, "shopping-entry-status-eA")).toContain('data-status="bought"');
    expect(tagOf(html, "shopping-entry-status-eB")).toContain('data-status="cancelled"');
  });

  // cites: REQ-020/AC-018
  it("does not say the plan has ended while it runs", () => {
    const html = render(planOf([{ id: "eA", status: "unmarked", mark: null }]));
    expect(has(html, "shopping-plan-ended")).toBe(false);
  });

  // cites: REQ-020/AC-003
  it("offers no mark buttons without mark handlers", () => {
    const html = render(planOf([{ id: "eA", status: "unmarked", mark: null }]), false);
    expect(has(html, "shopping-entry-mark-bought-eA")).toBe(false);
    expect(has(html, "shopping-entry-status-eA")).toBe(true);
  });

  // cites: REQ-019/AC-001
  it("offers the shopping list from the plan screen", () => {
    const plan = planOf([{ id: "eA", status: "unmarked", mark: null }]);
    expect(has(render(plan, true, true), "shopping-plan-open-list")).toBe(true);
    expect(has(render(plan, true, false), "shopping-plan-open-list")).toBe(false);
  });
});
