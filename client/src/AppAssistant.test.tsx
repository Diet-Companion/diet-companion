import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { OPEN } from "./targets";

const signedIn = { getItem: () => "1", setItem: () => undefined, removeItem: () => undefined };

describe("home screen assistant button", () => {
  // cites: REQ-033/AC-026
  it("offers the open-assistant button and not the chat screen itself", () => {
    const html = renderToString(<App storage={signedIn} initialGate={OPEN} />);
    expect(html).toContain('data-testid="open-assistant"');
    expect(html).toContain("Assistant");
    expect(html).toContain('data-testid="open-planning-notes"');
    expect(html).not.toContain('data-testid="assistant-screen"');
  });
});
