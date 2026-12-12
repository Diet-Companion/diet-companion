import {
  createAnthropicConversation,
  type ConversationProvider,
  type SpendMeter,
} from "@diet-companion/label-reader";

/**
 * The real conversation call of the assistant (ADR-044 option a, ADR-044/C-009). It is created only when
 * ANTHROPIC_API_KEY is set, with the same key and ANTHROPIC_MODEL setting as the other providers. Without the key it
 * is undefined and a message fails with assistant.unavailable. The key is never logged; `log` receives only the run
 * id and outcome codes (ADR-044/C-007). The meter is asked before every call and told the usage after it (ADR-035/C-021).
 */
export function createConversationProvider(
  env: Record<string, string | undefined>,
  log: (message: string) => void,
  meter?: SpendMeter,
): ConversationProvider | undefined {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return undefined;
  return createAnthropicConversation({
    apiKey,
    model: env.ANTHROPIC_MODEL?.trim() || undefined,
    log,
    ...(meter ? { meter } : {}),
  });
}
