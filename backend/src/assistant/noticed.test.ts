import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { MEALS, type Meal } from "../plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";
import { noticedCandidates } from "./noticed.js";

const ZONE = "Europe/Berlin";
// A Thursday. The look-back window is the 28 days before it: 2026-11-12 to 2026-12-09 (operator decision, #540 comment 7851794181).
const TODAY = "2026-12-10";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const LONG_AGO = new Date(Date.UTC(2026, 10, 1, 11, 0));
const CANDIDATE = "meal_skipped:brunch:sunday";
const PATTERN = "Brunch is usually skipped on Sundays";

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });

async function setup(script: readonly FakeConverseTurn[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
  let k = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const targets = new InMemoryTargetStore();
  await products.add({ name: "Cooked rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" });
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

/** Logs one entry in each of the given meals on a day (made-up data). */
async function logMeals(plans: InMemoryPlanStore, day: string, meals: readonly Meal[]): Promise<void> {
  await plans.mutate(
    day,
    LONG_AGO,
    async (tx) => {
      for (const meal of meals) {
        await tx.add({ meal, product_id: "p-1", dish_id: null, grams: 100, pieces: null, from_dish_id: null });
      }
    },
    "log",
  );
}

const WITHOUT_BRUNCH = MEALS.filter((meal) => meal !== "brunch");

interface Reply {
  outcome: string;
  text: string;
  memory_outcome: string | null;
  saved_memory_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

const firstUserText = (c: Ctx): string => {
  const messages = c.fake.calls[0]!.request.messages as Array<{ content: unknown }>;
  return String(messages[messages.length - 1]!.content);
};

describe("the assistant notices patterns seen on at least 3 separate days", () => {
  // cites: REQ-032/AC-003
  it("saves one noticed memory for brunch skipped on three Sundays and says Noticed:", async () => {
    const c = await setup([ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE })), say("Done.")]);
    for (const day of ["2026-11-22", "2026-11-29", "2026-12-06"]) await logMeals(c.plans, day, WITHOUT_BRUNCH);
    const res = await send(c, "How is my day?");
    const kept = await c.messages.listMemories();
    expect(kept).toHaveLength(1);
    expect(kept[0]?.text).toBe(PATTERN);
    expect(kept[0]?.origin).toBe("noticed");
    expect(res.text).toContain(`Noticed: ${PATTERN}`);
    expect(res.memory_outcome).toBe("noticed_saved");
    expect(res.saved_memory_ids).toEqual([kept[0]?.id]);
    // The pattern was offered to the model as data with the Owner's message.
    expect(firstUserText(c)).toContain(`<data kind="noticed_candidates">`);
    expect(firstUserText(c)).toContain(CANDIDATE);
  });

  // cites: REQ-032/AC-004
  it("saves no memory and says no Noticed: when brunch was skipped on only two Sundays", async () => {
    const c = await setup([ask(use("n1", "save_noticed_memory", { candidate_id: CANDIDATE })), say("Nothing to note.")]);
    await logMeals(c.plans, "2026-11-22", MEALS);
    for (const day of ["2026-11-29", "2026-12-06"]) await logMeals(c.plans, day, WITHOUT_BRUNCH);
    const res = await send(c, "How is my day?");
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.text).not.toContain("Noticed:");
    expect(res.memory_outcome).toBeNull();
    expect(res.saved_memory_ids).toEqual([]);
    // Nothing was offered, and the call naming a pattern anyway was refused.
    expect(firstUserText(c)).not.toContain("noticed_candidates");
    const messages = c.fake.calls[1]!.request.messages as Array<{ content: unknown }>;
    const results = messages[messages.length - 1]!.content as Array<{ is_error?: boolean }>;
    expect(results[0]).toMatchObject({ is_error: true });
  });

  // cites: REQ-032/AC-003
  it("refuses a candidate id that was not offered, saving nothing", async () => {
    const c = await setup([ask(use("n1", "save_noticed_memory", { candidate_id: "meal_skipped:lunch:monday" })), say("Sorry.")]);
    for (const day of ["2026-11-22", "2026-11-29", "2026-12-06"]) await logMeals(c.plans, day, WITHOUT_BRUNCH);
    const res = await send(c, "hello");
    expect(await c.messages.listMemories()).toEqual([]);
    expect(res.text).not.toContain("Noticed:");
  });
});

describe("noticedCandidates", () => {
  const plansWith = async (days: Record<string, readonly Meal[]>) => {
    const plans = new InMemoryPlanStore(() => `e-${Math.random()}`);
    for (const [day, meals] of Object.entries(days)) await logMeals(plans, day, meals);
    return plans;
  };

  // cites: REQ-032/AC-003
  it("offers a meal left out on 3 distinct dates of one weekday", async () => {
    const plans = await plansWith({
      "2026-11-22": WITHOUT_BRUNCH,
      "2026-11-29": WITHOUT_BRUNCH,
      "2026-12-06": WITHOUT_BRUNCH,
    });
    expect(await noticedCandidates(plans, [], TODAY)).toEqual([{ id: CANDIDATE, text: PATTERN }]);
  });

  // cites: REQ-032/AC-004
  it("offers nothing for 2 dates", async () => {
    const plans = await plansWith({ "2026-11-29": WITHOUT_BRUNCH, "2026-12-06": WITHOUT_BRUNCH });
    expect(await noticedCandidates(plans, [], TODAY)).toEqual([]);
  });

  // cites: REQ-032/AC-004
  it("does not count a Sunday outside the 28-day window", async () => {
    const plans = await plansWith({
      "2026-11-08": WITHOUT_BRUNCH,
      "2026-11-29": WITHOUT_BRUNCH,
      "2026-12-06": WITHOUT_BRUNCH,
    });
    expect(await noticedCandidates(plans, [], TODAY)).toEqual([]);
  });

  // cites: REQ-032/AC-003
  it("leaves out a pattern a memory already states", async () => {
    const plans = await plansWith({
      "2026-11-22": WITHOUT_BRUNCH,
      "2026-11-29": WITHOUT_BRUNCH,
      "2026-12-06": WITHOUT_BRUNCH,
    });
    const memory = { id: "k-1", text: PATTERN, origin: "noticed" as const, created_at: LONG_AGO };
    expect(await noticedCandidates(plans, [memory], TODAY)).toEqual([]);
  });

  // characterization
  it("does not count a day with no log entry at all", async () => {
    const plans = await plansWith({ "2026-11-22": WITHOUT_BRUNCH, "2026-11-29": WITHOUT_BRUNCH });
    expect(await noticedCandidates(plans, [], TODAY)).toEqual([]);
  });
});
