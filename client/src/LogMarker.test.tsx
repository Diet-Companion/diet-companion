import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createLogApi } from "./logApi";
import { LogView } from "./LogView";
import type { LogState } from "./logScreenLogic";

const noop = () => undefined;
const TODAY = "2026-12-10";

// Made-up products and entries: three saved by the assistant at lunch, one added on a screen at dinner.
const product = (id: string, name: string) => ({ id, name, calories: 100, deleted: false, replaced_by: null });
const entry = (id: string, meal: string, name: string, assistant: boolean) => ({
  id,
  meal,
  position: 0,
  product: product(`p-${id}`, name),
  dish: null,
  grams: 100,
  pieces: null,
  weight_grams: 100,
  ...(assistant ? { by_assistant: true } : {}),
});

const SHEET = {
  kind: "log",
  date: TODAY,
  today: TODAY,
  closed: false,
  editable: true,
  meals: [
    { meal: "breakfast", has_plan: false, entries: [] },
    {
      meal: "lunch",
      has_plan: false,
      entries: [
        entry("e1", "lunch", "Chicken breast", true),
        entry("e2", "lunch", "Cooked rice", true),
        entry("e3", "lunch", "Cucumber", true),
      ],
    },
    { meal: "dinner", has_plan: false, entries: [entry("e4", "dinner", "Product A", false)] },
  ],
};

async function renderLogScreen(sheet: unknown): Promise<string> {
  const fetchFn: FetchLike = async () => new Response(JSON.stringify(sheet), { status: 200 });
  const result = await createLogApi(fetchFn, () => "run-1").getDayLog(TODAY);
  if (result.kind !== "ok") throw new Error("expected ok");
  const state: LogState = { today: TODAY, day: result.day, forms: {}, edits: {}, error: null };
  return renderToString(
    <LogView
      state={state}
      products={[]}
      dishes={[]}
      busy={false}
      onForm={noop}
      onSubmit={noop}
      onEdit={noop}
      onChange={noop}
      onRemove={noop}
      onConfirm={noop}
      onEarlier={noop}
      onLater={noop}
      onBack={noop}
    />,
  );
}

describe("the assistant marker on the log screen", () => {
  // cites: REQ-026/AC-003
  it("shows 'added by assistant' on the three assistant entries and none on the entry logged on a screen", async () => {
    const html = await renderLogScreen(SHEET);
    for (const id of ["e1", "e2", "e3"]) {
      expect(html).toContain(`data-testid="log-assistant-mark-${id}"`);
    }
    expect(html).not.toContain('data-testid="log-assistant-mark-e4"');
    expect(html.match(/added by assistant/g)?.length).toBe(3);
  });

  // cites: REQ-026/AC-003
  it("shows no marker on an entry whose by_assistant is false", async () => {
    const sheet = {
      ...SHEET,
      meals: [{ meal: "lunch", has_plan: false, entries: [{ ...entry("e5", "lunch", "Product B", false), by_assistant: false }] }],
    };
    const html = await renderLogScreen(sheet);
    expect(html).toContain('data-testid="log-entry-row-e5"');
    expect(html).not.toContain("added by assistant");
  });
});
