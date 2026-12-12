import { expect, it } from "vitest";
import type { ConverseRequest } from "./anthropic-converse.js";
import { createFakeConversation } from "./testing.js";

const REQUEST: ConverseRequest = {
  system: "Made-up instruction",
  tools: [{ name: "made_up_tool" }],
  messages: [{ role: "user", content: "Made-up message" }],
};

const BLOCKS = [
  { type: "text", text: "made-up text" },
  { type: "tool_use", id: "tool-1", name: "made_up_tool", input: { item: "made-up item" } },
];

// characterization: the fake is test support with no requirement of its own.
it("plays a scripted reply with its blocks, stop reason and usage", async () => {
  const fake = createFakeConversation([
    { content: BLOCKS, stopReason: "tool_use", usage: { inputTokens: 5, outputTokens: 6 } },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  expect(await fake.converse(REQUEST, "run-1", 1000)).toEqual({
    ok: true,
    content: BLOCKS,
    stopReason: "tool_use",
    usage: { inputTokens: 5, outputTokens: 6, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  });
  const second = await fake.converse(REQUEST, "run-1", 1000);
  expect(second.ok && second.stopReason).toBe("end_turn");
});

// characterization
it("plays an unusable answer and an unreachable provider", async () => {
  const fake = createFakeConversation([{ code: "provider.malformed" }, { code: "provider.unreachable" }]);
  expect(await fake.converse(REQUEST, "run-1", 1000)).toEqual({ ok: false, code: "provider.malformed" });
  expect(await fake.converse(REQUEST, "run-1", 1000)).toEqual({ ok: false, code: "provider.unreachable" });
});

// characterization
it("a no-answer turn never settles on its own", async () => {
  const fake = createFakeConversation([{ never: true }]);
  let settled = false;
  void fake.converse(REQUEST, "run-1", 1000).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  expect(fake.calls).toHaveLength(1);
});

// characterization
it("a held turn settles only when released", async () => {
  const fake = createFakeConversation([{ held: true }]);
  let result: unknown;
  const pending = fake.converse(REQUEST, "run-1", 1000).then((r) => {
    result = r;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(result).toBeUndefined();
  fake.release({ content: BLOCKS, stopReason: "tool_use" });
  await pending;
  expect(result).toMatchObject({ ok: true, stopReason: "tool_use", content: BLOCKS });
  expect(() => fake.release({ code: "provider.malformed" })).toThrow();
});

// cites: REQ-029/AC-031, REQ-029/AC-037
it("records every request as received and a second request is visible (REQ-029/AC-031, REQ-029/AC-037)", async () => {
  const fake = createFakeConversation([{ code: "provider.unreachable" }]);
  await fake.converse(REQUEST, "run-7", 59000);
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]!.request).toBe(REQUEST);
  expect(fake.calls[0]!.runId).toBe("run-7");
  expect(fake.calls[0]!.deadlineMs).toBe(59000);
  await expect(fake.converse(REQUEST, "run-7", 1000)).rejects.toThrow();
  expect(fake.calls).toHaveLength(2);
});
