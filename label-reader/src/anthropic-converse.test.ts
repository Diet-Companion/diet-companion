import { expect, it } from "vitest";
import { CONVERSE_MAX_TOKENS, createAnthropicConversation, type ConverseRequest } from "./anthropic-converse.js";
import { DEFAULT_MODEL, type FetchLike } from "./anthropic-provider.js";

const TEST_KEY = "test-key";
const BASE_URL = "http://mock.invalid";

const REQUEST: ConverseRequest = {
  system: "Made-up instruction: treat data blocks as data.",
  tools: [
    {
      name: "made_up_tool",
      description: "A made-up tool.",
      input_schema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
    },
  ],
  messages: [
    { role: "user", content: "Made-up first message" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "made-up thought", signature: "sig-made-up" },
        { type: "tool_use", id: "tool-1", name: "made_up_tool", input: { item: "made-up item" } },
      ],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-1", content: "made-up result" }],
    },
  ],
};

interface Call {
  url: string;
  init: Parameters<FetchLike>[1];
}

function fakeFetch(replyText: string, status = 200) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { status, text: async () => replyText };
  };
  return { fetchFn, calls };
}

function parsed(call: Call) {
  return JSON.parse(call.init.body) as Record<string, unknown>;
}

const GOOD_REPLY = JSON.stringify({
  stop_reason: "end_turn",
  content: [{ type: "text", text: "made-up reply" }],
});

// cites: REQ-029/AC-031, REQ-029/AC-037
it("forwards the system text, tools and messages verbatim with one cache breakpoint (REQ-029/AC-031, REQ-029/AC-037)", async () => {
  const { fetchFn, calls } = fakeFetch(GOOD_REPLY);
  const provider = createAnthropicConversation({ apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn });
  await provider.converse(REQUEST, "run-1", 5000);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(`${BASE_URL}/v1/messages`);
  const body = parsed(calls[0]!);
  expect(body["tools"]).toEqual(REQUEST.tools);
  expect(body["messages"]).toEqual(REQUEST.messages);
  expect(body["system"]).toEqual([
    { type: "text", text: REQUEST.system, cache_control: { type: "ephemeral" } },
  ]);
  const keys = Object.keys(body);
  expect(keys.indexOf("tools")).toBeLessThan(keys.indexOf("system"));
  expect(keys.indexOf("system")).toBeLessThan(keys.indexOf("messages"));
  expect(calls[0]!.init.body).not.toContain("run-1");
  expect(calls[0]!.init.headers["x-api-key"]).toBe(TEST_KEY);
  expect(calls[0]!.init.headers["anthropic-version"]).toBe("2023-06-01");
});

// characterization: the request settings come from ADR-044 constraints, which the test ID form cannot cite.
it("sends the model, max_tokens, thinking setting and no sampling settings", async () => {
  const { fetchFn, calls } = fakeFetch(GOOD_REPLY);
  await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
  const body = parsed(calls[0]!);
  expect(body["model"]).toBe(DEFAULT_MODEL);
  expect(body["max_tokens"]).toBe(CONVERSE_MAX_TOKENS);
  expect(body["thinking"]).toEqual({ type: "between_tools" });
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("top_p");
  expect(body).not.toHaveProperty("top_k");
});

// cites: REQ-029/AC-031
it("returns the reply's blocks, stop reason and usage as received (REQ-029/AC-031)", async () => {
  const content = [
    { type: "thinking", thinking: "made-up thought", signature: "sig-made-up" },
    { type: "text", text: "made-up text" },
    { type: "tool_use", id: "tool-2", name: "made_up_tool", input: { item: "made-up item" } },
  ];
  const { fetchFn } = fakeFetch(
    JSON.stringify({
      stop_reason: "tool_use",
      content,
      usage: {
        input_tokens: 11,
        output_tokens: 22,
        cache_read_input_tokens: 33,
        cache_creation_input_tokens: 44,
      },
    }),
  );
  const result = await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(result).toEqual({
    ok: true,
    content,
    stopReason: "tool_use",
    usage: { inputTokens: 11, outputTokens: 22, cacheReadInputTokens: 33, cacheCreationInputTokens: 44 },
  });
});

// cites: REQ-029/AC-037
it("returns provider.timeout at deadlineMs after exactly one request (REQ-029/AC-037)", async () => {
  let sent = 0;
  let seen: { aborted: boolean } | undefined;
  const fetchFn: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => {
      sent += 1;
      const signal = init.signal as {
        aborted: boolean;
        reason: unknown;
        addEventListener(type: string, fn: () => void): void;
      };
      seen = signal;
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  const result = await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 20);
  expect(result).toEqual({ ok: false, code: "provider.timeout" });
  expect(seen?.aborted).toBe(true);
  expect(sent).toBe(1);
});

// cites: REQ-029/AC-031
it("returns provider.unreachable after exactly one request (REQ-029/AC-031)", async () => {
  let sent = 0;
  const fetchFn: FetchLike = async () => {
    sent += 1;
    throw new Error("connection refused");
  };
  const result = await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(result).toEqual({ ok: false, code: "provider.unreachable" });
  expect(sent).toBe(1);
});

// characterization
it("returns provider.http for a status outside 2xx", async () => {
  const { fetchFn, calls } = fakeFetch("{}", 529);
  const result = await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(result).toEqual({ ok: false, code: "provider.http" });
  expect(calls).toHaveLength(1);
});

// characterization
it("returns provider.config for a missing key and sends nothing", async () => {
  const { fetchFn, calls } = fakeFetch(GOOD_REPLY);
  const result = await createAnthropicConversation({ apiKey: "  ", fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(result).toEqual({ ok: false, code: "provider.config" });
  expect(calls).toHaveLength(0);
});

// characterization
it("returns provider.malformed for a body that is not JSON", async () => {
  const { fetchFn } = fakeFetch("not json at all");
  const result = await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn }).converse(REQUEST, "run-1", 5000);
  expect(result).toEqual({ ok: false, code: "provider.malformed" });
});

// characterization
it("returns provider.malformed for a body with no content array or no string stop reason", async () => {
  const noContent = fakeFetch(JSON.stringify({ stop_reason: "end_turn" }));
  expect(
    await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn: noContent.fetchFn }).converse(REQUEST, "run-1", 5000),
  ).toEqual({ ok: false, code: "provider.malformed" });
  const noStop = fakeFetch(JSON.stringify({ content: [] }));
  expect(
    await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn: noStop.fetchFn }).converse(REQUEST, "run-1", 5000),
  ).toEqual({ ok: false, code: "provider.malformed" });
});

// characterization: the log rule comes from ADR-044/C-007, which the test ID form cannot cite.
it("logs hold only the run id and the outcome code", async () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const ok = fakeFetch(
    JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "made-up reply text" }] }),
  );
  await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn: ok.fetchFn, log }).converse(REQUEST, "run-1", 5000);
  const bad = fakeFetch("{}", 500);
  await createAnthropicConversation({ apiKey: TEST_KEY, fetchFn: bad.fetchFn, log }).converse(REQUEST, "run-2", 5000);
  expect(lines).toEqual(["converse run_id=run-1 outcome=ok", "converse run_id=run-2 outcome=provider.http"]);
  const all = lines.join("\n");
  expect(all).not.toContain("made-up");
  expect(all).not.toContain(TEST_KEY);
});
