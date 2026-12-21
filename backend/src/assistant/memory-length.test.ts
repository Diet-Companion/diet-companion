import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryPlanningNotesStore } from "../planning-notes-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const NOW = new Date("2026-12-10T11:00:00.000Z");
const SAVED = new Date("2026-12-01T09:00:00.000Z");
const BASE = "tuna at most twice a week";
const padTo = (n: number): string => BASE + "x".repeat(n - BASE.length);

function routeSetup() {
  let k = 0;
  const plans = new InMemoryPlanStore(() => `e-${++k}`);
  const messages = new InMemoryMessageStore(plans, undefined, () => `m-${++k}`);
  const notes = new InMemoryPlanningNotesStore();
  const app = buildApp({ planStore: plans, messageStore: messages, planningNotesStore: notes, clock: () => NOW, isOwner: () => true });
  return { app, messages, notes };
}

const patch = (c: ReturnType<typeof routeSetup>, id: string, text: string) =>
  c.app.inject({ method: "PATCH", url: `/assistant/memories/${id}`, payload: { text } });

describe("memory text limit on the memory page route", () => {
  // cites: REQ-032/AC-026, R-036
  it("accepts a text of exactly 500 characters and the memory reads it", async () => {
    const c = routeSetup();
    const memory = c.messages.seedMemory(BASE, SAVED);
    const res = await patch(c, memory.id, padTo(500));
    expect(res.statusCode).toBe(200);
    expect((await c.messages.listMemories())[0]?.text).toBe(padTo(500));
  });

  // cites: REQ-032/AC-026, R-036, IF-001@2.9.0#editMemory
  it("counts code points, so 500 emoji are accepted", async () => {
    const c = routeSetup();
    const memory = c.messages.seedMemory(BASE, SAVED);
    const text = "\u{1F600}".repeat(500);
    expect((await patch(c, memory.id, text)).statusCode).toBe(200);
    expect((await c.messages.listMemories())[0]?.text).toBe(text);
  });

  // cites: REQ-032/AC-027, AC-028, R-036, IF-001@2.9.0#editMemory
  it("refuses 501 characters with memory.too_long, max and length, and keeps the memory and the notes", async () => {
    const c = routeSetup();
    await c.notes.save("I swim on Tuesdays", NOW);
    const memory = c.messages.seedMemory(BASE, SAVED);
    const res = await patch(c, memory.id, padTo(501));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "memory.too_long", max: 500, length: 501 });
    expect((await c.messages.listMemories())[0]?.text).toBe(BASE);
    expect((await c.notes.read()).text).toBe("I swim on Tuesdays");
  });

  // cites: REQ-032/AC-028, R-036, IF-001@2.9.0#editMemory
  it("refuses 501 emoji by code point count, not by UTF-16 length", async () => {
    const c = routeSetup();
    const memory = c.messages.seedMemory(BASE, SAVED);
    const res = await patch(c, memory.id, "\u{1F600}".repeat(501));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "memory.too_long", max: 500, length: 501 });
    expect((await c.messages.listMemories())[0]?.text).toBe(BASE);
  });
});

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

async function assistantSetup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const plans = new InMemoryPlanStore(() => `e-${++k}`);
  const messages = new InMemoryMessageStore(plans, undefined, () => `k-${++k}`);
  const app = buildApp({
    store: new InMemoryProductStore(() => `p-${++k}`),
    planStore: plans,
    messageStore: messages,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: "Europe/Berlin",
    conversationProvider: createFakeConversation(script),
    conversationStore: new InMemoryConversationStore(() => `c-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, messages };
}

const FACT = "Tuna at most twice a week";

describe("memory text limit when the assistant saves", () => {
  // cites: REQ-032/AC-037, R-036
  it("refuses a 501-character text without saving, and saves the shortened fact the reply shows", async () => {
    const long = FACT + " " + "because of a long made-up reason ".repeat(20);
    const shortened = FACT;
    const c = await assistantSetup([
      ask(use("m1", "save_memory", { text: long })),
      ask(use("m2", "save_memory", { text: shortened })),
      say("Noted."),
    ]);
    expect(Array.from(long).length).toBeGreaterThan(500);
    const res = await c.app.inject({
      method: "POST",
      url: "/assistant/messages",
      headers: { "x-run-id": "run-1" },
      payload: { text: long },
    });
    expect(res.statusCode).toBe(200);
    const kept = await c.messages.listMemories();
    expect(kept).toHaveLength(1);
    expect(Array.from(kept[0]!.text).length).toBeLessThanOrEqual(500);
    expect(kept[0]?.text).toContain("Tuna at most twice a week");
    expect(res.json().text).toContain(`Remembered: ${kept[0]!.text}`);
  });

  // cites: REQ-032/AC-037, R-036
  it("saves nothing when the model's text stays over 500 characters", async () => {
    const long = FACT + " " + "y".repeat(500);
    const c = await assistantSetup([ask(use("m1", "save_memory", { text: long })), say("Sorry.")]);
    await c.app.inject({
      method: "POST",
      url: "/assistant/messages",
      headers: { "x-run-id": "run-1" },
      payload: { text: long },
    });
    expect(await c.messages.listMemories()).toEqual([]);
  });
});
