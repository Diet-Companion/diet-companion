import { DEFAULT_MODEL, type ModelUsage } from "@diet-companion/label-reader";
import { ConfigError } from "../server-config.js";

/** The setting that holds the price table, as JSON (ADR-035/C-025). */
export const PRICES_VARIABLE = "MODEL_PRICES";

/** Micro-dollars per million tokens, for one model (ADR-035/C-023, C-025). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type PriceTable = ReadonlyMap<string, ModelPrice>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Reads the table: {"<model>": {"input": n, "output": n, "cache_read": n, "cache_write": n}}, each a whole number of
 * micro-dollars per million tokens. Anything else, or an empty table, is undefined.
 */
export function parsePriceTable(raw: string | undefined): PriceTable | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const table = new Map<string, ModelPrice>();
  for (const [model, entry] of Object.entries(value)) {
    if (!isRecord(entry)) return undefined;
    const input = rate(entry["input"]);
    const output = rate(entry["output"]);
    const cacheRead = rate(entry["cache_read"]);
    const cacheWrite = rate(entry["cache_write"]);
    if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
      return undefined;
    }
    table.set(model, { input, output, cacheRead, cacheWrite });
  }
  return table.size === 0 ? undefined : table;
}

/**
 * The production entry's check. Without ANTHROPIC_API_KEY nothing changes and no table is needed. With it, a missing or
 * invalid MODEL_PRICES, or a table without the configured model, throws a ConfigError that names only the variable
 * (ADR-035/C-025). A model missing from the table is never a zero cost.
 */
export function loadPriceTable(env: Record<string, string | undefined>): PriceTable | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  const table = parsePriceTable(env[PRICES_VARIABLE]);
  if (table === undefined) throw new ConfigError(`${PRICES_VARIABLE} is missing or not valid`);
  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
  if (!table.has(model)) throw new ConfigError(`${PRICES_VARIABLE} has no entry for the configured model`);
  return table;
}

/** The cost of one reply in whole micro-dollars, rounded up. A model with no price is an error, never zero. */
export function costMicroUsd(table: PriceTable, usage: ModelUsage): number {
  const price = table.get(usage.model);
  if (price === undefined) throw new Error("no price for the model");
  const total =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    usage.cacheReadInputTokens * price.cacheRead +
    usage.cacheCreationInputTokens * price.cacheWrite;
  return Math.ceil(total / 1_000_000);
}
