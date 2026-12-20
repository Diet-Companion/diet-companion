import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoriesView, type MemoriesViewProps } from "./MemoriesView";
import type { Memory } from "./memoriesApi";

const noop = () => undefined;
const TUNA: Memory = { id: "m1", text: "tuna at most twice a week", origin: "stated", created_at: "2026-12-01T09:00:00.000Z" };
const OTHER: Memory = { id: "m2", text: "no dairy at dinner", origin: "stated", created_at: "2026-12-02T09:00:00.000Z" };

function html(over: Partial<MemoriesViewProps> = {}): string {
  return renderToString(
    <MemoriesView
      items={[TUNA, OTHER]}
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

describe("memory page delete question", () => {
  // cites: REQ-032/AC-022
  it("shows the text, the question, the warning and both choices, and keeps the memory listed", () => {
    const out = html({ confirming: "m1" });
    expect(out).toContain('data-testid="memory-delete-question"');
    expect(out).toContain("Delete this memory?");
    expect(out).toContain("can&#x27;t be brought back");
    expect(out).toContain('data-testid="memory-delete-yes"');
    expect(out).toContain('data-testid="memory-delete-keep"');
    expect(out).toContain("tuna at most twice a week");
    expect(out.match(/data-testid="memory-item"/g)).toHaveLength(2);
  });

  // cites: REQ-032/AC-022
  it("asks only for the memory whose Delete was tapped", () => {
    const out = html({ confirming: "m1" });
    expect(out.match(/data-testid="memory-delete-question"/g)).toHaveLength(1);
    expect(out.match(/data-testid="memory-delete"/g)).toHaveLength(1);
  });

  // cites: REQ-032/AC-023, REQ-032/AC-025
  it("shows no question and lists every memory when nothing is being confirmed", () => {
    const out = html({ confirming: null });
    expect(out).not.toContain("memory-delete-question");
    expect(out).toContain("tuna at most twice a week");
    expect(out).toContain("no dairy at dinner");
  });
});
