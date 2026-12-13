import { expect, it } from "vitest";
import { createAnthropicCompleter } from "./anthropic-complete.js";
import { createAnthropicLookupProvider } from "./anthropic-lookup.js";
import { createAnthropicLabelProvider, type FetchLike } from "./anthropic-provider.js";
import type { SpendMeter, SpendUsage } from "./spend-meter.js";
import { createFakeCompleter, createFakeLabelProvider, createFakeLookupProvider } from "./testing.js";

const TEST_KEY = "test-key";
const BASE_URL = "http://mock.invalid";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

/** A meter at the stop: allow() always refuses. */
function stoppedMeter() {
  const recorded: SpendUsage[] = [];
  let allowCalls = 0;
  const meter: SpendMeter = {
    async allow() {
      allowCalls += 1;
      return false;
    },
    async record(usage) {
      recorded.push(usage);
    },
  };
  return { meter, recorded, allowCalls: () => allowCalls };
}

/** The injected fetch: it records every request it is asked to send. */
function countingFetch() {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    calls.push(url);
    return { status: 200, text: async () => "{}" };
  };
  return { fetchFn, calls };
}

// cites: REQ-029/AC-022
it("the label provider sends no request when allow() refuses, and logs only the run id and the outcome code", async () => {
  const { meter, recorded } = stoppedMeter();
  const { fetchFn, calls } = countingFetch();
  const lines: string[] = [];
  const provider = createAnthropicLabelProvider({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetchFn,
    meter,
    log: (line) => lines.push(line),
  });
  await expect(provider.readLabel(PNG, "run-1")).rejects.toMatchObject({ code: "provider.budget_stopped" });
  expect(calls).toEqual([]);
  expect(recorded).toEqual([]);
  expect(lines).toEqual(["label.read run_id=run-1 outcome=provider.budget_stopped"]);
});

// cites: REQ-029/AC-023
it("the lookup provider sends no request when allow() refuses, and logs only the run id and the outcome code", async () => {
  const { meter, recorded } = stoppedMeter();
  const { fetchFn, calls } = countingFetch();
  const lines: string[] = [];
  const provider = createAnthropicLookupProvider({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetchFn,
    meter,
    log: (line) => lines.push(line),
  });
  await expect(provider.lookupProduct("made-up pear", "run-1")).rejects.toMatchObject({
    code: "provider.budget_stopped",
  });
  expect(calls).toEqual([]);
  expect(recorded).toEqual([]);
  expect(lines).toEqual(["product.lookup run_id=run-1 outcome=provider.budget_stopped"]);
});

// cites: REQ-029/AC-021
it("the complete provider sends no request when allow() refuses, and logs only the run id and the outcome code", async () => {
  const { meter, recorded } = stoppedMeter();
  const { fetchFn, calls } = countingFetch();
  const lines: string[] = [];
  const provider = createAnthropicCompleter({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetchFn,
    meter,
    log: (line) => lines.push(line),
  });
  await expect(provider.complete("Made-up instruction", "made-up payload", "run-1", 5000)).rejects.toMatchObject({
    code: "provider.budget_stopped",
  });
  expect(calls).toEqual([]);
  expect(recorded).toEqual([]);
  expect(lines).toEqual(["complete run_id=run-1 outcome=provider.budget_stopped"]);
});

// cites: REQ-029/AC-021, REQ-029/AC-022, REQ-029/AC-023
it("the label, lookup and complete fakes refuse when allow() refuses and record no call", async () => {
  const { meter, recorded } = stoppedMeter();
  const label = createFakeLabelProvider({ name: "Made-up bar" }, { meter });
  const lookup = createFakeLookupProvider({ pear: { calories: 57 } }, { meter });
  const completer = createFakeCompleter([{ text: "made-up" }], { meter });
  await expect(label.readLabel(PNG, "run-1")).rejects.toMatchObject({ code: "provider.budget_stopped" });
  await expect(lookup.lookupProduct("pear", "run-1")).rejects.toMatchObject({ code: "provider.budget_stopped" });
  await expect(completer.complete("i", "p", "run-1", 5000)).rejects.toMatchObject({ code: "provider.budget_stopped" });
  expect(label.calls).toEqual([]);
  expect(lookup.calls).toEqual([]);
  expect(completer.calls).toEqual([]);
  expect(recorded).toEqual([]);
});
