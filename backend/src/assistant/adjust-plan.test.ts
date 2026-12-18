import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import type { Meal } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
/** The controlled clock of REQ-028: 2026-12-10 12:00 in the Owner's time zone (noon in Berlin, UTC+1). */
const TODAY = "2026-12-10";
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
});
// Made up, per 100 g. The ids follow this order. Cheese 30 g fat, Almonds 50 g, Tuna 10 g, Cooked rice 2 g, Olive oil 90 g
// per 100 g as in REQ-028/AC-029; Eggs are chosen so that the swap of AC-027 keeps every total inside its range.
const CATALOG: NewProduct[] = [
  item("Cheese", 500, 35, 30),
  item("Almonds", 500, 20, 50),
  item("Tuna", 250, 30, 10),
  item("Cooked rice", 150, 3, 2),
  item("Eggs", 200, 24, 8),
  item("Olive oil", 900, 0, 90),
];
const P = { cheese: "p-1", almonds: "p-2", tuna: "p-3", rice: "p-4", eggs: "p-5", oil: "p-6" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const adjustCall = (input: unknown): FakeConverseReply => ask(use("a1", "adjust_plan", input));
const WORDS = "Adjusted.";

interface Line {
  meal: Meal;
  product_id: string;
  grams: number;
}
const line = (meal: Meal, product_id: string, grams: number): Line => ({ meal, product_id, grams });

// The planned entries of REQ-028/AC-029: fat 30 + 20 + 20 + 8 = 78 g, calories 1800 and protein 115 g, inside the ranges.
const PLANNED = [
  line("lunch", P.cheese, 100),
  line("afternoon_snack", P.almonds, 40),
  line("dinner", P.tuna, 200),
  line("dinner", P.rice, 400),
];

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
  for (const product of CATALOG) await products.add(product);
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
  const c = { app, plans, fake };
  await seed(c, "2026-12-10", PLANNED);
  return c;
}

type Ctx = Awaited<ReturnType<typeof setup>>;

/** Seeds plan entries directly in the store, as the screens would have saved them. */
async function seed(c: { plans: InMemoryPlanStore }, day: string, lines: readonly Line[]): Promise<void> {
  for (const l of lines) {
    await c.plans.mutate(
      day,
      NOON,
      (tx) => tx.add({ meal: l.meal, product_id: l.product_id, dish_id: null, grams: l.grams, pieces: null, from_dish_id: null }),
      "plan",
    );
  }
}

interface Reply {
  outcome: string;
  text: string;
  screen_ref: string | null;
  saved_entry_ids: string[];
  reason: string | null;
  reason_nutrient: string | null;
  totals: { nutrients: Array<{ nutrient: string; total: number; minimum: number; maximum: number }> } | null;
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

const planOf = async (c: Ctx, day = TODAY) => (await c.plans.read(day, "plan")).entries;
/** The tool results the model got in the request of one provider call. */
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};
const totalOf = (res: Reply, nutrient: string) => res.totals!.nutrients.find((n) => n.nutrient === nutrient)!;

describe("adjust a planned day by talking", () => {
  // cites: REQ-028/AC-027
  it("replaces the tuna entry by an eggs entry, leaves the rice, says adjusted and shows totals inside the ranges", async () => {
    const swap = adjustCall({
      remove: [{ product_name: "tuna" }],
      add: [{ meal: "dinner", product_id: P.eggs, grams: 250 }],
    });
    const c = await setup([swap, say(WORDS)]);
    const before = await planOf(c);
    const rice = before.find((entry) => entry.product_id === P.rice)!;

    const res = await send(c, "swap the tuna for eggs");

    expect(res.outcome).toBe("adjusted");
    const after = await planOf(c);
    expect(after.some((entry) => entry.product_id === P.tuna)).toBe(false);
    const eggs = after.filter((entry) => entry.product_id === P.eggs);
    expect(eggs).toHaveLength(1);
    expect(eggs[0]!.meal).toBe("dinner");
    expect(after.find((entry) => entry.id === rice.id)).toEqual(rice);
    expect(after).toHaveLength(before.length);
    // The IDs of the new planned entries are in saved_entry_ids; the replaced entry needs no field.
    expect(res.saved_entry_ids).toEqual([eggs[0]!.id]);
    expect(res.screen_ref).toBe(`plan:${TODAY}`);
    for (const n of res.totals!.nutrients) {
      expect(n.total).toBeGreaterThanOrEqual(n.minimum);
      expect(n.total).toBeLessThanOrEqual(n.maximum);
    }
  });

  // cites: REQ-028/AC-029, R-012
  it("saves 20 g olive oil at dinner although fat ends 16 g over the maximum, and says adjusted_out_of_range", async () => {
    const c = await setup([adjustCall({ add: [{ meal: "dinner", product_id: P.oil, grams: 20 }] }), say(WORDS)]);

    const res = await send(c, "add 20 g olive oil to dinner");

    expect(res.outcome).toBe("adjusted_out_of_range");
    const oil = (await planOf(c)).filter((entry) => entry.product_id === P.oil);
    expect(oil).toHaveLength(1);
    expect(oil[0]).toMatchObject({ meal: "dinner", grams: 20 });
    expect(res.saved_entry_ids).toEqual([oil[0]!.id]);
    const fat = totalOf(res, "fat");
    expect(fat.total).toBe(96);
    expect(fat.total - fat.maximum).toBe(16);
    // reason and reason_nutrient are for no_plan_fits only (ADR-048/C-002).
    expect(res.reason).toBeNull();
    expect(res.reason_nutrient).toBeNull();
    // The reply text says which nutrient is out and by how much (R-012).
    expect(res.text).toContain("Fat: 96 g, target 50 to 80 g, above the range, 16 g over the maximum");
    const answer = JSON.parse(resultsOf(c, 1)[0]!.content) as { outcome: string; nutrients: Array<{ nutrient: string; status: string; by: number }> };
    expect(answer.outcome).toBe("adjusted_out_of_range");
    expect(answer.nutrients.find((n) => n.nutrient === "fat")).toMatchObject({ status: "above", by: 16 });
  });

  // characterization: check_only is this change's design, no AC states it
  it("saves nothing with check_only and reports fat 16 g above its range", async () => {
    const c = await setup([adjustCall({ add: [{ meal: "dinner", product_id: P.oil, grams: 20 }], check_only: true }), say(WORDS)]);
    const before = await planOf(c);

    const res = await send(c, "would 20 g olive oil at dinner fit?");

    expect(res.outcome).toBe("answered");
    expect(await planOf(c)).toEqual(before);
    const answer = JSON.parse(resultsOf(c, 1)[0]!.content) as { saved: boolean; nutrients: Array<{ nutrient: string; status: string; by: number }> };
    expect(answer.saved).toBe(false);
    expect(answer.nutrients.find((n) => n.nutrient === "fat")).toMatchObject({ status: "above", by: 16 });
  });

  // characterization: a name that matches no planned entry is no AC of this ticket
  it("changes nothing when the named product is not planned", async () => {
    const c = await setup([adjustCall({ remove: [{ product_name: "eggs" }], add: [{ meal: "dinner", product_id: P.oil, grams: 5 }] }), say("No eggs.")]);
    const before = await planOf(c);

    const res = await send(c, "swap the eggs for oil");

    expect(res.outcome).toBe("answered");
    expect(await planOf(c)).toEqual(before);
    expect(JSON.parse(resultsOf(c, 1)[0]!.content)).toEqual({ error: "entry.no_match" });
  });

  // cites: ADR-034/C-014
  it("puts the removed tuna back and removes the eggs when the Owner undoes the swap", async () => {
    const swap = adjustCall({ remove: [{ product_name: "tuna" }], add: [{ meal: "dinner", product_id: P.eggs, grams: 250 }] });
    const c = await setup([swap, say(WORDS), ask(use("u1", "undo_last", {})), say("Undone.")]);
    const before = await planOf(c);

    await send(c, "swap the tuna for eggs");
    const undone = await send(c, "undo that");

    expect(undone.outcome).toBe("removed");
    const after = await planOf(c);
    expect(after.some((entry) => entry.product_id === P.eggs)).toBe(false);
    const tuna = after.filter((entry) => entry.product_id === P.tuna);
    expect(tuna).toHaveLength(1);
    expect(tuna[0]).toMatchObject({ meal: "dinner", grams: 200 });
    expect(after).toHaveLength(before.length);
  });

  // characterization: the day window of adjusting is a later ticket, ADR-044/C-003 is only held by the shared check
  it("changes nothing on an earlier day and says day_not_plannable", async () => {
    const c = await setup([adjustCall({ day_offset: -1, add: [{ meal: "dinner", product_id: P.oil, grams: 5 }] }), say("Cannot.")]);
    const before = await planOf(c);

    const res = await send(c, "add oil to yesterday's dinner");

    expect(res.outcome).toBe("day_not_plannable");
    expect(await planOf(c)).toEqual(before);
    expect(await planOf(c, "2026-12-09")).toEqual([]);
  });
});
