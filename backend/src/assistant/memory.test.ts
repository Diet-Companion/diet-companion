import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const EARLIER = new Date(Date.UTC(2026, 11, 8, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
});
// Made up, per 100 g. The ids follow this order.
const CATALOG: NewProduct[] = [
  item("Cooked rice", 130, 3, 1),
  item("Chicken", 160, 30, 4),
  item("Nut mix", 600, 20, 50),
  item("Tuna", 130, 28, 1),
];
const P = { rice: "p-1", chicken: "p-2", nuts: "p-3", tuna: "p-4" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

const FACT = "Tuna at most twice a week";

async function setup(script: readonly FakeConverseTurn[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const targets = new InMemoryTargetStore();
  for (const [nutrient, minimum, maximum] of [
    ["calories", 1800, 2200],
    ["protein", 90, 130],
    ["fat", 50, 80],
  ] as const) {
    await targets.save({ nutrient, minimum, maximum, effective_from: "2026-01-01" });
  }
  for (const product of CATALOG) await products.add(product);
  const messages = new InMemoryMessageStore(plans, products, () => `k-${++k}`);
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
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
  outcome: string;
  text: string;
  saved_entry_ids: string[];
  memory_outcome: string | null;
  saved_memory_ids: string[];
  removed_memory_ids: string[];
  asked_memory_ids: string[];
}

async function sendRaw(c: Ctx, text: string) {
  return c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await sendRaw(c, text);
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

describe("the assistant keeps lasting facts as memories", () => {
  // cites: REQ-032/AC-001
  it("saves one memory with the stated fact, says Remembered: and asks nothing first", async () => {
    const c = await setup([ask(use("m1", "save_memory", { text: FACT })), say("Noted.")]);
    const res = await send(c, "I can't eat tuna more than twice a week");
    const kept = await c.messages.listMemories();
    expect(kept).toHaveLength(1);
    expect(kept[0]?.text).toBe(FACT);
    expect(kept[0]?.origin).toBe("stated");
    expect(res.text).toContain(`Remembered: ${FACT}`);
    expect(res.memory_outcome).toBe("stated_saved");
    expect(res.saved_memory_ids).toEqual([kept[0]?.id]);
    expect(res.removed_memory_ids).toEqual([]);
    expect(res.asked_memory_ids).toEqual([]);
    // No confirmation was asked: the tool call and the final answer are the only two provider calls.
    expect(c.fake.calls).toHaveLength(2);
  });

  // cites: REQ-032/AC-002
  it("logs a one-off meal and saves no memory and no Remembered: line", async () => {
    const c = await setup([
      ask(use("f1", "find_products", { query: "cooked rice" })),
      ask(use("l1", "log_entries", { entries: [{ meal: "lunch", product_id: P.rice, grams: 150 }] })),
      say("Logged."),
    ]);
    const res = await send(c, "Lunch: 150 g cooked rice");
    expect(res.saved_entry_ids).toHaveLength(1);
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.text).not.toContain("Remembered:");
    expect(res.memory_outcome).toBeNull();
    expect(res.saved_memory_ids).toEqual([]);
  });

  // cites: REQ-032/AC-015
  it("hands the memory from an earlier conversation to the planning tool, so the Owner need not repeat it", async () => {
    const c = await setup([
      ask(use("o1", "plan_options", {})),
      ask(
        use("p1", "plan_today", {
          items: [
            { meal: "breakfast", product_id: P.rice, grams: 200 },
            { meal: "brunch", product_id: P.nuts, grams: 50 },
            { meal: "lunch", product_id: P.chicken, grams: 150 },
            { meal: "lunch", product_id: P.rice, grams: 250 },
            { meal: "afternoon_snack", product_id: P.nuts, grams: 50 },
            { meal: "dinner", product_id: P.chicken, grams: 100 },
            { meal: "dinner", product_id: P.rice, grams: 250 },
          ],
        }),
      ),
      say("Here is your plan."),
    ]);
    c.messages.seedMemory("Tuna at most twice a week", EARLIER);
    const res = await send(c, "plan today");
    expect(res.outcome).toBe("planned");
    // The limit reached the model through the tool result; the Owner's message did not hold it.
    const options = resultsOf(c, 1)[0]!.content;
    expect(options).toContain('<data kind="memories">["Tuna at most twice a week"]</data>');
    expect(JSON.stringify(c.fake.calls[0]!.request.messages).toLowerCase()).not.toContain("tuna");
    const planned = (await c.plans.read(TODAY, "plan")).entries;
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.some((entry) => entry.product_id === P.tuna)).toBe(false);
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("sends no memories block when there are no memories", async () => {
    const c = await setup([ask(use("o1", "plan_options", {})), say("Nothing.")]);
    await send(c, "plan today");
    expect(resultsOf(c, 1)[0]!.content).not.toContain("memories");
  });

  // characterization
  it("refuses a blank memory text and saves nothing", async () => {
    const c = await setup([ask(use("m1", "save_memory", { text: "   " })), say("Sorry.")]);
    const res = await send(c, "remember nothing");
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.memory_outcome).toBeNull();
  });

  // characterization
  it("saves no memory when the message fails", async () => {
    const c = await setup([ask(use("m1", "save_memory", { text: FACT })), { content: [], stopReason: "max_tokens" }]);
    const res = await sendRaw(c, "I can't eat tuna more than twice a week");
    expect(res.statusCode).toBe(502);
    expect(await c.messages.listMemories()).toEqual([]);
  });

  // characterization
  it("undoes a reply that saved a memory by deleting it", async () => {
    const c = await setup([ask(use("m1", "save_memory", { text: FACT })), say("Noted."), ask(use("u1", "undo_last", {})), say("Undone.")]);
    await send(c, "I can't eat tuna more than twice a week");
    expect(await c.messages.listMemories()).toHaveLength(1);
    const undone = await send(c, "undo that");
    expect(await c.messages.listMemories()).toEqual([]);
    expect(undone.removed_memory_ids).toHaveLength(1);
    expect(undone.text).toContain("1 memory removed");
  });
});
