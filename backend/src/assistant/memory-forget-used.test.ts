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

// Made up. The seeded memories get the ids k-1 and k-2, the next one saved k-3.
const TUNA = "tuna at most twice a week";
const BRUNCH = "brunch is usually skipped on Sundays";

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  messages.seedMemory(TUNA, EARLIER);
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
    conversationProvider: createFakeConversation(script),
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, messages };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  text: string;
  memory_outcome: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
  used_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const texts = async (c: Ctx): Promise<string[]> => (await c.messages.listMemories()).map((memory) => memory.text);

/** The first message: a reply that used both seeded memories and saved none. */
const usedBoth = [
  ask(use("l1", "list_memories", {})),
  ask(use("r1", "report_used_memories", { memory_ids: ["k-1", "k-2"] })),
  say("Here is what I would eat."),
];
const forget = [ask(use("f1", "forget_memory", {})), say("Done.")];

describe("forget that after a reply that only used memories", () => {
  // cites: REQ-032/AC-019, IF-001@2.7.0#MemoryOutcome, IF-001@2.7.0#used_memory_ids
  it("deletes nothing and names both used memories and the memory page", async () => {
    const c = await setup([...usedBoth, ...forget]);
    await send(c, "what could I eat tomorrow");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("only_used_memories");
    expect(res.used_memory_ids).toEqual(["k-1", "k-2"]);
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.text).toContain(TUNA);
    expect(res.text).toContain(BRUNCH);
    expect(res.text).toContain("memory page");
    expect(await texts(c)).toEqual([TUNA, BRUNCH]);
  });

  // cites: REQ-032/AC-019, IF-001@2.7.0#used_memory_ids
  it("lists the used memories on the reply that used them", async () => {
    const c = await setup(usedBoth);
    const res = await send(c, "what could I eat tomorrow");
    expect(res.used_memory_ids).toEqual(["k-1", "k-2"]);
    expect(res.memory_outcome).toBeNull();
  });

  // cites: REQ-032/AC-019, IF-001@2.7.0#used_memory_ids
  it("lists no used memory on a reply that reported none", async () => {
    const c = await setup([say("Hello.")]);
    const res = await send(c, "hello");
    expect(res.used_memory_ids).toEqual([]);
  });

  // cites: REQ-032/AC-019
  it("refuses a report that names an unknown memory and records nothing", async () => {
    const c = await setup([
      ask(use("r1", "report_used_memories", { memory_ids: ["k-1", "k-99"] })),
      say("Plan."),
      ...forget,
    ]);
    const first = await send(c, "plan");
    expect(first.used_memory_ids).toEqual([]);
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("nothing_to_forget");
    expect(res.used_memory_ids).toEqual([]);
    expect(await texts(c)).toEqual([TUNA, BRUNCH]);
  });

  // cites: REQ-032/AC-019
  it("never lists a memory the same reply saved as used", async () => {
    const c = await setup([
      ask(use("s1", "save_memory", { text: "no dairy at dinner" })),
      ask(use("r1", "report_used_memories", { memory_ids: ["k-1", "k-3"] })),
      say("Noted."),
    ]);
    const res = await send(c, "I avoid dairy at dinner");
    expect(res.saved_memory_ids).toEqual(["k-3"]);
    expect(res.used_memory_ids).toEqual(["k-1"]);
  });

  // cites: REQ-032/AC-019, decision on Diet-Companion/diet-companion#570 (TR-5)
  it("does not name a used memory the Owner deleted since the reply", async () => {
    const c = await setup([...usedBoth, ...forget]);
    await send(c, "what could I eat tomorrow");
    await c.messages.removeMemory("k-1");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("only_used_memories");
    expect(res.used_memory_ids).toEqual(["k-2"]);
    expect(res.text).toContain(BRUNCH);
    expect(res.text).not.toContain(TUNA);
    expect(await texts(c)).toEqual([BRUNCH]);
  });

  // cites: REQ-032/AC-019, decision on Diet-Companion/diet-companion#570 (TR-5)
  it("names a used memory in its current text after an edit", async () => {
    const c = await setup([...usedBoth, ...forget]);
    await send(c, "what could I eat tomorrow");
    await c.messages.editMemory("k-1", "tuna at most once a week", NOON);
    const res = await send(c, "forget that");
    expect(res.text).toContain("tuna at most once a week");
    expect(res.text).not.toContain(TUNA);
  });

  // cites: REQ-032/AC-020, decision on Diet-Companion/diet-companion#570 (TR-5)
  it("says there is no memory to forget when every used memory is gone", async () => {
    const c = await setup([...usedBoth, ...forget]);
    await send(c, "what could I eat tomorrow");
    await c.messages.removeMemory("k-1");
    await c.messages.removeMemory("k-2");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("nothing_to_forget");
    expect(res.used_memory_ids).toEqual([]);
    expect(res.text).toContain("There is no memory to forget");
    expect(await texts(c)).toEqual([]);
  });
});
