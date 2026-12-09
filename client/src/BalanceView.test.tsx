import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BalanceView } from "./BalanceView";
import { setShare, stateFromBalance, type BalanceState } from "./balance";

const noop = () => undefined;
const TWENTY = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };
const MEAL_IDS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"] as const;

function render(state: BalanceState): string {
  return renderToString(<BalanceView state={state} onChange={noop} onSave={noop} onBack={noop} />);
}

describe("daily balance view", () => {
  // cites: REQ-018/AC-011
  it("offers the stable ids for each nutrient and each meal", () => {
    const html = render(stateFromBalance({ calories: null, protein: null, fat: null }));
    expect(html).toContain('data-testid="balance-form"');
    for (const n of ["calories", "protein", "fat"]) {
      expect(html).toContain(`data-testid="balance-save-${n}"`);
      for (const m of MEAL_IDS) expect(html).toContain(`data-testid="balance-share-${n}-${m}"`);
    }
    expect(html.match(/<form/g)?.length).toBe(3);
    expect(html).not.toContain("balance-error");
  });

  // cites: REQ-018/AC-011
  it("shows a saved protein balance of 20 percent per meal and the other nutrients empty", () => {
    const html = render(stateFromBalance({ calories: null, protein: TWENTY, fat: null }));
    expect(html.match(/value="20"/g)?.length).toBe(5);
    expect(html.match(/value=""/g)?.length).toBe(10);
    expect(html).toContain("Sum: 100%");
    expect(html).toContain("Sum: 0%");
  });

  // cites: REQ-018/AC-011
  it("shows the running sum of what is typed", () => {
    let state = stateFromBalance({ calories: null, protein: null, fat: null });
    state = setShare(state, "fat", "breakfast", "30");
    state = setShare(state, "fat", "lunch", "15");
    expect(render(state)).toContain("Sum: 45%");
  });

  // cites: REQ-018/AC-011
  it("shows balance-error with its code and the sum, and keeps the typed values", () => {
    let state = stateFromBalance({ calories: null, protein: null, fat: null });
    for (const m of MEAL_IDS) state = setShare(state, "protein", m, m === "dinner" ? "30" : "20");
    state = { ...state, errors: { ...state.errors, protein: { code: "balance.sum_not_100", sum: 110, meals: [] } } };
    const html = render(state);
    expect(html).toContain('data-testid="balance-error"');
    expect(html).toContain('data-code="balance.sum_not_100"');
    expect(html).toContain('data-sum="110"');
    expect(html).toContain("add up to 110");
    expect(html).toContain('value="30"');
    expect(html.match(/value="20"/g)?.length).toBe(4);
  });

  // cites: REQ-018/AC-011
  it("names the meals concerned in the error", () => {
    let state = stateFromBalance({ calories: null, protein: null, fat: null });
    state = { ...state, errors: { ...state.errors, fat: { code: "balance.shares_missing", sum: null, meals: ["lunch"] } } };
    const html = render(state);
    expect(html).toContain('data-code="balance.shares_missing"');
    expect(html).toContain('data-meals="lunch"');
    expect(html).toContain("Missing: Lunch");
  });

  // cites: REQ-018/AC-011
  it("says Saved after a successful save", () => {
    let state = stateFromBalance({ calories: null, protein: TWENTY, fat: null });
    state = { ...state, saved: { ...state.saved, protein: true } };
    expect(render(state)).toContain("Saved");
    expect(render(stateFromBalance({ calories: null, protein: TWENTY, fat: null }))).not.toContain("Saved");
  });
});
