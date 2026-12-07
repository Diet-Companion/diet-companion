import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Dish } from "./dishApi";
import { LogView } from "./LogView";
import type { LogDay, LogEntry } from "./logApi";
import type { LogState } from "./logScreenLogic";
import { MEALS, type DaySheet, type PlanEntry, type PlanSubject } from "./planApi";
import type { PlanState, ShownError } from "./planScreenLogic";
import { PlanView } from "./PlanView";

const noop = () => undefined;
const TODAY = "2026-03-10";
const mark = (name: string): PlanSubject => ({ id: `id-${name}`, name, deleted: false, replaced: false });

const OMELETTE: Dish = {
  id: "d-omelette",
  name: "omelette",
  lines: [],
  total_weight_grams: 0,
  replaced_by: null,
  deleted: false,
  selectable: true,
  has_unselectable_product: false,
};

const CASES: [string, string][] = [
  ["day.closed", ""],
  ["entry.invalid", "dish_not_selectable"],
  ["entry.invalid", "piece_without_weight"],
  ["entry.invalid", "amount_on_dish"],
];

const planEntries = (list: PlanEntry[]): DaySheet => ({
  date: TODAY,
  today: TODAY,
  closed: false,
  editable: true,
  meals: MEALS.map((meal) => ({ meal, entries: list.filter((e) => e.meal === meal) })),
});

const logEntries = (list: LogEntry[], plan: string[] = []): LogDay => ({
  date: TODAY,
  today: TODAY,
  closed: false,
  editable: true,
  meals: MEALS.map((meal) => ({ meal, hasPlan: plan.includes(meal), entries: list.filter((e) => e.meal === meal) })),
});

function planHtml(list: PlanEntry[], dishes: Dish[], extra: Partial<PlanState> = {}): string {
  const state: PlanState = { today: TODAY, days: [planEntries(list)], forms: {}, edits: {}, error: null, ...extra };
  return renderToString(
    <PlanView state={state} products={[]} dishes={dishes} busy={false} onForm={noop} onSubmit={noop} onEdit={noop} onChange={noop} onRemove={noop} onBack={noop} />,
  );
}

function logHtml(list: LogEntry[], dishes: Dish[], extra: Partial<LogState> = {}, plan: string[] = []): string {
  const state: LogState = { today: TODAY, day: logEntries(list, plan), forms: {}, edits: {}, error: null, ...extra };
  return renderToString(
    <LogView state={state} products={[]} dishes={dishes} busy={false} onForm={noop} onSubmit={noop} onEdit={noop} onChange={noop} onRemove={noop} onConfirm={noop} onEarlier={noop} onLater={noop} onBack={noop} />,
  );
}

const planProduct: PlanEntry = { id: "e1", meal: "breakfast", product: mark("egg white"), dish: null, grams: 100, pieces: null };
const planOld: PlanEntry = { id: "w1", meal: "breakfast", product: null, dish: mark("omelette"), grams: null, pieces: null };
const logProduct: LogEntry = { ...planProduct, id: "e1", meal: "dinner", weightGrams: 100, caloriesPer100: 50 };
const logOld: LogEntry = { ...planOld, id: "w1", meal: "dinner", weightGrams: null, caloriesPer100: null };

describe("dish pick on the plan screen", () => {
  // cites: REQ-013/AC-009
  it("offers the selectable dishes and a pick control for each meal", () => {
    const html = planHtml([], [OMELETTE]);
    for (const m of ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"]) {
      expect(html).toContain(`data-testid="plan-dish-select-${m}"`);
      expect(html).toContain(`data-testid="plan-dish-add-${m}"`);
    }
    expect(html).toContain('<option value="d-omelette">omelette</option>');
  });

  // cites: REQ-013/AC-009
  it("lists products only in the entry select", () => {
    const html = planHtml([], [OMELETTE]);
    const select = html.slice(html.indexOf('data-testid="plan-entry-select-breakfast"'));
    const options = select.slice(0, select.indexOf("</select>"));
    expect(options).not.toContain("omelette");
    expect(options).not.toContain("Dishes");
  });

  // cites: REQ-013/AC-009
  it("shows a prefilled entry like any product entry, with no dish name or origin", () => {
    const html = planHtml([planProduct], []);
    expect(html).toContain('data-testid="plan-entry-row-e1"');
    expect(html).toContain('data-testid="plan-entry-amount-e1"');
    expect(html).toContain('data-testid="plan-entry-remove-e1"');
    expect(html).not.toContain('data-kind="dish"');
    expect(html).not.toContain("omelette");
  });

  // cites: REQ-013/AC-017, REQ-006/AC-027
  it("shows an old whole-dish entry with its name and Remove, and no amount control", () => {
    const html = planHtml([planOld], []);
    expect(html).toContain('data-testid="plan-entry-row-w1"');
    expect(html).toContain('data-kind="dish"');
    expect(html).toContain("omelette");
    expect(html).toContain('data-testid="plan-entry-remove-w1"');
    expect(html).not.toContain('data-testid="plan-entry-amount-w1"');
    expect(html).not.toContain('data-testid="plan-entry-change-w1"');
  });

  for (const [code, reason] of CASES) {
    // cites: IF-001@2.0.0#addPlanDishProducts
    it(`shows the refusal ${code} ${reason} in plan-error with its code and reasons`, () => {
      const error: ShownError = { code, reasons: reason === "" ? [] : [reason], text: "Refused." };
      const html = planHtml([], [OMELETTE], { error });
      expect(html).toContain('data-testid="plan-error"');
      expect(html).toContain(`data-code="${code}"`);
      expect(html).toContain(`data-reasons="${reason}"`);
    });
  }
});

describe("dish pick on the log screen", () => {
  // cites: REQ-014/AC-014
  it("offers the selectable dishes and a pick control for each meal, and no split control", () => {
    const html = logHtml([], [OMELETTE]);
    for (const m of ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"]) {
      expect(html).toContain(`data-testid="log-dish-select-${m}"`);
      expect(html).toContain(`data-testid="log-dish-add-${m}"`);
      expect(html).not.toContain(`log-split-dish-${m}`);
    }
    expect(html).toContain('<option value="d-omelette">omelette</option>');
  });

  // cites: REQ-014/AC-014
  it("lists products only in the entry select", () => {
    const html = logHtml([], [OMELETTE]);
    const select = html.slice(html.indexOf('data-testid="log-entry-select-dinner"'));
    const options = select.slice(0, select.indexOf("</select>"));
    expect(options).not.toContain("omelette");
    expect(options).not.toContain("Dishes");
  });

  // cites: REQ-014/AC-015, REQ-014/AC-016
  it("shows a prefilled entry like any product entry, changeable and removable, with no dish name", () => {
    const html = logHtml([logProduct], []);
    expect(html).toContain('data-testid="log-entry-amount-e1"');
    expect(html).toContain('data-testid="log-entry-change-e1"');
    expect(html).toContain('data-testid="log-entry-remove-e1"');
    expect(html).not.toContain('data-kind="dish"');
    expect(html).not.toContain("omelette");
  });

  // cites: REQ-014/AC-022
  it("shows an old whole-dish entry with its name and Remove, and no amount control", () => {
    const html = logHtml([logOld], []);
    expect(html).toContain('data-kind="dish"');
    expect(html).toContain("omelette");
    expect(html).toContain('data-testid="log-entry-remove-w1"');
    expect(html).not.toContain('data-testid="log-entry-amount-w1"');
  });

  // cites: REQ-014/AC-025
  it("shows the copied whole-dish entry of a confirmed meal the same way", () => {
    const html = logHtml([logOld], [], {}, ["dinner"]);
    expect(html).toContain('data-testid="log-entry-row-w1"');
    expect(html).toContain('data-kind="dish"');
    expect(html).not.toContain('data-testid="log-entry-amount-w1"');
  });

  for (const [code, reason] of CASES) {
    // cites: IF-001@2.0.0#addLogDishProducts
    it(`shows the refusal ${code} ${reason} in log-error with its code and reasons`, () => {
      const error: ShownError = { code, reasons: reason === "" ? [] : [reason], text: "Refused." };
      const html = logHtml([], [OMELETTE], { error });
      expect(html).toContain('data-testid="log-error"');
      expect(html).toContain(`data-code="${code}"`);
      expect(html).toContain(`data-reasons="${reason}"`);
    });
  }
});
