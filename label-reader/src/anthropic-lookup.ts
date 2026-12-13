import {
  DEFAULT_MODEL,
  LabelProviderError,
  type FetchLike,
  type FetchResponse,
  type ProviderHttpDetail,
} from "./anthropic-provider.js";
import type { LookupValues, ProductLookupProvider } from "./index.js";
import { UNMETERED, recordUsage, type SpendMeter } from "./spend-meter.js";

// This package builds with `types: []` and no DOM lib, so the two globals it uses are declared here.
declare function fetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: unknown },
): Promise<FetchResponse>;
declare const AbortSignal: { timeout(ms: number): unknown };

export interface AnthropicLookupProviderOptions {
  /** The provider key, the same one label reading uses (ADR-022/C-001). Comes from the environment; never logged. */
  apiKey: string;
  /** Default claude-sonnet-5-5: the model family label reading uses (ADR-022/C-010). */
  model?: string;
  /** Default https://api.anthropic.com. */
  baseUrl?: string;
  /** Default 60000. One attempt only, no retries (ADR-022/C-006). */
  timeoutMs?: number;
  fetchFn?: FetchLike;
  /**
   * Asked first on every call (a refusal throws provider.budget_stopped and sends no request) and given the usage of
   * every call that got a reply (ADR-035/C-021). Default: the unmetered meter.
   */
  meter?: SpendMeter;
  /**
   * Receives the run id and an outcome code and, for an HTTP failure, the status, error type and request id:
   * never the name, the key, the request body or the provider's reply (ADR-022/C-002).
   */
  log?: (message: string) => void;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TOKENS = 4096;

/** The basic web search tool: called direct, no dynamic filtering (ADR-022/C-010), at most 3 searches (C-011). */
export const LOOKUP_SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 3 } as const;

/** The fixed instruction. With the trimmed name it is all the provider receives (ADR-022/C-002). */
export const LOOKUP_INSTRUCTION =
  "Use web search to find the nutrition values of the food product named below. " +
  "Report calories (kcal), protein (g) and fat (g) per 100 g and, if found, carbohydrate (g), sugars (g), " +
  "fibre (g) and salt (g) per 100 g. " +
  "Never estimate or guess: use null for any value you did not find. " +
  "Reply with only one JSON object with the keys calories, protein, fat, carbohydrate, sugars, fibre and salt.";

const VALUE_KEYS = ["calories", "protein", "fat", "carbohydrate", "sugars", "fibre", "salt"] as const;

function malformed(): LabelProviderError {
  return new LabelProviderError("provider.malformed", "The provider reply is not valid lookup values.");
}

/** Logged tokens must be short and made of safe characters, so free text can never reach the log. */
function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

function isTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) return false;
  const name = (error as { name: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/** Reads the status, the error type and the request id of a non-2xx answer. Never throws, never keeps the message. */
async function httpDetail(response: FetchResponse): Promise<ProviderHttpDetail> {
  const detail: ProviderHttpDetail = { status: response.status };
  let requestId: string | undefined;
  try {
    requestId = safeToken(response.headers?.get("request-id"));
  } catch {
    requestId = undefined;
  }
  try {
    const parsed: unknown = JSON.parse(await response.text());
    if (typeof parsed === "object" && parsed !== null) {
      const body = parsed as { error?: unknown; request_id?: unknown };
      if (typeof body.error === "object" && body.error !== null) {
        detail.errorType = safeToken((body.error as { type?: unknown }).type);
      }
      requestId = safeToken(body.request_id) ?? requestId;
    }
  } catch {
    // A missing, unreadable or non-JSON body still reports the status.
  }
  if (requestId !== undefined) detail.requestId = requestId;
  return detail;
}

/**
 * Finds the JSON the model wrote. The reply must have stopped at end_turn. Thinking, search call and search
 * result blocks are ignored; the answer is the last JSON object in the text blocks.
 */
function extractLookupJson(text: string): unknown {
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    throw malformed();
  }
  if (typeof reply !== "object" || reply === null) throw malformed();
  const { content, stop_reason: stopReason } = reply as { content?: unknown; stop_reason?: unknown };
  if (stopReason !== "end_turn" || !Array.isArray(content)) throw malformed();
  let joined = "";
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") joined += b.text;
  }
  const start = joined.lastIndexOf("{");
  const end = joined.lastIndexOf("}");
  if (start < 0 || end < start) throw malformed();
  try {
    return JSON.parse(joined.slice(start, end + 1));
  } catch {
    throw malformed();
  }
}

/** Builds LookupValues. A missing key or null is not found; a wrong type or a negative number is a failure. */
function checkValues(input: unknown): LookupValues {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw malformed();
  const record = input as Record<string, unknown>;
  const values: LookupValues = {
    calories: null,
    protein: null,
    fat: null,
    carbohydrate: null,
    sugars: null,
    fibre: null,
    salt: null,
  };
  for (const key of VALUE_KEYS) {
    const v = record[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw malformed();
    values[key] = v;
  }
  return values;
}

/** The Claude lookup by name (ADR-022 a). One request per lookup: no retries (ADR-022/C-006). */
export function createAnthropicLookupProvider(options: AnthropicLookupProviderOptions): ProductLookupProvider {
  if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") {
    throw new LabelProviderError("provider.config", "The provider key is not set.");
  }
  const apiKey = options.apiKey;
  const model = options.model && options.model !== "" ? options.model : DEFAULT_MODEL;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const send: FetchLike = options.fetchFn ?? fetch;
  const meter = options.meter ?? UNMETERED;
  const log = options.log ?? (() => undefined);

  async function search(name: string): Promise<LookupValues> {
    // Asked first, before anything is built or sent: a refusal sends no request (ADR-035/C-021).
    if (!(await meter.allow())) {
      throw new LabelProviderError("provider.budget_stopped", "The spend meter stopped the call.");
    }
    // Same request conventions as label reading: no temperature, top_p or top_k, no thinking type "disabled".
    const body = JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      thinking: { type: "between_tools" },
      tools: [LOOKUP_SEARCH_TOOL],
      messages: [{ role: "user", content: `${LOOKUP_INSTRUCTION}\n\nProduct name: ${name}` }],
    });
    let response: FetchResponse;
    try {
      response = await send(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isTimeout(error)) throw new LabelProviderError("provider.timeout", "The provider call timed out.");
      throw new LabelProviderError("provider.unreachable", "The provider could not be reached.");
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = await httpDetail(response);
      throw new LabelProviderError("provider.http", `The provider answered status ${response.status}.`, detail);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (isTimeout(error)) throw new LabelProviderError("provider.timeout", "The provider call timed out.");
      throw new LabelProviderError("provider.unreachable", "The provider reply could not be read.");
    }
    await recordUsage(meter, text);
    return checkValues(extractLookupJson(text));
  }

  return {
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      const id = safeToken(runId) ?? "none";
      try {
        const values = await search(name.trim());
        log(`product.lookup run_id=${id} outcome=ok`);
        return values;
      } catch (error) {
        const code = error instanceof LabelProviderError ? error.code : "provider.unreachable";
        let line = `product.lookup run_id=${id} outcome=${code}`;
        const detail = error instanceof LabelProviderError ? error.detail : undefined;
        if (detail) {
          line += ` status=${detail.status}`;
          if (detail.errorType) line += ` error_type=${detail.errorType}`;
          if (detail.requestId) line += ` provider_request_id=${detail.requestId}`;
        }
        log(line);
        throw error;
      }
    },
  };
}
