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
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const EARLIER = new Date(Date.UTC(2026, 11, 8, 11, 0));
const LONG_AGO = new Date(Date.UTC(2026, 10, 1, 11, 0));

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

// Made up. The seeded memory gets the id k-1 and the next one saved k-2.
const BRUNCH = "brunch is usually skipped on Sundays";
const TUNA = "tuna at most twice a week";
const SKIP_BRUNCH = "I skip brunch on Sundays";
const NEW_BRUNCH = "I eat brunch on Sundays now";
const CANDIDATE = "meal_skipped:brunch:sunday";
const PATTERN = "Brunch is usually skipped on Sundays";

async function setup(script: readonly FakeConverseTurn[], seed: boolean) {
  let m = 0;
  let k = 0;
  let e = 0;
  const products = new InMemoryProductStore(() => "p-1");
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  await products.add({ name: "Cooked rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" });
  const fake = createFakeConversation(script);
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  if (seed) messages.seedMemory(BRUNCH, EARLIER);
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
  return { app, plans, messages, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  text: string;
  memory_outcome: string | null;
  memory_refusal: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
  asked_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const texts = async (c: Ctx): Promise<string[]> => (await c.messages.listMemories()).map((memory) => memory.text);

/** The tool results the model was sent after its call number `call` (0-based). */
function resultsAfter(c: Ctx, call: number): Array<{ content: string; is_error?: boolean }> {
  const sent = c.fake.calls[call + 1]!.request.messages as Array<{ content: unknown }>;
  return sent[sent.length - 1]!.content as Array<{ content: string; is_error?: boolean }>;
}

describe("a message changes at most one memory", () => {
  // cites: REQ-032/AC-031, R-038
  it("keeps the first stated fact, refuses the second with the reason and names it", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA }), use("s2", "save_memory", { text: SKIP_BRUNCH })),
        say("Only one memory change is made per message, so I did not save that you skip brunch on Sundays. Send it in a new message."),
      ],
      false,
    );
    const res = await send(c, "I can't eat tuna more than twice a week, and I skip brunch on Sundays");
    expect(await texts(c)).toEqual([TUNA]);
    expect(res.saved_memory_ids).toEqual([(await c.messages.listMemories())[0]!.id]);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.memory_refusal).toBe("one_change_per_message");
    const results = resultsAfter(c, 0);
    expect(results[0]!.is_error).toBeFalsy();
    expect(results[1]).toMatchObject({ is_error: true });
    expect(results[1]!.content).toContain("memory.one_change_refused");
    expect(results[1]!.content).toContain(SKIP_BRUNCH);
  });

  // cites: REQ-032/AC-031, R-038
  it("reads the refusal back on the stored reply and never on a reply that refused nothing", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA }), use("s2", "save_memory", { text: SKIP_BRUNCH })),
        say("Only one change per message."),
        say("Hello."),
      ],
      false,
    );
    await send(c, "tuna twice a week, and I skip brunch on Sundays");
    const plain = await send(c, "hello");
    expect(plain.memory_refusal).toBeNull();
    const day = await c.app.inject({ method: "GET", url: "/assistant/conversations/2026-12-10" });
    const messages = (day.json() as { messages: Array<{ role: string; memory_refusal?: string }> }).messages;
    expect(messages.filter((message) => message.memory_refusal === "one_change_per_message")).toHaveLength(1);
    expect(messages.filter((message) => message.role === "assistant")[1]).not.toHaveProperty("memory_refusal");
  });

  // cites: REQ-032/AC-032, R-038
  it("keeps an existing memory and asks no question when a second fact would replace it", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA }), use("a1", "ask_conflict", { memory_ids: ["k-1"] })),
        say("Only one memory change is made per message, so I did not save that you eat brunch on Sundays now. Send it in a new message."),
        ask(use("r1", "replace_memory", { text: NEW_BRUNCH, old_memory_id: "k-1" })),
        say("Nothing changed."),
      ],
      true,
    );
    const res = await send(c, "I can't eat tuna more than twice a week, and I eat brunch on Sundays now");
    expect(await texts(c)).toEqual([BRUNCH, TUNA]);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.memory_refusal).toBe("one_change_per_message");
    expect(res.asked_memory_ids).toEqual([]);
    expect(resultsAfter(c, 0)[1]!.content).toContain("memory.one_change_refused");
    // No question is pending: the next message may not replace the memory.
    const next = await send(c, "yes, replace it");
    expect(await texts(c)).toEqual([BRUNCH, TUNA]);
    expect(next.memory_refusal).toBeNull();
    expect(resultsAfter(c, 2)[0]).toMatchObject({ is_error: true });
  });

  // cites: REQ-032/AC-032, R-038
  it("refuses a replacement that follows a save in the same message and keeps the old memory", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA }), use("r1", "replace_memory", { text: NEW_BRUNCH, old_memory_id: "k-1" })),
        say("Only one change per message."),
      ],
      true,
    );
    const res = await send(c, "tuna twice a week, and brunch on Sundays now");
    expect(await texts(c)).toEqual([BRUNCH, TUNA]);
    expect(res.memory_refusal).toBe("one_change_per_message");
    expect(res.removed_memory_ids).toEqual([]);
    expect(resultsAfter(c, 0)[1]!.content).toContain("memory.one_change_refused");
  });

  // cites: REQ-032/AC-033, R-038
  it("deletes the memory on forget that and refuses a fact stated in the same message", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA })),
        say("Noted."),
        ask(use("f1", "forget_memory", {}), use("s2", "save_memory", { text: SKIP_BRUNCH })),
        say("Only one memory change is made per message, so I did not save that you skip brunch on Sundays. Send it in a new message."),
      ],
      true,
    );
    await send(c, "I eat tuna at most twice a week");
    const res = await send(c, "forget that, and I skip brunch on Sundays");
    expect(await texts(c)).toEqual([BRUNCH]);
    expect(res.memory_outcome).toBe("forgotten");
    expect(res.removed_memory_ids).toEqual(["k-2"]);
    expect(res.saved_memory_ids).toEqual([]);
    expect(res.memory_refusal).toBe("one_change_per_message");
    expect(resultsAfter(c, 2)[1]!.content).toContain("memory.one_change_refused");
  });

  // cites: REQ-032/AC-033, R-038
  it("refuses a second forget in the same message", async () => {
    const c = await setup(
      [ask(use("s1", "save_memory", { text: TUNA })), say("Noted."), ask(use("f1", "forget_memory", {}), use("f2", "forget_memory", {})), say("Done.")],
      true,
    );
    await send(c, "I eat tuna at most twice a week");
    const res = await send(c, "forget that, forget that");
    expect(await texts(c)).toEqual([BRUNCH]);
    expect(res.memory_refusal).toBe("one_change_per_message");
  });

  // cites: R-038
  it("keeps a stated fact over a noticed pattern and drops the pattern with no refusal", async () => {
    const c = await setup(
      [
        ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE }), use("s1", "save_memory", { text: TUNA })),
        say("Noted."),
      ],
      false,
    );
    for (const day of ["2026-11-22", "2026-11-29", "2026-12-06"]) {
      await c.plans.mutate(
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
    const res = await send(c, "I eat tuna at most twice a week");
    expect(await texts(c)).toEqual([TUNA]);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.memory_refusal).toBeNull();
    expect(res.text).not.toContain("Noticed:");
    expect(res.saved_memory_ids).toHaveLength(1);
    expect(resultsAfter(c, 0)[1]!.content).toContain("noticed_pattern_dropped");
  });

  // cites: R-038
  it("drops a noticed pattern that comes after a stated fact with no refusal", async () => {
    const c = await setup(
      [
        ask(use("s1", "save_memory", { text: TUNA }), use("n1", "save_noticed_memory", { candidate_id: CANDIDATE })),
        say("Noted."),
      ],
      false,
    );
    for (const day of ["2026-11-22", "2026-11-29", "2026-12-06"]) {
      await c.plans.mutate(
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
    const res = await send(c, "I eat tuna at most twice a week");
    expect(await texts(c)).toEqual([TUNA]);
    expect(res.memory_refusal).toBeNull();
    expect(res.text).not.toContain(`Noticed: ${PATTERN}`);
    expect(resultsAfter(c, 0)[1]).toMatchObject({ is_error: true });
  });
});
