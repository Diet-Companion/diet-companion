import { describe, expect, it } from "vitest";
import { ConfigError } from "../server-config.js";
import { parsePriceTable, parseSpendConfig, PRICES_VARIABLE } from "./prices.js";
import { buildProviders } from "./providers.js";
import { InMemorySpendStore } from "./spend-store.js";

const TABLE = JSON.stringify({ "test-model": { input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } });
const KEYED = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: "test-model" };

function message(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
  }
  return "";
}

describe("spend configuration", () => {
  // cites: ADR-035/C-025
  it("parses the price table from MODEL_PRICES", () => {
    const prices = parsePriceTable(TABLE);
    expect(prices["test-model"]?.input).toBe(2_000_000);
  });

  // cites: ADR-035/C-025
  it("fails start-up naming only the variable when MODEL_PRICES is missing or invalid with a key set", () => {
    const bad = [
      undefined,
      "",
      "not json",
      "[]",
      '{"test-model":{"input":1}}',
      '{"test-model":{"input":-1,"output":0,"cacheRead":0,"cacheWrite":0}}',
    ];
    for (const value of bad) {
      const text = message(() => parseSpendConfig({ ...KEYED, MODEL_PRICES: value }));
      expect(text).toContain(PRICES_VARIABLE);
      expect(text).not.toContain("test-key");
      expect(text).not.toContain("not json");
    }
  });

  // cites: ADR-035/C-025
  it("fails start-up when the model in use is missing from the table", () => {
    const text = message(() => parseSpendConfig({ ...KEYED, ANTHROPIC_MODEL: "other-model", MODEL_PRICES: TABLE }));
    expect(text).toContain(PRICES_VARIABLE);
  });

  // cites: ADR-035/C-025
  it("changes nothing without a key", () => {
    expect(parseSpendConfig({})).toBeUndefined();
    expect(parseSpendConfig({ ANTHROPIC_API_KEY: "  ", MODEL_PRICES: "not json" })).toBeUndefined();
    const deps = { store: new InMemorySpendStore("UTC"), clock: () => new Date(), newId: () => "id", log: () => undefined };
    expect(buildProviders({}, undefined, deps)).toEqual({});
  });

  // cites: ADR-035/C-021
  it("builds every provider with the backend meter, so a label call adds a spend row", async () => {
    const store = new InMemorySpendStore("UTC");
    const config = parseSpendConfig({ ...KEYED, MODEL_PRICES: TABLE });
    const labelJson = JSON.stringify({ name: null, shop: null, brand: null, calories: null, protein: null, fat: null });
    const reply = {
      content: [{ type: "text", text: labelJson }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const providers = buildProviders(KEYED, config, {
      store,
      clock: () => new Date("2026-12-15T10:00:00Z"),
      newId: () => "row-1",
      log: () => undefined,
      fetchFn: async () => ({ status: 200, text: async () => JSON.stringify(reply) }),
    });
    expect(providers.lookupProvider).toBeDefined();
    expect(providers.completeProvider).toBeDefined();
    expect(providers.conversationProvider).toBeDefined();
    await providers.labelProvider?.readLabel(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.costMicroUsd).toBe(2000);
  });
});
