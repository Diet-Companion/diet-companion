import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { OPEN } from "./targets";

const signedIn = { getItem: () => "1", setItem: () => undefined, removeItem: () => undefined };

describe("home screen planning notes button", () => {
  // cites: REQ-023/AC-001
  it("offers the open-planning-notes button next to the other big buttons", () => {
    const html = renderToString(<App storage={signedIn} initialGate={OPEN} />);
    expect(html).toContain('data-testid="open-planning-notes"');
    expect(html).toContain("Planning notes");
    expect(html).toContain('data-testid="open-shopping-plan"');
    expect(html).not.toContain('data-testid="planning-notes-screen"');
  });
});
