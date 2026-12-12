import { DEFAULT_MODEL, type SpendUsage } from "@diet-companion/label-reader";
import { ConfigError } from "../server-config.js";

/** The environment variable that holds the price table (ADR-035/C-025). */
export const PRICES_VARIABLE = "MODEL_PRICES";

/** Micro-dollars per million tokens, for each kind of token (ADR-035/C-023, C-025). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

function invalid(): ConfigError {
  return new ConfigError(`${PRICES_VARIABLE} must be a JSON object with the prices of each model, in micro-dollars per million tokens`);
}

function price(entry: Record<string, unknown>, name: string): number {
  const value = entry[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

/**
 * Parses MODEL_PRICES: {"<model>": {"input": n, "output": n, "cache_read": n, "cache_write": n}}, each a whole number of
 * micro-dollars per million tokens. Throws a ConfigError that names the variable only, never its content.
 */
export function parseModelPrices(raw: string | undefined): PriceTable {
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
    const e = entry as Record<string, unknown>;
    table[model] = {
      input: price(e, "input"),
      output: price(e, "output"),
      cacheRead: price(e, "cache_read"),
      cacheWrite: price(e, "cache_write"),
    };
  }
  if (Object.keys(table).length === 0) throw invalid();
  return table;
}

/**
 * The price table of the production entry. Without ANTHROPIC_API_KEY nothing is read and the table is empty. With a key,
 * a missing or invalid MODEL_PRICES, or a configured model the table lacks, is a start-up error, never a zero cost.
 */
export function loadModelPrices(env: Record<string, string | undefined>): PriceTable {
  if (!env.ANTHROPIC_API_KEY?.trim()) return {};
  const table = parseModelPrices(env[PRICES_VARIABLE]);
  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
  if (!Object.hasOwn(table, model)) {
    throw new ConfigError(`${PRICES_VARIABLE} has no price for the configured model`);
  }
  return table;
}

/** The cost of one call in whole micro-dollars. A model missing from the table is an error, not a zero cost. */
export function costMicroUsd(prices: PriceTable, usage: SpendUsage): number {
  const p = Object.hasOwn(prices, usage.model) ? prices[usage.model] : undefined;
  if (p === undefined) throw new Error("no price for the model of a recorded call");
  const total =
    usage.inputTokens * p.input +
    usage.outputTokens * p.output +
    usage.cacheReadInputTokens * p.cacheRead +
    usage.cacheCreationInputTokens * p.cacheWrite;
  return Math.round(total / 1_000_000);
}
