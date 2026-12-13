import {
  createAnthropicCompleter,
  createAnthropicLabelProvider,
  createAnthropicLookupProvider,
  type CompleteProvider,
  type ConversationProvider,
  type FetchLike,
  type LabelProvider,
  type ProductLookupProvider,
} from "@diet-companion/label-reader";
import { createConversationProvider } from "../assistant/conversation-provider.js";
import { BackendSpendMeter } from "./meter.js";
import type { SpendConfig } from "./prices.js";
import type { SpendStore } from "./spend-store.js";

export interface Providers {
  labelProvider?: LabelProvider;
  lookupProvider?: ProductLookupProvider;
  completeProvider?: CompleteProvider;
  conversationProvider?: ConversationProvider;
  /** The meter all the providers share; the app reads it for the $80 warning (ADR-035/C-024). */
  meter?: BackendSpendMeter;
}

export interface ProviderDeps {
  store: SpendStore;
  clock: () => Date;
  newId: () => string;
  /** Receives run ids and outcome codes only (ADR-044/C-007). */
  log: (message: string) => void;
  /** The HTTP seam, for tests. Default: fetch. */
  fetchFn?: FetchLike;
}

/**
 * Builds every Claude provider of the production entry with the backend meter, so none falls back to UNMETERED
 * (ADR-035/C-021). Without a spend configuration (no ANTHROPIC_API_KEY) no provider is built.
 */
export function buildProviders(
  env: Record<string, string | undefined>,
  config: SpendConfig | undefined,
  deps: ProviderDeps,
): Providers {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey || config === undefined) return {};
  const meter = new BackendSpendMeter({
    store: deps.store,
    prices: config.prices,
    model: config.model,
    clock: deps.clock,
    newId: deps.newId,
  });
  const common = { apiKey, model: config.model, log: deps.log, meter, fetchFn: deps.fetchFn };
  return {
    labelProvider: createAnthropicLabelProvider(common),
    lookupProvider: createAnthropicLookupProvider(common),
    completeProvider: createAnthropicCompleter(common),
    conversationProvider: createConversationProvider(env, deps.log, meter),
    meter,
  };
}
