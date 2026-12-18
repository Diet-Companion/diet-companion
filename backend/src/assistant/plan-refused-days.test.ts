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

const ZONE = "Europe/Berlin";
/** The controlled clock of REQ-028: 2026-12-10 12:00 in the Owner's time zone (noon in Berlin, UTC+1). */
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
const AFTER_TOMORROW = "2026-12-12";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const planCall = (input: unknown): FakeConverseReply => ask(use("p1", "plan_today", input));
const optionsCall = (input: unknown = {}): FakeConverseReply => ask(use("o1", "plan_options", input));
const ITEMS = [{ meal: "breakfast", product_id: "p-1", grams: 100 }];

async function setup(script: readonly FakeConverseTurn[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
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
  await products.add({ name: "Rice", shop: "Shop A", calories: 130, protein: 3, fat: 1, source: "manual" });
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  outcome: string;
  screen_ref: string | null;
  saved_entry_ids: string[];
}

async function send(c: Ctx, text: string): Promise<Reply> {
  const res = await c.app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as Reply;
}

/** Every plan entry stored for the days the tests look at. */
async function planned(c: Ctx): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const day of [YESTERDAY, TODAY, "2026-12-11", AFTER_TOMORROW]) out.push(...(await c.plans.read(day, "plan")).entries);
  return out;
}

const toolResult = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  const results = messages[messages.length - 1]!.content as Array<{ content: string; is_error?: boolean }>;
  return JSON.parse(results[0]!.content) as { error: string };
};

describe("plan by talking refuses days that cannot be planned", () => {
  // cites: REQ-028/AC-020
  it("saves nothing and answers day_not_plannable for yesterday, which was never closed", async () => {
    const c = await setup([planCall({ items: ITEMS, day_offset: -1 }), say("Cannot plan that day.")]);

    const res = await send(c, "plan yesterday");

    expect(res.outcome).toBe("day_not_plannable");
    expect(res.saved_entry_ids).toEqual([]);
    expect(await planned(c)).toEqual([]);
    expect(toolResult(c, 1).error).toBe("plan.day_out_of_range");
  });

  // cites: REQ-028/AC-020
  it("answers day_not_plannable when plan_options is asked about yesterday", async () => {
    const c = await setup([optionsCall({ day_offset: -1 }), say("Cannot plan that day.")]);

    const res = await send(c, "plan yesterday");

    expect(res.outcome).toBe("day_not_plannable");
    expect(await planned(c)).toEqual([]);
  });

  // cites: REQ-028/AC-026
  it("saves nothing and answers day_not_plannable for the day after tomorrow, today open", async () => {
    const c = await setup([planCall({ items: ITEMS, day_offset: 2 }), say("Cannot plan that day.")]);

    const res = await send(c, "plan the day after tomorrow");

    expect(res.outcome).toBe("day_not_plannable");
    expect(await planned(c)).toEqual([]);
    expect(toolResult(c, 1).error).toBe("plan.day_out_of_range");
  });

  // cites: REQ-028/AC-037
  it("answers day_not_plannable, not day_closed, for a closed yesterday", async () => {
    const c = await setup([planCall({ items: ITEMS, day_offset: -1 }), say("Cannot plan that day.")]);
    c.plans.seedClosed(YESTERDAY);

    const res = await send(c, "plan yesterday");

    expect(res.outcome).toBe("day_not_plannable");
    expect(res.outcome).not.toBe("day_closed");
    expect(await planned(c)).toEqual([]);
  });

  // cites: REQ-028/AC-039
  it("saves nothing and answers day_closed with plan:2026-12-10 for a closed today", async () => {
    const c = await setup([optionsCall(), say("Today is closed.")]);
    c.plans.seedClosed(TODAY);

    const res = await send(c, "plan today");

    expect(res.outcome).toBe("day_closed");
    expect(res.screen_ref).toBe(`plan:${TODAY}`);
    expect(await planned(c)).toEqual([]);
  });

  // cites: REQ-028/AC-039
  it("answers day_closed with plan:2026-12-10 when plan_today is called on a closed today", async () => {
    const c = await setup([planCall({ items: ITEMS }), say("Today is closed.")]);
    c.plans.seedClosed(TODAY);

    const res = await send(c, "plan today");

    expect(res.outcome).toBe("day_closed");
    expect(res.screen_ref).toBe(`plan:${TODAY}`);
    expect(await planned(c)).toEqual([]);
  });
});
