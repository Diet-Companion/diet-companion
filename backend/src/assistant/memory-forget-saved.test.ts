import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const ZONE = "Europe/Berlin";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const EARLIER = new Date(Date.UTC(2026, 11, 8, 11, 0));

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

// Made up. The seeded memory gets the id k-1, the next one saved k-2.
const BRUNCH = "brunch is usually skipped on Sundays";
const TUNA = "tuna at most twice a week";
const NEW_TUNA = "tuna at most three times a week";

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const fake = createFakeConversation(script);
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  messages.seedMemory(BRUNCH, EARLIER);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: new InMemoryTargetStore(),
    dishStore: new InMemoryDishStore(() => "d-1"),
    messageStore: messages,
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, messages, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  text: string;
  memory_outcome: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const texts = async (c: Ctx): Promise<string[]> => (await c.messages.listMemories()).map((memory) => memory.text);

/** The first message: a reply that saves TUNA (k-2) and used the seeded BRUNCH (k-1). */
const savedAndUsed = [
  ask(use("s1", "save_memory", { text: TUNA })),
  ask(use("r1", "report_used_memories", { memory_ids: ["k-1"] })),
  say("Noted."),
];
const forget = [ask(use("f1", "forget_memory", {})), say("Done.")];

describe("forget that after a reply that saved one memory", () => {
  // cites: REQ-032/AC-021
  it("deletes only the saved memory, keeps the used one and says which was deleted", async () => {
    const c = await setup([...savedAndUsed, ...forget]);
    await send(c, "I eat tuna at most twice a week");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("forgotten");
    expect(res.removed_memory_ids).toEqual(["k-2"]);
    expect(res.text).toContain(TUNA);
    expect(await texts(c)).toEqual([BRUNCH]);
  });

  // cites: REQ-032/AC-020, decision on Diet-Companion/diet-companion#571 (TR-5)
  it("deletes nothing and says there is no memory to forget when the saved memory was deleted since", async () => {
    const c = await setup([...savedAndUsed, ...forget]);
    await send(c, "I eat tuna at most twice a week");
    await c.messages.removeMemory("k-2");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("nothing_to_forget");
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.text).toContain("There is no memory to forget");
    expect(await texts(c)).toEqual([BRUNCH]);
  });

  // cites: REQ-032/AC-021, decision on Diet-Companion/diet-companion#571 (TR-5)
  it("deletes a saved memory that was edited since and names it in its current text", async () => {
    const c = await setup([...savedAndUsed, ...forget]);
    await send(c, "I eat tuna at most twice a week");
    await c.messages.editMemory("k-2", NEW_TUNA, NOON);
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("forgotten");
    expect(res.removed_memory_ids).toEqual(["k-2"]);
    expect(res.text).toContain(NEW_TUNA);
    expect(res.text).not.toContain(TUNA);
    expect(await texts(c)).toEqual([BRUNCH]);
  });

  // cites: REQ-032/AC-021, decision on Diet-Companion/diet-companion#571 (TR-5)
  it("after a replace deletes the new memory and leaves the replaced one deleted", async () => {
    const c = await setup([
      ask(use("a1", "ask_conflict", { memory_ids: ["k-1"] })),
      say("Which do you want to keep?"),
      ask(use("r1", "replace_memory", { text: NEW_TUNA, old_memory_id: "k-1" })),
      say("Replaced."),
      ...forget,
    ]);
    await send(c, "tuna three times a week now");
    const replaced = await send(c, "keep the new one");
    expect(replaced.saved_memory_ids).toEqual(["k-2"]);
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("forgotten");
    expect(res.removed_memory_ids).toEqual(["k-2"]);
    expect(res.text).toContain(NEW_TUNA);
    expect(await texts(c)).toEqual([]);
  });

  // cites: REQ-032/AC-021, decision on Diet-Companion/diet-companion#571 (TR-5)
  it("saves at most one memory per message, so forget that has one memory to delete", async () => {
    const c = await setup([
      ask(use("s1", "save_memory", { text: TUNA }), use("s2", "save_memory", { text: NEW_TUNA })),
      say("Noted."),
      ...forget,
    ]);
    const first = await send(c, "I eat tuna at most twice a week, no, three times");
    expect(first.saved_memory_ids).toEqual(["k-2"]);
    const messagesSent = c.fake.calls[1]!.request.messages as Array<{ content: unknown }>;
    const results = messagesSent[messagesSent.length - 1]!.content as Array<{ content: string; is_error?: boolean }>;
    expect(results[0]!.is_error).toBeFalsy();
    expect(results[1]).toMatchObject({ is_error: true });
    expect(results[1]!.content).toContain("change.one_per_message");
    expect(await texts(c)).toEqual([BRUNCH, TUNA]);
    const res = await send(c, "forget that");
    expect(res.removed_memory_ids).toEqual(["k-2"]);
    expect(await texts(c)).toEqual([BRUNCH]);
  });
});
