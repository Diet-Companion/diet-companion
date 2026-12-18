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

// Made up. Seeded memories get the ids k-1 to k-<count>, the next one saved the id after them.
const NEW_FACT = "No dairy after 6 pm";

async function setup(count: number, script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  for (let i = 1; i <= count; i += 1) messages.seedMemory(`Made-up fact ${i}`, EARLIER);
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
  asked_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

describe("the limit of 100 memories", () => {
  // cites: REQ-032/AC-008, IF-001@2.6.0#MemoryOutcome
  it("asks which memory to drop at 100 and saves nothing", async () => {
    const c = await setup(100, [ask(use("s1", "save_memory", { text: NEW_FACT })), say("Which memory should I drop?")]);
    const res = await send(c, "I do not eat dairy after 6 pm");
    expect(res.memory_outcome).toBe("asked_memory_limit");
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.text).toContain("Which memory should I drop?");
    const kept = await c.messages.listMemories();
    expect(kept).toHaveLength(100);
    expect(kept.some((memory) => memory.text === NEW_FACT)).toBe(false);
  });

  // cites: REQ-032/AC-008
  it("saves the new fact and deletes the named memory together when the Owner answers", async () => {
    const c = await setup(100, [
      ask(use("s1", "save_memory", { text: NEW_FACT })),
      say("Which memory should I drop?"),
      ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: "k-7" })),
      say("Done."),
    ]);
    await send(c, "I do not eat dairy after 6 pm");
    const res = await send(c, "drop the seventh one");
    const kept = await c.messages.listMemories();
    expect(kept).toHaveLength(100);
    expect(kept.some((memory) => memory.id === "k-7")).toBe(false);
    expect(kept.some((memory) => memory.text === NEW_FACT)).toBe(true);
    expect(res.memory_outcome).toBe("replaced");
    expect(res.saved_memory_ids).toEqual([kept.find((memory) => memory.text === NEW_FACT)?.id]);
    expect(res.removed_memory_ids).toEqual(["k-7"]);
  });

  // cites: REQ-032/AC-008
  it("refuses a replace when the newest reply did not ask which memory to drop", async () => {
    const c = await setup(100, [ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: "k-7" })), say("Sorry.")]);
    const res = await send(c, "drop the seventh one");
    expect(res.memory_outcome).toBeNull();
    expect(await c.messages.listMemories()).toHaveLength(100);
    expect((await c.messages.listMemories()).some((memory) => memory.id === "k-7")).toBe(true);
  });

  // cites: REQ-032/AC-008
  it("saves nothing in the message that asked, even when the model also replaces", async () => {
    const c = await setup(100, [
      ask(use("s1", "save_memory", { text: NEW_FACT }), use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: "k-7" })),
      say("Which memory should I drop?"),
    ]);
    const res = await send(c, "I do not eat dairy after 6 pm");
    expect(res.memory_outcome).toBe("asked_memory_limit");
    expect(await c.messages.listMemories()).toHaveLength(100);
    expect((await c.messages.listMemories()).some((memory) => memory.text === NEW_FACT)).toBe(false);
  });

  // cites: REQ-032/AC-009
  it("saves at 99 memories, ends at 100 and asks no question", async () => {
    const c = await setup(99, [ask(use("s1", "save_memory", { text: NEW_FACT })), say("Noted.")]);
    const res = await send(c, "I do not eat dairy after 6 pm");
    expect(await c.messages.listMemories()).toHaveLength(100);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.saved_memory_ids).toHaveLength(1);
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.text).toContain(`Remembered: ${NEW_FACT}`);
  });
});
