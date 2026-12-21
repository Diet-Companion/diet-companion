import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { MEALS } from "../plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const ZONE = "Europe/Berlin";
// A Thursday. The three Sundays are inside the 28-day look-back window (made up data).
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const LONG_AGO = new Date(Date.UTC(2026, 10, 1, 11, 0));
const SUNDAYS = ["2026-11-22", "2026-11-29", "2026-12-06"];
const CANDIDATE = "meal_skipped:brunch:sunday";
const PATTERN = "Brunch is usually skipped on Sundays";
const STATED = "I usually skip brunch on Sundays";
const WITHOUT_BRUNCH = MEALS.filter((meal) => meal !== "brunch");

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => `e-${++k}`);
  await products.add({ name: "Cooked rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" });
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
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
  for (const day of SUNDAYS) {
    await plans.mutate(
      day,
      LONG_AGO,
      async (tx) => {
        for (const meal of WITHOUT_BRUNCH) {
          await tx.add({ meal, product_id: "p-1", dish_id: null, grams: 100, pieces: null, from_dish_id: null });
        }
      },
      "log",
    );
  }
  return { app, messages, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  text: string;
  memory_outcome: string | null;
  saved_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

/** The text of the Owner message the model got in call `n`. */
function modelText(c: Ctx, n: number): string {
  return JSON.stringify(c.fake.calls[n]!.request.messages);
}

describe("a deleted noticed pattern is not offered again", () => {
  // cites: REQ-032/AC-029, R-037
  it("offers and saves nothing for a pattern deleted on the memory page", async () => {
    const c = await setup([ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE })), say("Done.")]);
    const seeded = c.messages.seedMemory(PATTERN, LONG_AGO, "noticed", CANDIDATE);
    const del = await c.app.inject({ method: "DELETE", url: `/assistant/memories/${seeded.id}` });
    expect(del.statusCode).toBe(204);
    const res = await send(c, "How is my day?");
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.text).not.toContain("Noticed:");
    expect(res.memory_outcome).toBeNull();
    expect(modelText(c, 0)).not.toContain("noticed_candidates");
  });

  // cites: REQ-032/AC-029, R-037
  it("keeps the pattern offered when a noticed memory with no key is deleted", async () => {
    const c = await setup([say("Fine.")]);
    const seeded = c.messages.seedMemory(PATTERN, LONG_AGO, "noticed");
    await c.app.inject({ method: "DELETE", url: `/assistant/memories/${seeded.id}` });
    await send(c, "How is my day?");
    expect(modelText(c, 0)).toContain(CANDIDATE);
  });

  // cites: REQ-032/AC-034, R-037
  it("offers and saves nothing for a pattern deleted with 'forget that'", async () => {
    const c = await setup([
      ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE })),
      say("Done."),
      ask(use("f1", "forget_memory", {})),
      say("Forgotten."),
      ask(use("n2", "save_noticed_memory", { candidate_id: CANDIDATE })),
      say("Nothing."),
    ]);
    const first = await send(c, "How is my day?");
    expect(first.text).toContain(`Noticed: ${PATTERN}`);
    await send(c, "forget that");
    expect(await c.messages.listMemories()).toEqual([]);
    const res = await send(c, "How is my day now?");
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.text).not.toContain("Noticed:");
    expect(res.saved_memory_ids).toEqual([]);
    expect(modelText(c, 4)).not.toContain("noticed_candidates");
  });

  // cites: REQ-032/AC-030, R-037
  it("saves the same fact when the Owner states it after the deletion", async () => {
    const c = await setup([ask(use("s1", "save_memory", { text: STATED })), say("Noted.")]);
    const seeded = c.messages.seedMemory(PATTERN, LONG_AGO, "noticed", CANDIDATE);
    await c.app.inject({ method: "DELETE", url: `/assistant/memories/${seeded.id}` });
    const res = await send(c, STATED);
    const kept = await c.messages.listMemories();
    expect(kept.map((memory) => memory.text)).toEqual([STATED]);
    expect(res.text).toContain(`Remembered: ${STATED}`);
  });
});
