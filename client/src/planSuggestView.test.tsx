import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanView } from "./PlanView";
import { MEALS, type DaySheet, type PlanEntry } from "./planApi";
import type { PlanState } from "./planScreenLogic";

const noop = () => undefined;

function entry(id: string, extra: Partial<PlanEntry> = {}): PlanEntry {
  return { id, meal: "lunch", product: { id: "p1", name: "rice", deleted: false, replaced: false }, dish: null, grams: 100, pieces: null, ...extra };
}

function day(date: string, entries: PlanEntry[] = [], closed = false, result?: DaySheet["result"]): DaySheet {
  return {
    date,
    today: "2026-03-10",
    closed,
    editable: !closed,
    meals: MEALS.map((meal) => ({ meal, entries: entries.filter((e) => e.meal === meal) })),
    ...(result ? { result } : {}),
  };
}

function state(days: DaySheet[], extra: Partial<PlanState> = {}): PlanState {
  return { today: "2026-03-10", days, forms: {}, edits: {}, error: null, ...extra };
}

function render(s: PlanState, busy = false, waiting = false, withSuggest = true): string {
  return renderToString(
    <PlanView
      state={s}
      products={[]}
      dishes={[]}
      busy={busy}
      waiting={waiting}
      onForm={noop}
      onSubmit={noop}
      onEdit={noop}
      onChange={noop}
      onRemove={noop}
      onBack={noop}
      {...(withSuggest ? { onSuggest: noop } : {})}
    />,
  );
}

const DAYS = [day("2026-03-10"), day("2026-03-11")];

describe("suggest tomorrow view", () => {
  // cites: REQ-024/AC-001, REQ-024/AC-017
  it("button shows on tomorrow only and is disabled while pending", () => {
    const html = render(state(DAYS));
    expect(html.match(/data-testid="suggest-tomorrow"/g)?.length).toBe(1);
    const nextSection = html.slice(html.indexOf('data-testid="plan-day-2026-03-11"'));
    expect(nextSection).toContain('data-testid="suggest-tomorrow"');
    expect(html.slice(0, html.indexOf('data-testid="plan-day-2026-03-11"'))).not.toContain('data-testid="suggest-tomorrow"');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="suggest-tomorrow"/);
    expect(render(state(DAYS), true, true)).toMatch(/<button[^>]*disabled=""[^>]*data-testid="suggest-tomorrow"/);
    expect(render(state(DAYS), false, false, false)).not.toContain('data-testid="suggest-tomorrow"');
  });

  // cites: REQ-024/AC-001
  it("waiting state shows while pending", () => {
    expect(render(state(DAYS))).not.toContain("suggest-tomorrow-waiting");
    expect(render(state(DAYS), true, true)).toContain('data-testid="suggest-tomorrow-waiting"');
  });

  // cites: REQ-024/AC-009, REQ-024/AC-011, REQ-024/AC-007, REQ-024/AC-013, REQ-024/AC-014
  it("notice and error render with their ids and data-code", () => {
    expect(render(state(DAYS))).not.toContain("suggest-tomorrow-notice");
    expect(render(state(DAYS))).not.toContain("suggest-tomorrow-error");
    expect(render(state(DAYS, { suggest: { error: null, notice: true } }))).toContain('data-testid="suggest-tomorrow-notice"');
    for (const code of ["suggestion.unavailable", "suggestion.unusable", "day.closed"]) {
      const html = render(state(DAYS, { suggest: { error: { code, text: "The suggestion failed." }, notice: false } }));
      expect(html).toContain('data-testid="suggest-tomorrow-error"');
      expect(html).toContain(`data-code="${code}"`);
      expect(html).not.toContain("suggest-tomorrow-notice");
    }
  });

  // cites: IF-001@2.2.0#Entry
  it("entry rows carry data-suggested and data-edited", () => {
    const entries = [entry("e1", { suggested: true, edited: false }), entry("e2", { suggested: true, edited: true }), entry("e3")];
    const html = render(state([day("2026-03-10"), day("2026-03-11", entries)]));
    expect(html).toMatch(/data-testid="plan-entry-row-e1" data-suggested="true" data-edited="false"/);
    expect(html).toMatch(/data-testid="plan-entry-row-e2" data-suggested="true" data-edited="true"/);
    expect(html).toMatch(/data-testid="plan-entry-row-e3" data-suggested="false" data-edited="false"/);
  });

  // cites: REQ-024/AC-012
  it("out-of-range result shows the comparison and no no-proposal message", () => {
    const result = { ranges_source: "in_force" as const, nutrients: [{ nutrient: "calories" as const, unit: "kcal" as const, total: 2500, minimum: 1800, maximum: 2200, status: "red" as const, signed_number: "+300" }] };
    const html = render(state([day("2026-03-10"), day("2026-03-11", [entry("s1", { suggested: true })], false, result)]));
    expect(html).toContain("2500");
    expect(html).toContain("red");
    expect(html.toLowerCase()).not.toContain("no proposal");
    expect(html).not.toContain("suggest-tomorrow-error");
  });
});
