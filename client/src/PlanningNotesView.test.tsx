import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanningNotesView } from "./PlanningNotesView";
import type { NotesState } from "./planningNotesLogic";

const noop = () => undefined;
const WIDE = String.fromCodePoint(0x1f600);

function render(state: NotesState): string {
  return renderToString(<PlanningNotesView state={state} onChange={noop} onSave={noop} onBack={noop} />);
}

describe("planning notes view", () => {
  // cites: REQ-023/AC-001
  it("offers the stable ids and shows the saved text in the field", () => {
    const html = render({ text: "I swim on Tuesdays and Thursdays in the evening", saved: false, error: null });
    for (const id of ["screen", "text", "count", "save", "back"]) {
      expect(html).toContain(`data-testid="planning-notes-${id}"`);
    }
    expect(html).toContain("I swim on Tuesdays and Thursdays in the evening");
    expect(html).not.toContain("planning-notes-saved");
    expect(html).not.toContain("planning-notes-error");
  });

  // cites: REQ-023/AC-004
  it("shows the count in code points as N / 5000 with data-length", () => {
    const html = render({ text: WIDE.repeat(5000), saved: false, error: null });
    expect(html).toContain('data-length="5000"');
    expect(html).toContain("5000 / 5000");
    expect(html).not.toContain("maxLength");
    expect(html).not.toContain("maxlength");
  });

  // cites: REQ-023/AC-001
  it("shows the count of empty text as 0 / 5000", () => {
    const html = render({ text: "", saved: false, error: null });
    expect(html).toContain('data-length="0"');
    expect(html).toContain("0 / 5000");
  });

  // cites: REQ-023/AC-001
  it("shows planning-notes-saved after a save", () => {
    const html = render({ text: "x", saved: true, error: null });
    expect(html).toContain('data-testid="planning-notes-saved"');
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("shows planning-notes-error with its code and keeps the typed text", () => {
    const html = render({ text: "my typed text", saved: false, error: { code: "notes.too_long", max: 5000, length: 5001 } });
    expect(html).toContain('data-testid="planning-notes-error"');
    expect(html).toContain('data-code="notes.too_long"');
    expect(html).toContain("my typed text");
    expect(html).not.toContain("planning-notes-saved");
  });
});
