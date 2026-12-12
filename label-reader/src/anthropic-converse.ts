import { DEFAULT_MODEL, LabelProviderError, type FetchLike, type FetchResponse } from "./anthropic-provider.js";
import { noSpendMeter, usageOfReply, type SpendMeter } from "./spend-meter.js";

// This package builds with `types: []` and no DOM lib, so the two globals it uses are declared here.
declare function fetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: unknown },
): Promise<FetchResponse>;
declare const AbortSignal: { timeout(ms: number): unknown };

/** The outcome codes of a failed call, the same five as complete() (ADR-044/C-005). */
export type ConverseOutcomeCode =
  | "provider.timeout"
  | "provider.unreachable"
  | "provider.http"
  | "provider.config"
  | "provider.malformed";

/** A content block of a reply, exactly as received (thinking blocks and signatures included). */
export type ConverseBlock = Record<string, unknown>;

/** What one call sends. Forwarded without reading or changing it (ADR-044/C-001). */
export interface ConverseRequest {
  system: string;
  tools: readonly unknown[];
  messages: readonly unknown[];
}

/** Token counts of one reply. The spend meter uses them. */
export interface ConverseUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export type ConverseResult =
  | { ok: true; content: ConverseBlock[]; stopReason: string; usage: ConverseUsage }
  | { ok: false; code: ConverseOutcomeCode };

/**
 * The seam (ADR-044/C-008): replaced in tests by the fake of the testing entry. converse() throws a LabelProviderError
 * with code provider.budget_stopped, and sends no request, when the meter refuses (ADR-035/C-021).
 */
export interface ConversationProvider {
  converse(request: ConverseRequest, runId: string | undefined, deadlineMs: number): Promise<ConverseResult>;
}

export interface AnthropicConversationOptions {
  /** The provider key. Comes from hosting secret configuration; never logged (ADR-005/C-001). */
  apiKey: string;
  /** Default DEFAULT_MODEL, a model outside the ZDR-excluded Covered Models (ADR-044/C-009). */
  model?: string;
  /** Default https://api.anthropic.com. A recorded mock can replace it. */
  baseUrl?: string;
  fetchFn?: FetchLike;
  /** Receives one line per call: the run id and an outcome code only (ADR-044/C-007). */
  log?: (message: string) => void;
  /** Asked before every call and told the usage after it (ADR-035/C-021). Default: allows every call. */
  meter?: SpendMeter;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * One reply may hold several tool_use blocks, and thinking counts toward max_tokens. complete() uses 8192 for one
 * JSON answer of 2,000 to 4,000 tokens. 16384 leaves room for a few thousand thinking tokens, about eight tool
 * calls of a few hundred tokens each and some text. A reply cut off at max_tokens comes back with that stop reason
 * and the loop decides what it means.
 */
export const CONVERSE_MAX_TOKENS = 16384;

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

function isTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) return false;
  const name = (error as { name: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function fail(code: ConverseOutcomeCode): ConverseResult {
  return { ok: false, code };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Reads the reply: a content array and a string stop reason. The blocks are returned as received. */
function readReply(raw: string): ConverseResult {
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return fail("provider.malformed");
  }
  if (typeof reply !== "object" || reply === null) return fail("provider.malformed");
  const { content, stop_reason: stopReason, usage } = reply as {
    content?: unknown;
    stop_reason?: unknown;
    usage?: unknown;
  };
  if (!Array.isArray(content) || typeof stopReason !== "string") return fail("provider.malformed");
  const u = (typeof usage === "object" && usage !== null ? usage : {}) as Record<string, unknown>;
  return {
    ok: true,
    content: content as ConverseBlock[],
    stopReason,
    usage: {
      inputTokens: count(u["input_tokens"]),
      outputTokens: count(u["output_tokens"]),
      cacheReadInputTokens: count(u["cache_read_input_tokens"]),
      cacheCreationInputTokens: count(u["cache_creation_input_tokens"]),
    },
  };
}

/**
 * The conversation call (ADR-044 option a, CMP-003). One attempt, no retries. The system text, the tools and the
 * messages are forwarded as received and the reply's blocks are returned as received. Same request conventions as
 * complete(): no temperature, top_p or top_k, thinking between_tools. The tools and the system text come first, with
 * one cache breakpoint after the system text so that prompt caching applies to both (ADR-044/C-009).
 */
export function createAnthropicConversation(options: AnthropicConversationOptions): ConversationProvider {
  const model = options.model && options.model !== "" ? options.model : DEFAULT_MODEL;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const send: FetchLike = options.fetchFn ?? fetch;
  const log = options.log ?? (() => undefined);
  const meter = options.meter ?? noSpendMeter;

  async function attempt(request: ConverseRequest, deadlineMs: number): Promise<ConverseResult> {
    if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") return fail("provider.config");
    if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
      return fail("provider.timeout");
    }
    const body = JSON.stringify({
      model,
      max_tokens: CONVERSE_MAX_TOKENS,
      thinking: { type: "between_tools" },
      tools: request.tools,
      system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
      messages: request.messages,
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
    // A reply that got here cost money, usable or not (ADR-035/C-021).
    const usage = usageOfReply(raw, model);
    if (usage) await meter.record(usage);
    return readReply(raw);
  }

  return {
    async converse(request, runId, deadlineMs): Promise<ConverseResult> {
      const id = safeToken(runId) ?? "none";
      // A refusal sends no request (ADR-035/C-021, C-022).
      if (!(await meter.allow())) {
        log(`converse run_id=${id} outcome=provider.budget_stopped`);
        throw new LabelProviderError("provider.budget_stopped", "The month's model budget is used up.");
      }
      const result = await attempt(request, deadlineMs);
      log(`converse run_id=${id} outcome=${result.ok ? "ok" : result.code}`);
      return result;
    },
  };
}
