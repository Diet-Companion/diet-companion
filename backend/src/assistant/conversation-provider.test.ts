import { describe, expect, it } from "vitest";
import { createConversationProvider } from "./conversation-provider.js";

describe("createConversationProvider", () => {
  // cites: ADR-044/C-009
  it("builds the real conversation call when ANTHROPIC_API_KEY is set", () => {
    const provider = createConversationProvider({ ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: "test-model" }, () => undefined);
    expect(typeof provider?.converse).toBe("function");
  });

  // cites: ADR-044/C-009
  it("builds none without the key, or with a blank key", () => {
    expect(createConversationProvider({}, () => undefined)).toBeUndefined();
    expect(createConversationProvider({ ANTHROPIC_API_KEY: "   " }, () => undefined)).toBeUndefined();
  });

  // cites: ADR-044/C-009
  it("builds the call with a blank model setting", () => {
    const provider = createConversationProvider({ ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: " " }, () => undefined);
    expect(provider).toBeDefined();
  });
});
