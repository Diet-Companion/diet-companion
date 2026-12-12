/**
 * The spend meter seam of CMP-003 (ADR-035/C-021, ADR-044 option a). The label reader defines the interface and
 * imports nothing from backend/. The backend meter (a later slice) implements it. Token counts only: prices and
 * costs live in the backend.
 */

/** Token counts of one provider reply. */
export interface SpendUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface SpendMeter {
  /** Asked before a call that is guarded (converse only). false refuses the call: no request is sent. */
  allow(): Promise<boolean>;
  /** Receives the usage of a call that got a reply. */
  record(usage: SpendUsage): Promise<void>;
}

/** The meter every provider uses until a backend meter is passed: allow() always passes and record() keeps nothing. */
export const UNMETERED: SpendMeter = {
  async allow(): Promise<boolean> {
    return true;
  },
  async record(): Promise<void> {
    return undefined;
  },
};

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Reads the usage of a raw provider reply. A missing or unreadable usage is all zeros. */
export function usageOfReply(raw: string): SpendUsage {
  let usage: Record<string, unknown> = {};
  try {
    const reply: unknown = JSON.parse(raw);
    if (typeof reply === "object" && reply !== null) {
      const u = (reply as { usage?: unknown }).usage;
      if (typeof u === "object" && u !== null) usage = u as Record<string, unknown>;
    }
  } catch {
    usage = {};
  }
  return {
    inputTokens: count(usage["input_tokens"]),
    outputTokens: count(usage["output_tokens"]),
    cacheReadInputTokens: count(usage["cache_read_input_tokens"]),
    cacheCreationInputTokens: count(usage["cache_creation_input_tokens"]),
  };
}

/** Reports a usage to the meter. A meter fault never loses the provider's reply. */
export async function recordSafely(meter: SpendMeter, usage: SpendUsage): Promise<void> {
  try {
    await meter.record(usage);
  } catch {
    // The reply is already paid for; the call goes on.
  }
}

/** Reports the usage found in a raw reply. */
export async function recordUsage(meter: SpendMeter, raw: string): Promise<void> {
  await recordSafely(meter, usageOfReply(raw));
}
