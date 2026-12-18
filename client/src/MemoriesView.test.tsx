import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoriesView, type MemoriesViewProps } from "./MemoriesView";
import type { Memory } from "./memoriesApi";

const noop = () => undefined;
const mem = (id: string, text: string, day: string): Memory => ({ id, text, origin: "stated", created_at: `${day}T09:00:00.000Z` });
// Made up, handed over oldest first as listMemories does.
const ITEMS = [mem("a", "oldest fact", "2026-12-01"), mem("b", "middle fact", "2026-12-05"), mem("c", "newest fact", "2026-12-09")];

function html(over: Partial<MemoriesViewProps> = {}): string {
  return renderToString(
    <MemoriesView
      items={ITEMS}
      editing={null}
      error={null}
      onEdit={noop}
      onChange={noop}
      onSave={noop}
      onCancel={noop}
      onDelete={noop}
      onBack={noop}
      {...over}
    />,
  );
}

describe("memory page view", () => {
  // cites: REQ-032/AC-010
  it("shows the memories newest first", () => {
    const out = html();
    expect(out.indexOf("newest fact")).toBeLessThan(out.indexOf("middle fact"));
    expect(out.indexOf("middle fact")).toBeLessThan(out.indexOf("oldest fact"));
  });

  // cites: REQ-032/AC-010, REQ-032/AC-011
  it("never offers a way to create a memory", () => {
    const out = html();
    expect(out).not.toMatch(/Add memory|New memory|Create memory/i);
    expect(out).toContain('data-testid="memory-edit"');
    expect(out).toContain('data-testid="memory-delete"');
  });

  // cites: REQ-032/AC-011
  it("shows an edit field with the text and the 500 limit", () => {
    const out = html({ editing: { id: "b", text: "tuna at most once a week" } });
    expect(out).toContain('data-testid="memory-text-input"');
    expect(out).toContain("tuna at most once a week");
    expect(out).toContain("24 / 500");
  });

  // cites: REQ-032/AC-011
  it("tells the Owner when a text is too long", () => {
    const out = html({ editing: { id: "b", text: "x" }, error: "too_long" });
    expect(out).toContain('data-code="too_long"');
    expect(out).toContain("at most 500 characters");
  });

  // cites: REQ-032/AC-012
  it("shows an empty page when no memory is left", () => {
    expect(html({ items: [] })).toContain('data-testid="memories-empty"');
  });
});
