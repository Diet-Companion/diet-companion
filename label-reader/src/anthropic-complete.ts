import { DEFAULT_MODEL, LabelProviderError, type FetchLike, type FetchResponse } from "./anthropic-provider.js";
import { UNMETERED, recordUsage, type SpendMeter } from "./spend-meter.js";

// This package builds with `types: []` and no DOM lib, so the two globals it uses are declared here.
declare function fetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: unknown },
): Promise<FetchResponse>;
declare const AbortSignal: { timeout(ms: number): unknown };

/** The outcome codes of a failed call (ADR-042/C-013). */
export type CompleteOutcomeCode =
  | "provider.timeout"
  | "provider.unreachable"
  | "provider.http"
  | "provider.config"
  | "provider.malformed";

/** The reply text and the stop reason, or an outcome code. CMP-003 never interprets the text (ADR-030/C-018). */
export type CompleteResult =
  | { ok: true; text: string; stopReason: string }
  | { ok: false; code: CompleteOutcomeCode };

/** The seam (ADR-030/C-011): the instruction and the payload are forwarded unread. */
export interface CompleteProvider {
  complete(instruction: string, payload: string, runId: string | undefined, deadlineMs: number): Promise<CompleteResult>;
}

export interface AnthropicCompleterOptions {
  /** The provider key. Comes from hosting secret configuration; never logged (ADR-042/C-001). */
  apiKey: string;
  /** Default claude-sonnet-5-5. */
  model?: string;
  /** Default https://api.anthropic.com. A recorded mock can replace it. */
  baseUrl?: string;
  fetchFn?: FetchLike;
  /**
   * Asked first on every call (a refusal throws provider.budget_stopped and sends no request) and given the usage of
   * every call that got a reply (ADR-035/C-021). Default: the unmetered meter.
   */
  meter?: SpendMeter;
  /** Receives one line per call: the run id and an outcome code only (ADR-030/C-012). */
  log?: (message: string) => void;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * A five-meal JSON answer is 2,000 to 4,000 output tokens (A-084). 8192 doubles the top of that, because thinking
 * counts toward max_tokens and a cut-off reply would stop at max_tokens and be refused as malformed.
 */
export const COMPLETE_MAX_TOKENS = 8192;

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

function isTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) return false;
  const name = (error as { name: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function fail(code: CompleteOutcomeCode): CompleteResult {
  return { ok: false, code };
}

/** Reads the reply: it must stop at end_turn and hold some text. Thinking blocks are ignored. */
function readReply(raw: string): CompleteResult {
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return fail("provider.malformed");
  }
  if (typeof reply !== "object" || reply === null) return fail("provider.malformed");
  const { content, stop_reason: stopReason } = reply as { content?: unknown; stop_reason?: unknown };
  if (stopReason !== "end_turn" || !Array.isArray(content)) return fail("provider.malformed");
  let text = "";
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") text += b.text;
  }
  if (text.trim() === "") return fail("provider.malformed");
  return { ok: true, text, stopReason };
}

/**
 * The generic Claude call (ADR-030 option b, CMP-003). One attempt, no retries, no tools. The instruction is the
 * system text and the payload is the only user message, both exactly as received. Same request conventions as
 * label reading: no temperature, top_p or top_k, thinking between_tools.
 */
export function createAnthropicCompleter(options: AnthropicCompleterOptions): CompleteProvider {
  const model = options.model && options.model !== "" ? options.model : DEFAULT_MODEL;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const send: FetchLike = options.fetchFn ?? fetch;
  const meter = options.meter ?? UNMETERED;
  const log = options.log ?? (() => undefined);

  async function attempt(instruction: string, payload: string, deadlineMs: number): Promise<CompleteResult> {
    if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") return fail("provider.config");
    if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
      return fail("provider.timeout");
    }
    const body = JSON.stringify({
      model,
      max_tokens: COMPLETE_MAX_TOKENS,
      thinking: { type: "between_tools" },
      system: instruction,
      messages: [{ role: "user", content: payload }],
    });
    let response: FetchResponse;
    try {
      response = await send(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body,
        signal: AbortSignal.timeout(deadlineMs),
      });
    } catch (error) {
      return fail(isTimeout(error) ? "provider.timeout" : "provider.unreachable");
    }
    if (response.status < 200 || response.status >= 300) return fail("provider.http");
    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      return fail(isTimeout(error) ? "provider.timeout" : "provider.unreachable");
    }
    await recordUsage(meter, raw);
    return readReply(raw);
  }

  return {
    async complete(instruction, payload, runId, deadlineMs): Promise<CompleteResult> {
      const id = safeToken(runId) ?? "none";
      if (!(await meter.allow())) {
        log(`complete run_id=${id} outcome=provider.budget_stopped`);
        throw new LabelProviderError("provider.budget_stopped", "The spend meter stopped the call.");
      }
      const result = await attempt(instruction, payload, deadlineMs);
      log(`complete run_id=${id} outcome=${result.ok ? "ok" : result.code}`);
      return result;
    },
  };
}
