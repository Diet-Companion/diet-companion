import { expect, it } from "vitest";
import { createAnthropicLookupProvider, LOOKUP_INSTRUCTION } from "./anthropic-lookup.js";
import { DEFAULT_MODEL, type FetchLike } from "./anthropic-provider.js";

const TEST_KEY = "test-key";
const SECRET_MESSAGE = "credit balance is too low for this account";

interface Call {
  url: string;
  init: Parameters<FetchLike>[1];
}

function fakeFetch(replyText: string, status = 200, headers?: Record<string, string>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return {
      status,
      text: async () => replyText,
      headers: headers ? { get: (name: string) => headers[name.toLowerCase()] ?? null } : undefined,
    };
  };
  return { fetchFn, calls };
}

/** A reply as the web search tool produces it: thinking, a search call, its result, then the text with the JSON. */
function searchReply(values: unknown, stopReason = "end_turn"): string {
  return JSON.stringify({
    stop_reason: stopReason,
    content: [
      { type: "thinking", thinking: "plan" },
      { type: "server_tool_use", id: "call-1", name: "web_search", input: { query: "pear nutrition" } },
      { type: "web_search_tool_result", tool_use_id: "call-1", content: [] },
      { type: "text", text: `Found it: ${JSON.stringify(values)}` },
    ],
  });
}

const FOUND = { calories: 57, protein: 0.4, fat: 0.1, carbohydrate: 15, sugars: 9.8, fibre: 3.1, salt: 0 };

// characterization: the request shape comes from ADR-022 constraints, which the test ID form cannot cite.
it("sends the direct web search tool with max_uses 3, the model, and only the name and the instruction", async () => {
  const { fetchFn, calls } = fakeFetch(searchReply(FOUND));
  const provider = createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn });
  await provider.lookupProduct("  pear ", "run-1");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
  expect(calls[0]!.init.headers["x-api-key"]).toBe(TEST_KEY);
  const body = JSON.parse(calls[0]!.init.body) as {
    model: string;
    tools: unknown[];
    messages: Array<{ role: string; content: string }>;
  };
  expect(body.model).toBe(DEFAULT_MODEL);
  expect(body.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
  expect(body.messages).toEqual([{ role: "user", content: `${LOOKUP_INSTRUCTION}\n\nProduct name: pear` }]);
  expect(calls[0]!.init.body).not.toContain(TEST_KEY);
  expect(calls[0]!.init.body).not.toContain("run-1");
});

// characterization
it("returns found values and null for the rest, ignoring thinking and search blocks", async () => {
  const { fetchFn } = fakeFetch(searchReply({ ...FOUND, protein: null, salt: null }));
  const values = await createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn }).lookupProduct("pear");
  expect(values).toEqual({
    calories: 57,
    protein: null,
    fat: 0.1,
    carbohydrate: 15,
    sugars: 9.8,
    fibre: 3.1,
    salt: null,
  });
});

// characterization
it("reads a missing key as null", async () => {
  const { fetchFn } = fakeFetch(searchReply({ calories: 57 }));
  const values = await createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn }).lookupProduct("pear");
  expect(values.calories).toBe(57);
  expect(values.protein).toBeNull();
  expect(values.fat).toBeNull();
});

// characterization
it("makes one attempt and logs only the run id and an outcome on an HTTP failure", async () => {
  const lines: string[] = [];
  const reply = JSON.stringify({ type: "error", error: { type: "api_error", message: SECRET_MESSAGE } });
  const { fetchFn, calls } = fakeFetch(reply, 500, { "request-id": "req-1" });
  const provider = createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn, log: (m) => lines.push(m) });
  await expect(provider.lookupProduct("pear", "run-1")).rejects.toMatchObject({ code: "provider.http" });
  expect(calls).toHaveLength(1);
  expect(lines).toEqual([
    "product.lookup run_id=run-1 outcome=provider.http status=500 error_type=api_error provider_request_id=req-1",
  ]);
  for (const line of lines) {
    expect(line).not.toContain(SECRET_MESSAGE);
    expect(line).not.toContain("pear");
    expect(line).not.toContain(TEST_KEY);
  }
});

// characterization
it("rejects a reply that did not stop at end_turn or holds a negative value", async () => {
  const stopped = fakeFetch(searchReply(FOUND, "max_tokens"));
  await expect(
    createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn: stopped.fetchFn }).lookupProduct("pear"),
  ).rejects.toMatchObject({ code: "provider.malformed" });
  const negative = fakeFetch(searchReply({ ...FOUND, fat: -1 }));
  await expect(
    createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn: negative.fetchFn }).lookupProduct("pear"),
  ).rejects.toMatchObject({ code: "provider.malformed" });
});

// characterization
it("maps a network failure to provider.unreachable with one attempt", async () => {
  let attempts = 0;
  const fetchFn: FetchLike = async () => {
    attempts += 1;
    throw new Error("connection refused");
  };
  const provider = createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn });
  await expect(provider.lookupProduct("pear")).rejects.toMatchObject({ code: "provider.unreachable" });
  expect(attempts).toBe(1);
});

// characterization
it("logs only the run id and ok on success", async () => {
  const lines: string[] = [];
  const { fetchFn } = fakeFetch(searchReply(FOUND));
  const provider = createAnthropicLookupProvider({ apiKey: TEST_KEY, fetchFn, log: (m) => lines.push(m) });
  await provider.lookupProduct("pear", "run-2");
  expect(lines).toEqual(["product.lookup run_id=run-2 outcome=ok"]);
});

// characterization
it("refuses an empty key", () => {
  expect(() => createAnthropicLookupProvider({ apiKey: "  " })).toThrowError(
    expect.objectContaining({ code: "provider.config" }),
  );
});
