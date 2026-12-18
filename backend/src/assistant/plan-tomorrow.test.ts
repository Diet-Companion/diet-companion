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
import type { Meal } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
/** The controlled clock of REQ-028: 2026-12-10 12:00 in the Owner's time zone (noon in Berlin, UTC+1). */
const TODAY = "2026-12-10";
const TOMORROW = "2026-12-11";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number, type?: "fish"): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
  ...(type ? { type } : {}),
});
// Made up, per 100 g. The ids follow this order. Tuna and Salmon are the made-up fish of REQ-028/AC-015.
const CATALOG: NewProduct[] = [
  item("Rice", 130, 3, 1),
  item("Chicken", 160, 30, 4),
  item("Nut mix", 600, 20, 50),
  item("Tuna", 130, 28, 1, "fish"),
  item("Salmon", 200, 20, 13, "fish"),
];
const P = { rice: "p-1", chicken: "p-2", nuts: "p-3" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const optionsCall = (input: unknown = {}): FakeConverseReply => ask(use("o1", "plan_options", input));
const planCall = (items: unknown, day_offset?: number): FakeConverseReply =>
  ask(use("p1", "plan_today", day_offset === undefined ? { items } : { items, day_offset }));
const WORDS = "Here is your plan.";

interface Line {
  meal: Meal;
  product_id: string;
  grams: number;
}
const line = (meal: Meal, product_id: string, grams: number): Line => ({ meal, product_id, grams });

// Whole day, made up from the catalog: 700 g rice, 250 g chicken and 100 g nut mix = 1910 kcal, 116 g protein, 67 g fat,
// inside calories 1800 to 2200, protein 90 to 130 g, fat 50 to 80 g. The dinner holds no fish.
const FULL_DAY = [
  line("breakfast", P.rice, 200),
  line("brunch", P.nuts, 50),
  line("lunch", P.chicken, 150),
  line("lunch", P.rice, 250),
  line("afternoon_snack", P.nuts, 50),
  line("dinner", P.chicken, 100),
  line("dinner", P.rice, 250),
];

async function setup(script: readonly FakeConverseTurn[], notesText?: string) {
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
  for (const product of CATALOG) await products.add(product);
  const notes = new InMemoryPlanningNotesStore();
  if (notesText !== undefined) await notes.save(notesText, NOON);
  const fake = createFakeConversation(script);
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    targetStore: targets,
    dishStore: new InMemoryDishStore(() => `d-${++d}`),
    planningNotesStore: notes,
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

const planOf = async (c: Ctx, day: string) => (await c.plans.read(day, "plan")).entries;
const mealsOf = (entries: ReadonlyArray<{ meal: string }>): string[] => [...new Set(entries.map((entry) => entry.meal))].sort();
/** The tool results the model got in the request of one provider call. */
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};
const ALL_MEALS = ["afternoon_snack", "breakfast", "brunch", "dinner", "lunch"];

describe("plan tomorrow by talking", () => {
  // cites: REQ-028/AC-023
  it("saves planned entries in all five meals of tomorrow's plan and says planned, today open", async () => {
    const c = await setup([optionsCall({ day_offset: 1 }), planCall(FULL_DAY, 1), say(WORDS)]);

    const res = await send(c, "plan tomorrow");

    expect(res.outcome).toBe("planned");
    expect(mealsOf(await planOf(c, TOMORROW))).toEqual(ALL_MEALS);
    expect(res.saved_entry_ids).toHaveLength(FULL_DAY.length);
    expect(res.screen_ref).toBe(`plan:${TOMORROW}`);
    expect(await planOf(c, TODAY)).toEqual([]);
  });

  // cites: REQ-028/AC-030, R-013
  it("plans tomorrow while today is closed and says planned", async () => {
    const c = await setup([optionsCall({ day_offset: 1 }), planCall(FULL_DAY, 1), say(WORDS)]);
    c.plans.seedClosed(TODAY);

    const res = await send(c, "plan tomorrow");

    expect(res.outcome).toBe("planned");
    expect(mealsOf(await planOf(c, TOMORROW))).toEqual(ALL_MEALS);
    expect(res.screen_ref).toBe(`plan:${TOMORROW}`);
    expect(await planOf(c, TODAY)).toEqual([]);
  });

  // cites: REQ-028/AC-015, REQ-023
  it("hands the planning notes and each product's type to the model, and the dinner it plans holds no fish", async () => {
    const c = await setup([optionsCall(), planCall(FULL_DAY), say(WORDS)], "no fish at dinner");

    const res = await send(c, "plan today");

    expect(res.outcome).toBe("planned");
    const options = resultsOf(c, 1)[0]!.content;
    expect(options).toContain('<data kind="planning_notes">no fish at dinner</data>');
    expect(options).toContain('"name":"Tuna"');
    expect(options).toContain('"type":"fish"');
    const dinner = (await planOf(c, TODAY)).filter((entry) => entry.meal === "dinner");
    expect(dinner.length).toBeGreaterThan(0);
    expect(dinner.map((entry) => entry.product_id).filter((id) => id === "p-4" || id === "p-5")).toEqual([]);
  });

  // cites: REQ-023
  it("sends no planning notes block when the notes are empty", async () => {
    const c = await setup([optionsCall(), planCall(FULL_DAY), say(WORDS)]);

    await send(c, "plan today");

    expect(resultsOf(c, 1)[0]!.content).not.toContain("planning_notes");
  });

  // cites: REQ-028/AC-016, IF-001@2.4.0#getDayPlan
  it("reads by_assistant true on each assistant planned entry on the plan screen's sheet", async () => {
    const c = await setup([optionsCall(), planCall(FULL_DAY), say(WORDS)]);
    await send(c, "plan today");

    const sheet = await c.app.inject({ method: "GET", url: `/days/${TODAY}/plan` });

    expect(sheet.statusCode).toBe(200);
    const entries = (sheet.json().meals as Array<{ entries: Array<{ by_assistant?: boolean }> }>).flatMap((meal) => meal.entries);
    expect(entries).toHaveLength(FULL_DAY.length);
    expect(entries.every((entry) => entry.by_assistant === true)).toBe(true);
  });

  // cites: REQ-028/AC-016
  it("reads no by_assistant on an entry added on a screen", async () => {
    const c = await setup([say(WORDS)]);
    await c.plans.mutate(
      TODAY,
      NOON,
      (tx) => tx.add({ meal: "lunch", product_id: P.rice, dish_id: null, grams: 100, pieces: null, from_dish_id: null }),
      "plan",
    );

    const sheet = await c.app.inject({ method: "GET", url: `/days/${TODAY}/plan` });

    const entries = (sheet.json().meals as Array<{ entries: Array<{ by_assistant?: boolean }> }>).flatMap((meal) => meal.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.by_assistant ?? false).toBe(false);
  });
});
