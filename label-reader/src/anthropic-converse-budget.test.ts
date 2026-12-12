import { expect, it } from "vitest";
import { createAnthropicConversation, type ConverseRequest } from "./anthropic-converse.js";
import { DEFAULT_MODEL, type FetchLike } from "./anthropic-provider.js";
import type { SpendMeter, SpendUsage } from "./spend-meter.js";

const REQUEST: ConverseRequest = {
  system: "Made-up instruction",
  tools: [],
  messages: [{ role: "user", content: "Made-up message" }],
};

const USAGE = { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 };
const REPLY = JSON.stringify({ content: [{ type: "text", text: "made-up" }], stop_reason: "end_turn", usage: USAGE });
const UNUSABLE = JSON.stringify({ content: "not blocks", stop_reason: "end_turn", usage: USAGE });

function setup(allowed: boolean, replyText: string) {
  const fetched: string[] = [];
  const recorded: SpendUsage[] = [];
  const fetchFn: FetchLike = async (url) => {
    fetched.push(url);
    return { status: 200, text: async () => replyText };
  };
  const meter: SpendMeter = {
    allow: async () => allowed,
    record: async (usage) => {
      recorded.push(usage);
    },
  };
  const provider = createAnthropicConversation({ apiKey: "test-key", baseUrl: "http://mock.invalid", fetchFn, meter });
  return { provider, fetched, recorded };
}

// cites: ADR-035/C-021
it("sends no request and throws provider.budget_stopped when allow() refuses", async () => {
  const { provider, fetched, recorded } = setup(false, REPLY);
  await expect(provider.converse(REQUEST, "run-1", 1000)).rejects.toMatchObject({ code: "provider.budget_stopped" });
  expect(fetched).toHaveLength(0);
  expect(recorded).toHaveLength(0);
});

// cites: ADR-035/C-021
it("records the usage of a reply after the call", async () => {
  const { provider, fetched, recorded } = setup(true, REPLY);
  const result = await provider.converse(REQUEST, "run-1", 1000);
  expect(result.ok).toBe(true);
  expect(fetched).toHaveLength(1);
  expect(recorded).toEqual([
    {
      model: DEFAULT_MODEL,
      inputTokens: 7,
      outputTokens: 3,
      cacheReadInputTokens: 2,
      cacheCreationInputTokens: 1,
    },
  ]);
});

// cites: ADR-035/C-021
it("records the usage of a reply that turns out unusable", async () => {
  const { provider, recorded } = setup(true, UNUSABLE);
  expect(await provider.converse(REQUEST, "run-1", 1000)).toEqual({ ok: false, code: "provider.malformed" });
  expect(recorded).toHaveLength(1);
});
