import { describe, expect, it } from "vitest";
import { ConfigError } from "../server-config.js";
import { costMicroUsd, loadPriceTable, parsePriceTable } from "./prices.js";

const TABLE = JSON.stringify({
  "test-model": { input: 3000000, output: 15000000, cache_read: 300000, cache_write: 3750000 },
});
const KEY = { ANTHROPIC_API_KEY: "test-key" };

describe("the price table in configuration", () => {
  // cites: ADR-035/C-025
  it("reads the table from MODEL_PRICES when a key is set", () => {
    const table = loadPriceTable({ ...KEY, ANTHROPIC_MODEL: "test-model", MODEL_PRICES: TABLE });
    expect(table?.get("test-model")).toEqual({ input: 3000000, output: 15000000, cacheRead: 300000, cacheWrite: 3750000 });
  });

  // cites: ADR-035/C-025
  it("changes nothing without a key, even when MODEL_PRICES is invalid", () => {
    expect(loadPriceTable({ MODEL_PRICES: "not json" })).toBeUndefined();
    expect(loadPriceTable({})).toBeUndefined();
  });

  // cites: ADR-035/C-025
  it("refuses to start naming only the variable when MODEL_PRICES is missing or invalid", () => {
    const bad = [
      undefined,
      "",
      "not json",
      "[]",
      "{}",
      '{"test-model":{"input":1}}',
      '{"test-model":{"input":-1,"output":1,"cache_read":1,"cache_write":1}}',
    ];
    for (const prices of bad) {
      let message = "";
      try {
        loadPriceTable({ ...KEY, ANTHROPIC_MODEL: "test-model", MODEL_PRICES: prices });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message).toBe("MODEL_PRICES is missing or not valid");
    }
  });

  // cites: ADR-035/C-025
  it("refuses to start when the configured model is missing from the table", () => {
    expect(() => loadPriceTable({ ...KEY, ANTHROPIC_MODEL: "other-model", MODEL_PRICES: TABLE })).toThrow(
      "MODEL_PRICES has no entry for the configured model",
    );
    expect(() => loadPriceTable({ ...KEY, MODEL_PRICES: TABLE })).toThrow(ConfigError);
  });

  // cites: ADR-035/C-023
  it("costs a reply in whole micro-dollars, rounded up, and never prices a missing model at zero", () => {
    const table = parsePriceTable(TABLE)!;
    const usage = {
      model: "test-model",
      inputTokens: 1,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    expect(costMicroUsd(table, usage)).toBe(3);
    expect(costMicroUsd(table, { ...usage, inputTokens: 1000000, outputTokens: 1000000 })).toBe(18000000);
    expect(() => costMicroUsd(table, { ...usage, model: "other-model" })).toThrow();
  });
});
