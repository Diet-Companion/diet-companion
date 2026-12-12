/**
 * The spend seam of CMP-003 (ADR-035/C-021). CMP-002 implements it; this package imports nothing from backend/.
 * allow() is asked before a conversation call, and record() receives the usage of every call that got a reply.
 */

/** Token counts of one reply, with the model that answered. The price table of CMP-002 is keyed by model. */
export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface SpendMeter {
  /** False when the month total is at or above the stop figure. */
  allow(): Promise<boolean>;
  record(usage: ModelUsage): Promise<void>;
}

/** Thrown by converse() when allow() refuses. No request was sent (ADR-035/C-021). */
export class BudgetStoppedError extends Error {
  readonly code = "provider.budget_stopped" as const;
  constructor() {
    super("The monthly model budget is used up.");
    this.name = "BudgetStoppedError";
  }
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Reports the usage of a reply that arrived (any 2xx body, even one that later fails its checks, because it was paid
 * for). A body that is not a JSON object has no usage and is skipped. A meter that fails never fails the call:
 * onFailure lets the caller log an outcome code.
 */
export async function recordReply(
  meter: SpendMeter | undefined,
  model: string,
  raw: string,
  onFailure: () => void,
): Promise<void> {
  if (meter === undefined) return;
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof reply !== "object" || reply === null) return;
  const usage = (reply as { usage?: unknown }).usage;
  const u = (typeof usage === "object" && usage !== null ? usage : {}) as Record<string, unknown>;
  try {
    await meter.record({
      model,
      inputTokens: count(u["input_tokens"]),
      outputTokens: count(u["output_tokens"]),
      cacheReadInputTokens: count(u["cache_read_input_tokens"]),
      cacheCreationInputTokens: count(u["cache_creation_input_tokens"]),
    });
  } catch {
    onFailure();
  }
}
