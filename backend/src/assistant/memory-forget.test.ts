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
const OLD_FACT = "Likes oatmeal at breakfast";
const FACT = "Tuna at most twice a week";

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  messages.seedMemory(OLD_FACT, EARLIER);
  const fake = createFakeConversation(script);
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
  outcome: string;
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

describe("forget that", () => {
  // cites: REQ-032/AC-013, IF-001@2.6.0#MemoryOutcome
  it("deletes the memory the last reply saved and says which", async () => {
    const c = await setup([
      ask(use("s1", "save_memory", { text: FACT })),
      say("Noted."),
      ask(use("f1", "forget_memory", {})),
      say("Done."),
    ]);
    const first = await send(c, "I eat tuna at most twice a week");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("forgotten");
    expect(res.removed_memory_ids).toEqual(first.saved_memory_ids);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.text).toContain(FACT);
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
  });

  // cites: REQ-032/AC-020
  it("deletes nothing and says so when today's conversation saved no memory", async () => {
    const c = await setup([ask(use("f1", "forget_memory", {})), say("Nothing to forget.")]);
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("nothing_to_forget");
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.text).toContain("There is no memory to forget");
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
  });

  // cites: REQ-032/AC-013, AC-020
  it("forgets once: a second 'forget that' finds nothing to forget", async () => {
    const c = await setup([
      ask(use("s1", "save_memory", { text: FACT })),
      say("Noted."),
      ask(use("f1", "forget_memory", {})),
      say("Done."),
      ask(use("f2", "forget_memory", {})),
      say("Nothing."),
    ]);
    await send(c, "I eat tuna at most twice a week");
    await send(c, "forget that");
    const res = await send(c, "forget that");
    expect(res.memory_outcome).toBe("nothing_to_forget");
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
  });

  // cites: REQ-032/AC-020
  it("does not delete a memory when the newest reply only answered", async () => {
    const c = await setup([ask(use("f1", "forget_memory", {})), say("Hmm.")]);
    await send(c, "forget that");
    expect((await c.messages.listMemories()).map((memory) => memory.id)).toEqual(["k-1"]);
  });

  // characterization
  it("puts the forgotten memory back when the reply is undone", async () => {
    const c = await setup([
      ask(use("s1", "save_memory", { text: FACT })),
      say("Noted."),
      ask(use("f1", "forget_memory", {})),
      say("Done."),
      ask(use("u1", "undo_last", {})),
      say("Undone."),
    ]);
    await send(c, "I eat tuna at most twice a week");
    await send(c, "forget that");
    await send(c, "undo that");
    expect((await c.messages.listMemories()).map((memory) => memory.text).sort()).toEqual([OLD_FACT, FACT].sort());
  });
});
