import { expect, it } from "vitest";
import { createAnthropicCompleter } from "./anthropic-complete.js";
import { createAnthropicConversation, type ConverseRequest } from "./anthropic-converse.js";
import { createAnthropicLookupProvider } from "./anthropic-lookup.js";
import { createAnthropicLabelProvider, LabelProviderError, type FetchLike } from "./anthropic-provider.js";
import { UNMETERED, type SpendMeter, type SpendUsage } from "./spend-meter.js";
import {
  createFakeCompleter,
  createFakeConversation,
  createFakeLabelProvider,
  createFakeLookupProvider,
} from "./testing.js";

const TEST_KEY = "test-key";
const BASE_URL = "http://mock.invalid";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
const REQUEST: ConverseRequest = { system: "Made-up instruction", tools: [], messages: [] };

const SET_USAGE: SpendUsage = { inputTokens: 11, outputTokens: 7, cacheReadInputTokens: 5, cacheCreationInputTokens: 3 };
const REPLY_USAGE = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 };

function recordingMeter(allowed = true) {
  const recorded: SpendUsage[] = [];
  let allowCalls = 0;
  const meter: SpendMeter = {
    async allow() {
      allowCalls += 1;
      return allowed;
    },
    async record(usage) {
      recorded.push(usage);
    },
  };
  return { meter, recorded, allowCalls: () => allowCalls };
}

function replyBody(text: string): string {
  return JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: REPLY_USAGE });
}

function fetchReturning(body: string, status = 200) {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    calls.push(url);
    return { status, text: async () => body };
  };
  return { fetchFn, calls };
}

function fetchFailing() {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    calls.push(url);
    throw new Error("made-up network failure");
  };
  return { fetchFn, calls };
}

const LABEL_TEXT = JSON.stringify({ name: "Made-up bar", shop: null, brand: null, calories: 100, protein: 5, fat: 2 });
const LOOKUP_TEXT = JSON.stringify({ calories: 50 });

function callLabel(fetchFn: FetchLike, meter: SpendMeter) {
  return createAnthropicLabelProvider({ apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn, meter }).readLabel(PNG, "run-1");
}
function callLookup(fetchFn: FetchLike, meter: SpendMeter) {
  return createAnthropicLookupProvider({ apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn, meter }).lookupProduct(
    "made-up pear",
    "run-1",
  );
}
function callComplete(fetchFn: FetchLike, meter: SpendMeter) {
  return createAnthropicCompleter({ apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn, meter }).complete(
    "Made-up instruction",
    "made-up payload",
    "run-1",
    5000,
  );
}
function callConverse(fetchFn: FetchLike, meter: SpendMeter, log?: (message: string) => void) {
  const options = { apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn, meter, ...(log ? { log } : {}) };
  return createAnthropicConversation(options).converse(REQUEST, "run-1", 5000);
}

// cites: REQ-029/AC-049
it("a label call through the fake reports the set usage once (REQ-029/AC-049)", async () => {
  const { meter, recorded } = recordingMeter();
  const fake = createFakeLabelProvider({ name: "Made-up bar", calories: 100 }, { meter, usage: SET_USAGE });
  const values = await fake.readLabel(PNG, "run-1");
  expect(values.calories).toBe(100);
  expect(recorded).toEqual([SET_USAGE]);
});

// cites: REQ-029/AC-049
it("the label provider reports the usage of its reply once (REQ-029/AC-049)", async () => {
  const { meter, recorded, allowCalls } = recordingMeter();
  const { fetchFn } = fetchReturning(replyBody(LABEL_TEXT));
  await callLabel(fetchFn, meter);
  expect(recorded).toEqual([SET_USAGE]);
  expect(allowCalls()).toBe(1);
});

// cites: REQ-029/AC-049
it("the lookup provider reports the usage of its reply once (REQ-029/AC-049)", async () => {
  const { meter, recorded, allowCalls } = recordingMeter();
  const { fetchFn } = fetchReturning(replyBody(LOOKUP_TEXT));
  await callLookup(fetchFn, meter);
  expect(recorded).toEqual([SET_USAGE]);
  expect(allowCalls()).toBe(1);
});

// cites: REQ-029/AC-049
it("the complete provider reports the usage of its reply once (REQ-029/AC-049)", async () => {
  const { meter, recorded, allowCalls } = recordingMeter();
  const { fetchFn } = fetchReturning(replyBody("made-up text"));
  const result = await callComplete(fetchFn, meter);
  expect(result.ok).toBe(true);
  expect(recorded).toEqual([SET_USAGE]);
  expect(allowCalls()).toBe(1);
});

// cites: REQ-029/AC-049
it("the converse provider asks allow() once and reports the usage of its reply once (REQ-029/AC-049)", async () => {
  const { meter, recorded, allowCalls } = recordingMeter();
  const { fetchFn } = fetchReturning(replyBody("made-up text"));
  const result = await callConverse(fetchFn, meter);
  expect(result.ok).toBe(true);
  expect(allowCalls()).toBe(1);
  expect(recorded).toEqual([SET_USAGE]);
});

// cites: REQ-029/AC-049
it("a malformed reply that arrived still reports its usage (REQ-029/AC-049)", async () => {
  const { meter, recorded } = recordingMeter();
  const { fetchFn } = fetchReturning(JSON.stringify({ stop_reason: "max_tokens", content: [], usage: REPLY_USAGE }));
  await expect(callLabel(fetchFn, meter)).rejects.toMatchObject({ code: "provider.malformed" });
  expect(recorded).toEqual([SET_USAGE]);
});

// cites: REQ-029/AC-049
it("a call that got no reply reports no usage, for every Anthropic provider (REQ-029/AC-049)", async () => {
  const { meter, recorded } = recordingMeter();
  for (const failing of [fetchFailing(), fetchReturning("{}", 500)]) {
    await callLabel(failing.fetchFn, meter).catch(() => undefined);
    await callLookup(failing.fetchFn, meter).catch(() => undefined);
    const complete = await callComplete(failing.fetchFn, meter);
    const converse = await callConverse(failing.fetchFn, meter);
    expect(complete.ok).toBe(false);
    expect(converse.ok).toBe(false);
  }
  expect(recorded).toEqual([]);
});

// cites: REQ-029/AC-049
it("the fakes report the set usage once per reply and none for a failed call (REQ-029/AC-049)", async () => {
  const { meter, recorded } = recordingMeter();
  await createFakeLookupProvider({ pear: { calories: 57 } }, { meter, usage: SET_USAGE }).lookupProduct("pear");
  await createFakeCompleter([{ text: "made-up" }], { meter, usage: SET_USAGE }).complete("i", "p", "run-1", 5000);
  await createFakeConversation([{ content: [], stopReason: "end_turn", usage: SET_USAGE }], { meter }).converse(
    REQUEST,
    "run-1",
    5000,
  );
  expect(recorded).toEqual([SET_USAGE, SET_USAGE, SET_USAGE]);

  const failed = recordingMeter();
  await createFakeCompleter([{ code: "provider.timeout" }], { meter: failed.meter, usage: SET_USAGE }).complete(
    "i",
    "p",
    "run-1",
    5000,
  );
  await createFakeConversation([{ code: "provider.http" }], { meter: failed.meter }).converse(REQUEST, "run-1", 5000);
  await createFakeLabelProvider(new Error("made-up"), { meter: failed.meter, usage: SET_USAGE })
    .readLabel(PNG)
    .catch(() => undefined);
  await createFakeLookupProvider({ pear: new Error("made-up") }, { meter: failed.meter, usage: SET_USAGE })
    .lookupProduct("pear")
    .catch(() => undefined);
  expect(failed.recorded).toEqual([]);
});

// cites: REQ-029/AC-049
it("the converse provider sends no request when allow() refuses, and throws provider.budget_stopped (REQ-029/AC-049)", async () => {
  const { meter, recorded, allowCalls } = recordingMeter(false);
  const { fetchFn, calls } = fetchReturning(replyBody("made-up text"));
  const lines: string[] = [];
  const error = await callConverse(fetchFn, meter, (line) => lines.push(line)).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LabelProviderError);
  expect((error as LabelProviderError).code).toBe("provider.budget_stopped");
  expect(calls).toEqual([]);
  expect(allowCalls()).toBe(1);
  expect(recorded).toEqual([]);
  expect(lines).toEqual(["converse run_id=run-1 outcome=provider.budget_stopped"]);
});

// cites: REQ-029/AC-021, REQ-029/AC-022, REQ-029/AC-023
it("the label, lookup and complete providers ask allow() first and stop when it refuses (REQ-029/AC-022)", async () => {
  const { meter, allowCalls } = recordingMeter(false);
  await expect(callLabel(fetchReturning(replyBody(LABEL_TEXT)).fetchFn, meter)).rejects.toMatchObject({
    code: "provider.budget_stopped",
  });
  await expect(callLookup(fetchReturning(replyBody(LOOKUP_TEXT)).fetchFn, meter)).rejects.toMatchObject({
    code: "provider.budget_stopped",
  });
  await expect(callComplete(fetchReturning(replyBody("made-up text")).fetchFn, meter)).rejects.toMatchObject({
    code: "provider.budget_stopped",
  });
  expect(allowCalls()).toBe(3);
});

// cites: REQ-029/AC-049
it("the converse fake refuses like the provider when allow() refuses (REQ-029/AC-049)", async () => {
  const { meter, recorded } = recordingMeter(false);
  const fake = createFakeConversation([{ content: [], stopReason: "end_turn" }], { meter });
  await expect(fake.converse(REQUEST, "run-1", 5000)).rejects.toMatchObject({ code: "provider.budget_stopped" });
  expect(fake.calls).toEqual([]);
  expect(recorded).toEqual([]);
});

// cites: REQ-029/AC-049
it("the unmetered meter always allows and keeps nothing, and a provider without a meter behaves as before (REQ-029/AC-049)", async () => {
  expect(await UNMETERED.allow()).toBe(true);
  expect(await UNMETERED.record(SET_USAGE)).toBeUndefined();
  const { fetchFn } = fetchReturning(replyBody("made-up text"));
  const provider = createAnthropicConversation({ apiKey: TEST_KEY, baseUrl: BASE_URL, fetchFn });
  expect((await provider.converse(REQUEST, "run-1", 5000)).ok).toBe(true);
});
