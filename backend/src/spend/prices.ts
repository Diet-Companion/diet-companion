import { DEFAULT_MODEL } from "@diet-companion/label-reader";
import { ConfigError } from "../server-config.js";
import type { ModelPrice, PriceTable } from "./meter.js";

/** The deployment setting that holds the price table as JSON (ADR-035/C-025). */
export const PRICES_VARIABLE = "MODEL_PRICES";

const KINDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

function invalid(): ConfigError {
  return new ConfigError(`${PRICES_VARIABLE} must be a JSON object of model prices in micro-dollars per million tokens`);
}

/**
 * Parses MODEL_PRICES: `{"<model>": {"input": n, "output": n, "cacheRead": n, "cacheWrite": n}}`, each n a whole number
 * of micro-dollars per million tokens. Throws ConfigError naming the variable only, never its content.
 */
export function parsePriceTable(raw: string | undefined): PriceTable {
  if (raw === undefined || raw.trim() === "") throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid();
  const table: Record<string, ModelPrice> = {};
  for (const [model, entry] of Object.entries(parsed)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw invalid();
    const record = entry as Record<string, unknown>;
    const price: Record<string, number> = {};
    for (const kind of KINDS) {
      const value = record[kind];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
      price[kind] = value;
    }
    table[model] = price as unknown as ModelPrice;
  }
  return table;
}

export interface SpendConfig {
  prices: PriceTable;
  /** The model every provider calls: ANTHROPIC_MODEL or the default. */
  model: string;
}

/**
 * Reads the spend configuration of the production entry. Without ANTHROPIC_API_KEY it is undefined and nothing changes.
 * With a key, a missing or invalid MODEL_PRICES, or a table without the model in use, is a ConfigError, so the server
 * refuses to start (ADR-035/C-025). A model without a price is never a zero cost.
 */
export function parseSpendConfig(env: Record<string, string | undefined>): SpendConfig | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  const prices = parsePriceTable(env[PRICES_VARIABLE]);
  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
  if (!Object.prototype.hasOwnProperty.call(prices, model)) {
    throw new ConfigError(`${PRICES_VARIABLE} has no entry for the model in use`);
  }
  return { prices, model };
}
