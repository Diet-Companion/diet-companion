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
const OLD_FACT = "Tuna at most twice a week";
const NEW_FACT = "Tuna up to three times a week";
const OLD_ID = "k-1";

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const targets = new InMemoryTargetStore();
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  const old = messages.seedMemory(OLD_FACT, EARLIER);
  expect(old.id).toBe(OLD_ID);
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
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

const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

const ASK_TURNS: FakeConverseTurn[] = [
  ask(use("l1", "list_memories", {})),
  ask(use("a1", "ask_conflict", { memory_ids: [OLD_ID] })),
  say("Which do you want to keep?"),
];

describe("the assistant asks when a new fact contradicts a memory", () => {
  // cites: REQ-032/AC-005
  it("asks which to keep and saves or changes no memory until the Owner answers", async () => {
    const c = await setup(ASK_TURNS);
    const res = await send(c, "I can eat tuna three times a week now");
    expect(res.memory_outcome).toBe("asked_memory_conflict");
    expect(res.asked_memory_ids).toEqual([OLD_ID]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.text).toContain("Which do you want to keep?");
    const kept = await c.messages.listMemories();
    expect(kept.map((memory) => memory.text)).toEqual([OLD_FACT]);
    // The model saw the memory's id as data.
    expect(resultsOf(c, 1)[0]!.content).toContain(`"id":"${OLD_ID}"`);
  });

  // cites: REQ-032/AC-005
  it("refuses a save in the message that asked, so nothing is saved before the answer", async () => {
    const c = await setup([
      ask(use("a1", "ask_conflict", { memory_ids: [OLD_ID] })),
      ask(use("s1", "save_memory", { text: NEW_FACT }), use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })),
      say("Which do you want to keep?"),
    ]);
    const res = await send(c, "I can eat tuna three times a week now");
    expect(resultsOf(c, 2).map((block) => block.is_error)).toEqual([true, true]);
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.memory_outcome).toBe("asked_memory_conflict");
  });

  // cites: REQ-032/AC-006
  it("saves the new memory, deletes the old one and says which was replaced when the Owner keeps the new one", async () => {
    const c = await setup([
      ...ASK_TURNS,
      ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })),
      say("Done."),
    ]);
    await send(c, "I can eat tuna three times a week now");
    const res = await send(c, "keep the new one");
    const kept = await c.messages.listMemories();
    expect(kept.map((memory) => memory.text)).toEqual([NEW_FACT]);
    expect(res.memory_outcome).toBe("replaced");
    expect(res.saved_memory_ids).toEqual([kept[0]?.id]);
    expect(res.removed_memory_ids).toEqual([OLD_ID]);
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.text).toContain(OLD_FACT);
    expect(res.text).toContain(NEW_FACT);
  });

  // characterization
  it("refuses a replace when the newest reply did not ask about that memory", async () => {
    const c = await setup([ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })), say("Sorry.")]);
    const res = await send(c, "keep the new one");
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("refuses a question about an unknown memory id", async () => {
    const c = await setup([ask(use("a1", "ask_conflict", { memory_ids: ["nope"] })), say("Sorry.")]);
    const res = await send(c, "I can eat tuna three times a week now");
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("undoes a replace by deleting the new memory and putting the old one back", async () => {
    const c = await setup([
      ...ASK_TURNS,
      ask(use("r1", "replace_memory", { text: NEW_FACT, old_memory_id: OLD_ID })),
      say("Done."),
      ask(use("u1", "undo_last", {})),
      say("Undone."),
    ]);
    await send(c, "I can eat tuna three times a week now");
    await send(c, "keep the new one");
    await send(c, "undo that");
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
  });

  // characterization
  it("passes over a reply that only asked when undoing", async () => {
    const c = await setup([...ASK_TURNS, ask(use("u1", "undo_last", {})), say("Nothing.")]);
    await send(c, "I can eat tuna three times a week now");
    const res = await send(c, "undo that");
    expect(res.outcome).toBe("nothing_to_undo");
    expect((await c.messages.listMemories()).map((memory) => memory.text)).toEqual([OLD_FACT]);
  });
});
