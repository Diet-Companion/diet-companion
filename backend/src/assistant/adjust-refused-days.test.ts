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
const DAYS = [YESTERDAY, TODAY, "2026-12-11", AFTER_TOMORROW];
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
// Made up products, per 100 g. The ids follow this order.
const TUNA = "p-1";
const OIL = "p-2";

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const adjustCall = (input: unknown): FakeConverseReply => ask(use("a1", "adjust_plan", input));
const ADD_OIL = [{ meal: "dinner", product_id: OIL, grams: 20 }];

async function setup(script: readonly FakeConverseTurn[], day: string, closed: boolean) {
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
  await products.add({ name: "Tuna", shop: "Shop A", calories: 250, protein: 30, fat: 10, source: "manual" });
  await products.add({ name: "Olive oil", shop: "Shop A", calories: 900, protein: 0, fat: 90, source: "manual" });
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
    isOwner: () => true,
    clock: () => NOON,
    timeZone: ZONE,
    conversationProvider: createFakeConversation(script),
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    assistantLog: () => undefined,
  });
  await app.ready();
  // The planned Tuna is seeded directly in the store, as the test data factory does for days the product doesn't plan.
  await plans.mutate(
    day,
    NOON,
    (tx) => tx.add({ meal: "dinner", product_id: TUNA, dish_id: null, grams: 100, pieces: null, from_dish_id: null }),
    "plan",
  );
  if (closed) plans.seedClosed(day);
  return { app, plans };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function send(c: Ctx, text: string): Promise<{ outcome: string }> {
  const res = await c.app.inject({
    method: "POST",
    url: "/assistant/messages",
    headers: { "x-run-id": "run-1" },
    payload: { text },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { outcome: string };
}

/** Every plan entry stored for the days the tests look at. */
async function planned(c: Ctx): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const day of DAYS) out.push(...(await c.plans.read(day, "plan")).entries);
  return out;
}

describe("adjust a plan by talking refuses days that cannot be planned", () => {
  // cites: REQ-028/AC-035, R-013
  it("changes nothing and answers day_not_plannable for yesterday, which was never closed", async () => {
    const c = await setup([adjustCall({ day_offset: -1, add: ADD_OIL }), say("Cannot.")], YESTERDAY, false);
    const before = await planned(c);

    const res = await send(c, "add 20 g olive oil to dinner of yesterday");

    expect(res.outcome).toBe("day_not_plannable");
    expect(await planned(c)).toEqual(before);
  });

  // cites: REQ-028/AC-036, R-013
  it("changes nothing and answers day_not_plannable for the day after tomorrow, today open", async () => {
    const c = await setup([adjustCall({ day_offset: 2, add: ADD_OIL }), say("Cannot.")], AFTER_TOMORROW, false);
    const before = await planned(c);

    const res = await send(c, "add 20 g olive oil to dinner of the day after tomorrow");

    expect(res.outcome).toBe("day_not_plannable");
    expect(await planned(c)).toEqual(before);
  });

  // cites: REQ-028/AC-038, R-013
  it("answers day_not_plannable, not day_closed, for a closed yesterday and changes nothing", async () => {
    const c = await setup([adjustCall({ day_offset: -1, add: ADD_OIL }), say("Cannot.")], YESTERDAY, true);
    const before = await planned(c);

    const res = await send(c, "add 20 g olive oil to dinner of yesterday");

    expect(res.outcome).toBe("day_not_plannable");
    expect(res.outcome).not.toBe("day_closed");
    expect(await planned(c)).toEqual(before);
  });

  // cites: REQ-028/AC-040, R-013
  it("answers day_closed for a closed today and changes nothing", async () => {
    const c = await setup([adjustCall({ add: ADD_OIL }), say("Today is closed.")], TODAY, true);
    const before = await planned(c);

    const res = await send(c, "add 20 g olive oil to dinner");

    expect(res.outcome).toBe("day_closed");
    expect(await planned(c)).toEqual(before);
  });
});
