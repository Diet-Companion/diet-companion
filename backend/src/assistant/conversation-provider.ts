import { createAnthropicConversation, type ConversationProvider } from "@diet-companion/label-reader";

/**
 * The real conversation call of the assistant (ADR-044 option a, ADR-044/C-009). It is created only when
 * ANTHROPIC_API_KEY is set, with the same key and ANTHROPIC_MODEL setting as the other providers. Without the key it
 * is undefined and a message fails with assistant.unavailable. The key is never logged; `log` receives only the run
 * id and outcome codes (ADR-044/C-007).
 */
export function createConversationProvider(
  env: Record<string, string | undefined>,
  log: (message: string) => void,
): ConversationProvider | undefined {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return undefined;
  return createAnthropicConversation({ apiKey, model: env.ANTHROPIC_MODEL?.trim() || undefined, log });
}
