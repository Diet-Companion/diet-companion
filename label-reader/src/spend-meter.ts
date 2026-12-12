/** The model and token counts of one call that got a reply (ADR-035). */
export interface SpendUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/**
 * The SpendMeter seam (ADR-035/C-021). CMP-002 implements it and gives it to the providers at construction;
 * this package imports nothing from CMP-002.
 */
export interface SpendMeter {
  /** False when the month's spend is at or above the stop figure. In this slice only converse() asks. */
  allow(): Promise<boolean>;
  /** Records one call that got a reply. */
  record(usage: SpendUsage): Promise<void>;
}

/** The meter of a provider built without one: allows every call and records nothing. */
export const noSpendMeter: SpendMeter = {
  allow: async () => true,
  record: async () => undefined,
};

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Reads the usage of a reply body the provider answered with 2xx. Undefined when the body is not a JSON object. */
export function usageOfReply(raw: string, model: string): SpendUsage | undefined {
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof reply !== "object" || reply === null) return undefined;
  const usage = (reply as { usage?: unknown }).usage;
  const u = (typeof usage === "object" && usage !== null ? usage : {}) as Record<string, unknown>;
  return {
    model,
    inputTokens: count(u["input_tokens"]),
    outputTokens: count(u["output_tokens"]),
    cacheReadInputTokens: count(u["cache_read_input_tokens"]),
    cacheCreationInputTokens: count(u["cache_creation_input_tokens"]),
  };
}
