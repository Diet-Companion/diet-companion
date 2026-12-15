import {
  createFakeConversation,
  createFakeLookupProvider,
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

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
/** A time in Berlin (UTC+1) on the given day of December 2026. */
const berlin = (hour: number, minute: number, day = 10): Date => new Date(Date.UTC(2026, 11, day, hour - 1, minute));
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
  item("Chicken breast", 165, 31, 4),
  item("Cooked rice", 130, 3, 1),
  item("Apple", 50, 1, 1),
  item("Plain yoghurt", 60, 4, 3),
];
const P = { chicken: "p-1", rice: "p-2", apple: "p-3", yoghurt: "p-4" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logCall = (entries: object[], dayOffset?: number, id = "l1"): FakeConverseReply =>
  ask(use(id, "log_entries", dayOffset === undefined ? { entries } : { entries, day_offset: dayOffset }));
const changeCall = (name: string, grams: number): FakeConverseReply =>
  ask(use("c1", "change_entry", { product_name: name, grams }));
const undoCall = (id = "u1"): FakeConverseReply => ask(use(id, "undo_last", {}));
const redoCall = (): FakeConverseReply => ask(use("r1", "redo_last", {}));

/** The turns of one message that logs the given entries and then answers. */
const logTurns = (entries: object[], dayOffset?: number): FakeConverseTurn[] => [logCall(entries, dayOffset), say("Saved.")];
const LUNCH = [
  { meal: "lunch", product_id: P.chicken, grams: 100 },
  { meal: "lunch", product_id: P.rice, grams: 100 },
  { meal: "lunch", product_id: P.apple, grams: 100 },
];
const SNACK = [
  { meal: "afternoon_snack", product_id: P.apple, grams: 100 },
  { meal: "afternoon_snack", product_id: P.yoghurt, grams: 100 },
];

async function setup(script: readonly FakeConverseTurn[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
  const state = { now: berlin(12, 0) };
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
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    lookupProvider: createFakeLookupProvider({ "Corn flakes": { calories: 370, protein: 7, fat: 1 } }),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans, products, fake, state };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  outcome: string;
  screen_ref: string | null;
  changed_entry_id: string | null;
  removed_entry_ids: string[];
  already_gone_entry_ids: string[];
  saved_entry_ids: string[];
  totals: { nutrients: Array<{ nutrient: string; total: number }> } | null;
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

const entriesOf = async (c: Ctx, day = TODAY) => (await c.plans.read(day, "log")).entries;
const idsOf = async (c: Ctx, day = TODAY): Promise<string[]> => (await entriesOf(c, day)).map((x) => x.id).sort();
const amounts = async (c: Ctx) => Object.fromEntries((await entriesOf(c)).map((x) => [x.id, x.grams]));
const sorted = (ids: readonly string[]): string[] => [...ids].sort();
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

describe("undo by talking", () => {
  // cites: REQ-027/AC-017
  it("answers nothing_to_undo and changes nothing when only yesterday's conversation saved entries", async () => {
    const c = await setup([...logTurns(LUNCH), undoCall(), say("Nothing to undo.")]);
    c.state.now = berlin(12, 0, 9);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    expect(first.saved_entry_ids).toHaveLength(3);
    c.state.now = berlin(12, 0);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({
      outcome: "nothing_to_undo",
      screen_ref: null,
      changed_entry_id: null,
      removed_entry_ids: [],
      already_gone_entry_ids: [],
      totals: null,
    });
    expect(await idsOf(c, YESTERDAY)).toEqual(sorted(first.saved_entry_ids));
  });

  // cites: REQ-027/AC-018
  it("keeps the entries and answers day_closed with log:2026-12-10 when today was closed since", async () => {
    const c = await setup([...logTurns(LUNCH), undoCall(), say("Today is closed.")]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "day_closed", screen_ref: `log:${TODAY}`, removed_entry_ids: [], totals: null });
    expect(await idsOf(c)).toEqual(sorted(first.saved_entry_ids));
    expect(resultsOf(c, 3)[0]!.content).toContain("day.closed");
  });

  // cites: R-013
  it("keeps yesterday's entries and points to yesterday's log when yesterday was closed since", async () => {
    const c = await setup([...logTurns(LUNCH, -1), undoCall(), say("That day is closed.")]);
    const first = await send(c, "Yesterday lunch: chicken, rice and an apple");
    expect(first.screen_ref).toBe(`log:${YESTERDAY}`);
    expect((await c.app.inject({ method: "POST", url: `/days/${YESTERDAY}/close` })).statusCode).toBe(200);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "day_closed", screen_ref: `log:${YESTERDAY}`, removed_entry_ids: [] });
    expect(await idsOf(c, YESTERDAY)).toEqual(sorted(first.saved_entry_ids));
  });

  // cites: REQ-027/AC-025
  it("puts the rice back to 150 g and answers changed with the entry's id", async () => {
    const c = await setup([
      ...logTurns([{ meal: "lunch", product_id: P.rice, grams: 150 }]),
      changeCall("rice", 120),
      say("Changed."),
      undoCall(),
      say("Put back."),
    ]);
    const first = await send(c, "Lunch: 150 g cooked rice");
    const rice = first.saved_entry_ids[0]!;
    expect((await send(c, "change the rice to 120 g")).outcome).toBe("changed");
    expect(await amounts(c)).toEqual({ [rice]: 120 });
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "changed", changed_entry_id: rice, removed_entry_ids: [], already_gone_entry_ids: [] });
    expect(await amounts(c)).toEqual({ [rice]: 150 });
  });

  // cites: REQ-027/AC-026
  it("passes over a reply that only asked and removes the 3 entries of reply 1", async () => {
    const c = await setup([...logTurns(LUNCH), say("Which meal was that?"), undoCall(), say("Undone.")]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    const asked = await send(c, "and a yoghurt");
    expect(asked.outcome).toBe("answered");
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids });
    expect(await idsOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-027
  it("changes nothing and answers redo_unsupported to 'redo that' after an undo", async () => {
    const c = await setup([...logTurns(SNACK), undoCall(), say("Undone."), redoCall(), say("I cannot redo.")]);
    await send(c, "Snack: an apple and a yoghurt");
    const undone = await send(c, "undo that");
    expect(undone.outcome).toBe("removed");
    const res = await send(c, "redo that");
    expect(res).toMatchObject({
      outcome: "redo_unsupported",
      changed_entry_id: null,
      removed_entry_ids: [],
      already_gone_entry_ids: [],
      saved_entry_ids: [],
    });
    expect(await idsOf(c)).toEqual([]);
    expect(resultsOf(c, 5)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 5)[0]!.content).toContain("redo.unsupported");
  });

  // cites: REQ-027/AC-030
  it("removes exactly the 2 afternoon snack entries of reply 2 and keeps the 3 lunch entries", async () => {
    const c = await setup([...logTurns(LUNCH), ...logTurns(SNACK), undoCall(), say("Undone.")]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    const second = await send(c, "Snack: an apple and a yoghurt");
    expect(second.saved_entry_ids).toHaveLength(2);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({
      outcome: "removed",
      removed_entry_ids: second.saved_entry_ids,
      already_gone_entry_ids: [],
      changed_entry_id: null,
      screen_ref: `log:${TODAY}`,
    });
    expect(await idsOf(c)).toEqual(sorted(first.saved_entry_ids));
    // The totals of the 3 lunch entries of 100 g each, made-up values per 100 g.
    expect(res.totals!.nutrients.map((n) => [n.nutrient, n.total])).toEqual([
      ["calories", 345],
      ["protein", 35],
      ["fat", 6],
    ]);
  });

  // cites: REQ-027/AC-031
  it("removes both entries of reply 1 although the rice was edited to 130 g on the log screen", async () => {
    const c = await setup([
      ...logTurns([
        { meal: "lunch", product_id: P.chicken, grams: 180 },
        { meal: "lunch", product_id: P.rice, grams: 150 },
      ]),
      undoCall(),
      say("Undone."),
    ]);
    const first = await send(c, "Lunch: 180 g chicken and 150 g rice");
    const rice = first.saved_entry_ids[1]!;
    const edited = await c.app.inject({ method: "PATCH", url: `/days/${TODAY}/log/entries/${rice}`, payload: { grams: 130 } });
    expect(edited.statusCode).toBe(200);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids, already_gone_entry_ids: [] });
    expect(await idsOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-032
  it("removes the chicken entry and reports the rice entry deleted on the log screen as already gone", async () => {
    const c = await setup([
      ...logTurns([
        { meal: "lunch", product_id: P.chicken, grams: 180 },
        { meal: "lunch", product_id: P.rice, grams: 150 },
      ]),
      undoCall(),
      say("Undone."),
    ]);
    const first = await send(c, "Lunch: 180 g chicken and 150 g rice");
    const [chicken, rice] = first.saved_entry_ids as [string, string];
    const removed = await c.app.inject({ method: "DELETE", url: `/days/${TODAY}/log/entries/${rice}` });
    expect(removed.statusCode).toBe(204);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({
      outcome: "removed_some_gone",
      removed_entry_ids: [chicken],
      already_gone_entry_ids: [rice],
    });
    expect(await idsOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-033
  it("recreates nothing and answers already_gone when the changed rice entry was deleted on the log screen", async () => {
    const c = await setup([
      ...logTurns([{ meal: "lunch", product_id: P.rice, grams: 150 }]),
      changeCall("rice", 120),
      say("Changed."),
      undoCall(),
      say("It was already gone."),
    ]);
    const first = await send(c, "Lunch: 150 g cooked rice");
    const rice = first.saved_entry_ids[0]!;
    await send(c, "change the rice to 120 g");
    const removed = await c.app.inject({ method: "DELETE", url: `/days/${TODAY}/log/entries/${rice}` });
    expect(removed.statusCode).toBe(204);
    const res = await send(c, "undo that");
    expect(res).toMatchObject({
      outcome: "already_gone",
      already_gone_entry_ids: [rice],
      removed_entry_ids: [],
      changed_entry_id: null,
    });
    expect(await idsOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-034
  it("removes exactly the 3 lunch entries of reply 1 on the second undo", async () => {
    const c = await setup([...logTurns(LUNCH), ...logTurns(SNACK), undoCall("u1"), say("Undone."), undoCall("u2"), say("Undone.")]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    const second = await send(c, "Snack: an apple and a yoghurt");
    const firstUndo = await send(c, "undo that");
    expect(firstUndo).toMatchObject({ outcome: "removed", removed_entry_ids: second.saved_entry_ids });
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids });
    expect(await idsOf(c)).toEqual([]);
  });

  // characterization
  it("removes the entry and soft-deletes the product when both came from one message", async () => {
    const c = await setup([
      ask(use("a1", "add_product_from_lookup", { name: "Corn flakes", shop: "Shop B" })),
      logCall([{ meal: "breakfast", product_id: "p-5", grams: 40 }]),
      say("Saved."),
      undoCall(),
      say("Undone."),
    ]);
    const first = await send(c, "Breakfast: 40 g corn flakes from Shop B");
    expect(first.saved_entry_ids).toHaveLength(1);
    expect((await c.products.listByState("selectable")).map((r) => r.product.id)).toContain("p-5");
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids });
    expect(await idsOf(c)).toEqual([]);
    expect((await c.products.listByState("selectable")).map((r) => r.product.id)).not.toContain("p-5");
    expect((await c.products.listByState("deleted")).map((r) => r.product.id)).toContain("p-5");
  });

  // cites: REQ-029/AC-016
  it("leaves everything as it was when the answer after the undo is unusable, and the reply can still be undone", async () => {
    const c = await setup([
      ...logTurns(LUNCH),
      undoCall("u1"),
      { code: "provider.malformed" },
      undoCall("u2"),
      say("Undone."),
    ]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    const failed = await c.app.inject({
      method: "POST",
      url: "/assistant/messages",
      headers: { "x-run-id": "run-1" },
      payload: { text: "undo that" },
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await idsOf(c)).toEqual(sorted(first.saved_entry_ids));
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids });
    expect(await idsOf(c)).toEqual([]);
  });

  // characterization
  it("refuses a log after an undo in the same message and keeps the undo", async () => {
    const c = await setup([
      ...logTurns(LUNCH),
      undoCall(),
      logCall(SNACK, undefined, "l2"),
      say("Undone; send the snack in a new message."),
    ]);
    const first = await send(c, "Lunch: chicken, rice and an apple");
    const res = await send(c, "undo that and log a snack");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids, saved_entry_ids: [] });
    expect(resultsOf(c, 4)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 4)[0]!.content).toContain("change.one_per_message");
    expect(await idsOf(c)).toEqual([]);
  });
});
