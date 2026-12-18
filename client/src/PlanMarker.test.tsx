import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanView } from "./PlanView";
import { MEALS, parseEntry, type DaySheet, type PlanEntry } from "./planApi";
import type { PlanState } from "./planScreenLogic";

const noop = () => undefined;
const TODAY = "2026-12-10";

// Made-up products and entries: two saved by the assistant at lunch, one added on a screen at dinner.
const raw = (id: string, meal: string, name: string, assistant: boolean | undefined) => ({
  id,
  meal,
  position: 0,
  product: { id: `p-${id}`, name, deleted: false, replaced: false },
  dish: null,
  grams: 100,
  pieces: null,
  weight_grams: 100,
  suggested: false,
  edited: false,
  ...(assistant === undefined ? {} : { by_assistant: assistant }),
});

function parsed(entries: unknown[]): PlanEntry[] {
  return entries.map((entry) => {
    const out = parseEntry(entry);
    if (!out) throw new Error("expected an entry");
    return out;
  });
}

function render(entries: PlanEntry[]): string {
  const day: DaySheet = {
    date: TODAY,
    today: TODAY,
    closed: false,
    editable: true,
    meals: MEALS.map((meal) => ({ meal, entries: entries.filter((e) => e.meal === meal) })),
  };
  const state: PlanState = { today: TODAY, days: [day], forms: {}, edits: {}, error: null };
  return renderToString(
    <PlanView state={state} products={[]} dishes={[]} busy={false} onForm={noop} onSubmit={noop} onEdit={noop} onChange={noop} onRemove={noop} onBack={noop} />,
  );
}

describe("the assistant marker on the plan screen", () => {
  // cites: REQ-028/AC-016
  it("shows the marker on each entry whose by_assistant is true and on no other", () => {
    const html = render(
      parsed([
        raw("e1", "lunch", "Chicken", true),
        raw("e2", "lunch", "Rice", true),
        raw("e3", "dinner", "Product A", undefined),
        raw("e4", "dinner", "Product B", false),
      ]),
    );
    expect(html).toContain('data-testid="plan-assistant-mark-e1"');
    expect(html).toContain('data-testid="plan-assistant-mark-e2"');
    expect(html).not.toContain('data-testid="plan-assistant-mark-e3"');
    expect(html).not.toContain('data-testid="plan-assistant-mark-e4"');
    expect(html.match(/added by assistant/g)?.length).toBe(2);
  });
});
