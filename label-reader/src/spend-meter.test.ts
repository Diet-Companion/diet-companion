import { describe, expect, it } from "vitest";
import { createAnthropicCompleter } from "./anthropic-complete.js";
import { createAnthropicConversation, type ConverseRequest } from "./anthropic-converse.js";
import { createAnthropicLookupProvider } from "./anthropic-lookup.js";
import { createAnthropicLabelProvider, type FetchLike } from "./anthropic-provider.js";
import { BudgetStoppedError, type ModelUsage, type SpendMeter } from "./spend-meter.js";

const EXPECTED: ModelUsage = {
  model: "test-model",
  inputTokens: 10,
  outputTokens: 5,
  cacheReadInputTokens: 2,
  cacheCreationInputTokens: 1,
};
const REQUEST: ConverseRequest = { system: "Made-up instruction", tools: [], messages: [{ role: "user", content: "Made-up" }] };

function reply(text: string): string {
  return JSON.stringify({
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
  });
}

function stubMeter(options: { allowed?: boolean; failRecord?: boolean } = {}) {
  const records: ModelUsage[] = [];
  let allowCalls = 0;
  const meter: SpendMeter = {
    async allow() {
      allowCalls += 1;
      return options.allowed ?? true;
    },
    async record(usage) {
      if (options.failRecord) throw new Error("made-up store failure");
      records.push(usage);
    },
  };
  return { meter, records, allowCalls: () => allowCalls };
}

function stubFetch(body: string, status = 200) {
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    return { status, text: async () => body };
  };
  return { fetchFn, urls };
}

describe("the spend meter at the providers", () => {
  // cites: ADR-035/C-021
  it("converse sends no request and throws provider.budget_stopped when allow() refuses", async () => {
    const { meter, records } = stubMeter({ allowed: false });
    const { fetchFn, urls } = stubFetch(reply("ok"));
    const lines: string[] = [];
    const provider = createAnthropicConversation({
      apiKey: "test-key",
      model: "test-model",
      fetchFn,
      meter,
      log: (m) => lines.push(m),
    });
    const error = await provider.converse(REQUEST, "run-1", 1000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetStoppedError);
    expect((error as BudgetStoppedError).code).toBe("provider.budget_stopped");
    expect(urls).toEqual([]);
    expect(records).toEqual([]);
    expect(lines).toEqual(["converse run_id=run-1 outcome=provider.budget_stopped"]);
  });

  // cites: ADR-035/C-021
  it("converse asks allow() once, then records the usage of the reply", async () => {
    const { meter, records, allowCalls } = stubMeter();
    const { fetchFn } = stubFetch(reply("ok"));
    const provider = createAnthropicConversation({ apiKey: "test-key", model: "test-model", fetchFn, meter });
    const result = await provider.converse(REQUEST, "run-1", 1000);
    expect(result.ok).toBe(true);
    expect(allowCalls()).toBe(1);
    expect(records).toEqual([EXPECTED]);
  });

  // cites: ADR-035/C-021
  it("a call that got no reply records nothing", async () => {
    const { meter, records } = stubMeter();
    const { fetchFn } = stubFetch("{}", 500);
    const provider = createAnthropicConversation({ apiKey: "test-key", model: "test-model", fetchFn, meter });
    const result = await provider.converse(REQUEST, "run-1", 1000);
    expect(result).toEqual({ ok: false, code: "provider.http" });
    const failing: FetchLike = async () => {
      throw new Error("made-up network failure");
    };
    const completer = createAnthropicCompleter({ apiKey: "test-key", model: "test-model", fetchFn: failing, meter });
    expect(await completer.complete("Made-up", "Made-up", "run-1", 1000)).toEqual({ ok: false, code: "provider.unreachable" });
    expect(records).toEqual([]);
  });

  // cites: ADR-035/C-021
  it("complete records the usage and never asks allow()", async () => {
    const { meter, records, allowCalls } = stubMeter();
    const { fetchFn } = stubFetch(reply('{"a":1}'));
    const completer = createAnthropicCompleter({ apiKey: "test-key", model: "test-model", fetchFn, meter });
    expect((await completer.complete("Made-up", "Made-up", "run-1", 1000)).ok).toBe(true);
    expect(records).toEqual([EXPECTED]);
    expect(allowCalls()).toBe(0);
  });

  // cites: ADR-035/C-021
  it("lookup records the usage and never asks allow()", async () => {
    const { meter, records, allowCalls } = stubMeter();
    const { fetchFn } = stubFetch(reply('{"calories": 1}'));
    const provider = createAnthropicLookupProvider({ apiKey: "test-key", model: "test-model", fetchFn, meter });
    await provider.lookupProduct("made-up item", "run-1");
    expect(records).toEqual([EXPECTED]);
    expect(allowCalls()).toBe(0);
  });

  // cites: ADR-035/C-021
  it("label reading records the usage and never asks allow()", async () => {
    const { meter, records, allowCalls } = stubMeter();
    const values = '{"name":null,"shop":null,"brand":null,"calories":null,"protein":null,"fat":null}';
    const { fetchFn } = stubFetch(reply(values));
    const provider = createAnthropicLabelProvider({ apiKey: "test-key", model: "test-model", fetchFn, meter });
    await provider.readLabel(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), "run-1");
    expect(records).toEqual([EXPECTED]);
    expect(allowCalls()).toBe(0);
  });

  // cites: ADR-035/C-021, ADR-044/C-007
  it("a meter that fails does not fail the call, and only an outcome code is logged", async () => {
    const { meter } = stubMeter({ failRecord: true });
    const { fetchFn } = stubFetch(reply("ok"));
    const lines: string[] = [];
    const provider = createAnthropicConversation({
      apiKey: "test-key",
      model: "test-model",
      fetchFn,
      meter,
      log: (m) => lines.push(m),
    });
    expect((await provider.converse(REQUEST, "run-1", 1000)).ok).toBe(true);
    expect(lines).toEqual([
      "spend.record run_id=run-1 outcome=spend.record_failed",
      "converse run_id=run-1 outcome=ok",
    ]);
  });
});
