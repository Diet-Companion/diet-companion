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
const NOON = new Date(Date.UTC(2026, 11, 21, 11, 0));
const LONG_AGO = new Date(Date.UTC(2026, 10, 1, 11, 0));
// Made up. The three Sundays of AC-035 and AC-036.
const SUNDAYS = ["2026-12-06", "2026-12-13", "2026-12-20"];
const TUNA = "tuna at most twice a week";
const CANDIDATE = "meal_skipped:brunch:sunday";
const PATTERN = "Brunch is usually skipped on Sundays";

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

async function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  let k = 0;
  let e = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  await products.add({ name: "Cooked rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" });
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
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
  for (const day of SUNDAYS) {
    await plans.mutate(
      day,
      LONG_AGO,
      async (tx) => {
        for (const meal of MEALS.filter((item) => item !== "brunch")) {
          await tx.add({ meal, product_id: "p-1", dish_id: null, grams: 100, pieces: null, from_dish_id: null });
        }
      },
      "log",
    );
  }
  return { app, messages };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function send(c: Ctx, text: string): Promise<{ text: string; memory_refusal: string | null }> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as { text: string; memory_refusal: string | null };
}

const texts = async (c: Ctx): Promise<string[]> => (await c.messages.listMemories()).map((memory) => memory.text);

describe("a stated fact is kept over a noticed pattern in the same message", () => {
  // cites: REQ-032/AC-035, R-038
  it("saves only the stated fact and shows no Noticed line", async () => {
    const c = await setup([
      ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE }), use("s1", "save_memory", { text: TUNA })),
      say("Noted."),
    ]);
    const res = await send(c, "I can't eat tuna more than twice a week");
    expect(await texts(c)).toEqual([TUNA]);
    expect(res.text).not.toContain("Noticed:");
  });

  // cites: REQ-032/AC-036, R-038
  it("offers the dropped pattern in a later message that states no fact", async () => {
    const c = await setup([
      ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE }), use("s1", "save_memory", { text: TUNA })),
      say("Noted."),
      ask(use("n2", "save_noticed_memory", { candidate_id: CANDIDATE })),
      say("Hello."),
    ]);
    await send(c, "I can't eat tuna more than twice a week");
    const later = await send(c, "How does my day look?");
    const saved = await texts(c);
    expect(saved).toHaveLength(2);
    expect(saved.map((text) => text.toLowerCase())).toContain(PATTERN.toLowerCase());
    expect(later.text).toContain(`Noticed: ${PATTERN}`);
  });
});
