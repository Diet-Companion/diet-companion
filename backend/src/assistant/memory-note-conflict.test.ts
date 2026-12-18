import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryPlanningNotesStore } from "../planning-notes-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const ZONE = "Europe/Berlin";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

// Made up, as in REQ-032/AC-007 and AC-017.
const NOTE = "tuna is fine every day";
const CHANGED_NOTE = "tuna at most twice a week";
const FACT = "I can't eat tuna more than twice a week";

async function setup(script: readonly FakeConverseTurn[], note: string = NOTE) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => "e-1");
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  const notes = new InMemoryPlanningNotesStore();
  if (note !== "") await notes.save(note, NOON);
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: new InMemoryTargetStore(),
    dishStore: new InMemoryDishStore(() => "d-1"),
    messageStore: messages,
    planningNotesStore: notes,
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, messages, notes, fake };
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
  ask(use("a1", "ask_conflict", { planning_note: true })),
  say("Which do you want to keep, the note or the new fact?"),
];

const memoryTexts = async (c: Ctx): Promise<string[]> => (await c.messages.listMemories()).map((memory) => memory.text);

describe("the assistant asks when a new fact contradicts a planning note", () => {
  // cites: REQ-032/AC-007
  it("asks which to keep, the note or the new fact, and saves no memory", async () => {
    const c = await setup(ASK_TURNS);
    const res = await send(c, FACT);
    expect(res.memory_outcome).toBe("asked_note_conflict");
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.removed_memory_ids).toEqual([]);
    expect(await memoryTexts(c)).toEqual([]);
    expect((await c.notes.read()).text).toBe(NOTE);
    // The model saw the note as data, to compare the fact with it.
    expect(resultsOf(c, 1)[0]!.content).toContain(`<data kind="planning_notes">${NOTE}</data>`);
  });

  // cites: REQ-032/AC-007
  it("refuses a save in the message that asked, so no memory is saved before the answer", async () => {
    const c = await setup([
      ask(use("a1", "ask_conflict", { planning_note: true })),
      ask(use("s1", "save_memory", { text: FACT })),
      say("Which do you want to keep?"),
    ]);
    const res = await send(c, FACT);
    expect(resultsOf(c, 2).map((block) => block.is_error)).toEqual([true]);
    expect(await memoryTexts(c)).toEqual([]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.memory_outcome).toBe("asked_note_conflict");
  });

  // cites: REQ-032/AC-016
  it("saves no memory, leaves the note and points to the notes screen when the Owner keeps the new fact", async () => {
    const c = await setup([...ASK_TURNS, ask(use("n1", "answer_note_conflict", { keep: "new_fact" })), say("Okay.")]);
    await send(c, FACT);
    const res = await send(c, "keep the new fact");
    expect(res.memory_outcome).toBe("note_change_advised");
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.asked_memory_ids).toEqual([]);
    expect(await memoryTexts(c)).toEqual([]);
    expect((await c.notes.read()).text).toBe(NOTE);
    expect(res.text).toContain("notes screen");
  });

  // cites: REQ-032/AC-016
  it("saves nothing when a save follows the answer in the same message", async () => {
    const c = await setup([
      ...ASK_TURNS,
      ask(use("n1", "answer_note_conflict", { keep: "new_fact" })),
      ask(use("s1", "save_memory", { text: FACT })),
      say("Okay."),
    ]);
    await send(c, FACT);
    const res = await send(c, "keep the new fact");
    expect(resultsOf(c, 5)[0]).toMatchObject({ is_error: true });
    expect(await memoryTexts(c)).toEqual([]);
    expect(res.memory_outcome).toBe("note_change_advised");
  });

  // cites: REQ-032/AC-017
  it("saves the fact once the note is changed, with 'Remembered:' and no question", async () => {
    const c = await setup([
      ...ASK_TURNS,
      ask(use("n1", "answer_note_conflict", { keep: "new_fact" })),
      say("Okay."),
      ask(use("l2", "list_memories", {})),
      ask(use("s1", "save_memory", { text: FACT })),
      say("Saved."),
    ]);
    await send(c, FACT);
    await send(c, "keep the new fact");
    await c.notes.save(CHANGED_NOTE, NOON);
    const res = await send(c, FACT);
    expect(await memoryTexts(c)).toEqual([FACT]);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.saved_memory_ids).toHaveLength(1);
    expect(res.asked_memory_ids).toEqual([]);
    expect(res.text).toContain(`Remembered: ${FACT}`);
    expect((await c.notes.read()).text).toBe(CHANGED_NOTE);
  });

  // cites: REQ-032/AC-018
  it("saves no memory and leaves the note when the Owner keeps the note", async () => {
    const c = await setup([...ASK_TURNS, ask(use("n1", "answer_note_conflict", { keep: "note" })), say("Okay.")]);
    await send(c, FACT);
    const res = await send(c, "keep the note");
    expect(res.memory_outcome).toBe("note_kept");
    expect(res.saved_memory_ids).toEqual([]);
    expect(await memoryTexts(c)).toEqual([]);
    expect((await c.notes.read()).text).toBe(NOTE);
  });

  // characterization
  it("refuses an answer when the newest reply did not ask about a note", async () => {
    const c = await setup([ask(use("n1", "answer_note_conflict", { keep: "new_fact" })), say("Sorry.")]);
    const res = await send(c, "keep the new fact");
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("refuses a question about a note when there is no planning note", async () => {
    const c = await setup([ask(use("a1", "ask_conflict", { planning_note: true })), say("Sorry.")], "");
    const res = await send(c, FACT);
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("refuses a question that names both memories and the note", async () => {
    const c = await setup([ask(use("a1", "ask_conflict", { planning_note: true, memory_ids: ["k-1"] })), say("Sorry.")]);
    const res = await send(c, FACT);
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("passes over a reply that only asked about a note when undoing", async () => {
    const c = await setup([...ASK_TURNS, ask(use("u1", "undo_last", {})), say("Nothing.")]);
    await send(c, FACT);
    const res = await send(c, "undo that");
    expect(res.outcome).toBe("nothing_to_undo");
  });
});
