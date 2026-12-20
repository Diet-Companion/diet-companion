/**
 * Candidate values read from a label photo, per 100 g (CMP-003, IF-001 NewProduct).
 * A field is null when the provider did not recognise it.
 */
export interface LabelValues {
  name: string | null;
  shop: string | null;
  calories: number | null;
  protein: number | null;
  fat: number | null;
  brand: string | null;
}

/**
 * The provider seam: read a label photo into nutrient values.
 * Implemented by the Claude provider; tests pass a fake (AGENTS.md).
 * The photo is held in memory for the call only.
 */
export interface LabelProvider {
  /** `deadlineMs`, when given, is the time left of the caller's deadline: the call never waits longer (ADR-055/C-001). */
  readLabel(photo: Uint8Array, runId?: string, deadlineMs?: number): Promise<LabelValues>;
}

/**
 * Values a lookup by name found, per 100 g (CMP-003, ADR-022). A field is null when nothing was found for it.
 * Calories are kcal; the others are grams.
 */
export interface LookupValues {
  calories: number | null;
  protein: number | null;
  fat: number | null;
  carbohydrate: number | null;
  sugars: number | null;
  fibre: number | null;
  salt: number | null;
}

/**
 * The lookup seam (ADR-022/C-003): look a product up by its trimmed name. A failure throws a LabelProviderError.
 * The Claude provider implements it; tests pass the fake from the testing entry.
 */
export interface ProductLookupProvider {
  lookupProduct(name: string, runId?: string): Promise<LookupValues>;
}

export {
  DEFAULT_MODEL,
  LabelProviderError,
  createAnthropicLabelProvider,
  sniffMediaType,
  type AnthropicLabelProviderOptions,
  type FetchLike,
  type LabelProviderErrorCode,
} from "./anthropic-provider.js";

export { UNMETERED, type SpendMeter, type SpendUsage } from "./spend-meter.js";

export {
  LOOKUP_INSTRUCTION,
  LOOKUP_SEARCH_TOOL,
  createAnthropicLookupProvider,
  type AnthropicLookupProviderOptions,
} from "./anthropic-lookup.js";

export {
  COMPLETE_MAX_TOKENS,
  createAnthropicCompleter,
  type AnthropicCompleterOptions,
  type CompleteOutcomeCode,
  type CompleteProvider,
  type CompleteResult,
} from "./anthropic-complete.js";

export {
  CONVERSE_MAX_TOKENS,
  createAnthropicConversation,
  type AnthropicConversationOptions,
  type ConversationProvider,
  type ConverseBlock,
  type ConverseOutcomeCode,
  type ConverseRequest,
  type ConverseResult,
  type ConverseUsage,
} from "./anthropic-converse.js";
