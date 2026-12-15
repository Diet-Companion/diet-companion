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
/** A time on 2026-12-10 in Berlin (UTC+1). */
const berlin = (hour: number, minute: number): Date => new Date(Date.UTC(2026, 11, 10, hour - 1, minute));
const item = (name: string, calories: number, protein: number, fat: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
});
// Made up, per 100 g. The ids follow this order.
const CATALOG: NewProduct[] = [item("Chicken breast", 165, 31, 4), item("Cooked rice", 130, 3, 1)];
const P = { chicken: "p-1", rice: "p-2" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const findCall = (query: string): FakeConverseReply => ask(use(`f-${query}`, "find_products", { query }));
const logCall = (entries: object[]): FakeConverseReply => ask(use("l1", "log_entries", { entries }));
const changeCall = (name: string, grams: number, id = "c1"): FakeConverseReply =>
  ask(use(id, "change_entry", { product_name: name, grams }));
const undoCall = (): FakeConverseReply => ask(use("u1", "undo_last", {}));

/** `extra` adds made-up catalog products after the default two, so their ids start at p-3. */
async function setup(script: readonly FakeConverseTurn[], extra: NewProduct[] = []) {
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
  for (const product of [...CATALOG, ...extra]) await products.add(product);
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
    lookupProvider: createFakeLookupProvider({}),
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans, fake, state };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx, text: string) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const entriesOf = async (c: Ctx) => (await c.plans.read(TODAY, "log")).entries;
const amounts = async (c: Ctx) => Object.fromEntries((await entriesOf(c)).map((x) => [x.id, x.grams]));
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

/** Saves an entry on the log screen with the controlled clock at `when`, and returns its id. */
async function saveAt(c: Ctx, when: Date, meal: string, productId: string, grams: number): Promise<string> {
  c.state.now = when;
  const res = await c.app.inject({
    method: "POST",
    url: `/days/${TODAY}/log/entries`,
    payload: { meal, product_id: productId, grams },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

describe("change an amount by talking", () => {
  // cites: REQ-027/AC-015
  it("changes nothing and creates nothing when no entry matches, with outcome no_match", async () => {
    const c = await setup([changeCall("pasta", 120), say("I found no pasta entry today.")]);
    const rice = await saveAt(c, berlin(11, 0), "lunch", P.rice, 150);
    c.state.now = berlin(12, 0);
    const res = await send(c, "change the pasta to 120 g");
    expect(res.json()).toMatchObject({ outcome: "no_match", changed_entry_id: null, totals: null, saved_entry_ids: [] });
    expect(await amounts(c)).toEqual({ [rice]: 150 });
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 1)[0]!.content).toContain("entry.no_match");
  });

  // cites: REQ-027/AC-019
  it("keeps the entry at 150 g and answers day_closed with log:2026-12-10 when today is closed", async () => {
    const c = await setup([changeCall("rice", 120), say("Today is closed.")]);
    const rice = await saveAt(c, berlin(11, 0), "lunch", P.rice, 150);
    c.state.now = berlin(12, 0);
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "day_closed", screen_ref: `log:${TODAY}`, changed_entry_id: null });
    expect(await amounts(c)).toEqual({ [rice]: 150 });
    expect(resultsOf(c, 1)[0]!.content).toContain("day.closed");
  });

  // cites: REQ-027/AC-019
  it("answers day_closed on a closed day also when no entry matches", async () => {
    const c = await setup([changeCall("pasta", 120), say("Today is closed.")]);
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    const res = await send(c, "change the pasta to 120 g");
    expect(res.json()).toMatchObject({ outcome: "day_closed", screen_ref: `log:${TODAY}` });
    expect(await entriesOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-022
  it("answers no_match and creates no entry when the saved rice entry was deleted on a screen", async () => {
    const c = await setup([
      findCall("rice"),
      logCall([{ meal: "lunch", product_id: P.rice, grams: 150 }]),
      say("Saved."),
      changeCall("rice", 120),
      say("No rice entry is left."),
    ]);
    const first = await send(c, "Lunch: 150 g cooked rice");
    const savedId = (first.json() as { saved_entry_ids: string[] }).saved_entry_ids[0]!;
    const removed = await c.app.inject({ method: "DELETE", url: `/days/${TODAY}/log/entries/${savedId}` });
    expect(removed.statusCode).toBe(204);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "no_match", changed_entry_id: null });
    expect(await entriesOf(c)).toEqual([]);
  });

  // cites: REQ-027/AC-028
  it("changes the assistant's lunch rice to 120 g and replies changed with its id and the day's totals", async () => {
    const c = await setup([
      findCall("rice"),
      logCall([{ meal: "lunch", product_id: P.rice, grams: 150 }]),
      say("Saved."),
      changeCall("rice", 120),
      say("Changed."),
    ]);
    const first = await send(c, "Lunch: 150 g cooked rice");
    const riceId = (first.json() as { saved_entry_ids: string[] }).saved_entry_ids[0]!;
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: riceId, saved_entry_ids: [] });
    expect(await amounts(c)).toEqual({ [riceId]: 120 });
    // 120 g of cooked rice, per 100 g 130 kcal, 3 g protein, 1 g fat, rounded once.
    const totals = res.json().totals as { nutrients: Array<{ nutrient: string; total: number }> };
    expect(totals.nutrients.map((n) => [n.nutrient, n.total])).toEqual([
      ["calories", 156],
      ["protein", 4],
      ["fat", 1],
    ]);
    expect(res.json().text as string).toContain("Lunch: Cooked rice, 120 g");
    expect(JSON.stringify(res.json())).not.toContain("created_at");
  });

  // cites: REQ-027/AC-029
  it("changes the dinner entry saved at 19:10 and keeps the lunch entry saved at 13:05", async () => {
    const c = await setup([changeCall("rice", 120), say("Changed.")]);
    const lunch = await saveAt(c, berlin(13, 5), "lunch", P.rice, 150);
    const dinner = await saveAt(c, berlin(19, 10), "dinner", P.rice, 150);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: dinner });
    expect(res.json().changed_entry_id).not.toBe(lunch);
    expect(await amounts(c)).toEqual({ [lunch]: 150, [dinner]: 120 });
  });

  // cites: REQ-027/AC-029
  it("changes the lunch entry when it was saved after the dinner entry", async () => {
    const c = await setup([changeCall("rice", 120), say("Changed.")]);
    const dinner = await saveAt(c, berlin(13, 5), "dinner", P.rice, 150);
    const lunch = await saveAt(c, berlin(19, 10), "lunch", P.rice, 150);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: lunch });
    expect(await amounts(c)).toEqual({ [dinner]: 150, [lunch]: 120 });
  });

  // cites: REQ-029/AC-016
  it("leaves the old amount when the answer after the change is unusable", async () => {
    const c = await setup([changeCall("rice", 120), { code: "provider.malformed" }]);
    const rice = await saveAt(c, berlin(11, 0), "lunch", P.rice, 150);
    c.state.now = berlin(12, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unusable" });
    expect(await amounts(c)).toEqual({ [rice]: 150 });
  });

  // characterization
  it("changes the entry later in day order when two were saved at the same time", async () => {
    const c = await setup([changeCall("rice", 120), say("Changed.")]);
    const lunch = await saveAt(c, berlin(13, 5), "lunch", P.rice, 150);
    const dinner = await saveAt(c, berlin(13, 5), "dinner", P.rice, 150);
    c.state.now = berlin(14, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: dinner });
    expect(await amounts(c)).toEqual({ [lunch]: 150, [dinner]: 120 });
  });

  // characterization
  it("refuses a second change in one message and keeps the first", async () => {
    const c = await setup([changeCall("rice", 120, "c1"), changeCall("rice", 100, "c2"), say("Changed once.")]);
    const rice = await saveAt(c, berlin(11, 0), "lunch", P.rice, 150);
    c.state.now = berlin(12, 0);
    const res = await send(c, "change the rice to 120 g and then to 100 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: rice });
    expect(resultsOf(c, 2)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 2)[0]!.content).toContain("change.one_per_message");
    expect(await amounts(c)).toEqual({ [rice]: 120 });
  });

  // characterization: the source is ticket #462 (operator decision of 2026-12-15)
  it("leaves both amounts and answers when the matches are different products", async () => {
    const c = await setup([changeCall("rice", 120), say("Which one: Cooked rice or Rice cakes?")], [item("Rice cakes", 380, 8, 3)]);
    const rice = await saveAt(c, berlin(12, 0), "lunch", P.rice, 150);
    const cakes = await saveAt(c, berlin(19, 0), "dinner", "p-3", 40);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "answered", changed_entry_id: null });
    expect(await amounts(c)).toEqual({ [rice]: 150, [cakes]: 40 });
    expect(resultsOf(c, 1)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 1)[0]!.content).toContain("entry.ambiguous");
  });

  // characterization: the source is ticket #462
  it("changes the named product on the next message after the question", async () => {
    const c = await setup(
      [changeCall("rice", 120, "c1"), say("Which one?"), changeCall("rice cakes", 120, "c2"), say("Changed.")],
      [item("Rice cakes", 380, 8, 3)],
    );
    const rice = await saveAt(c, berlin(12, 0), "lunch", P.rice, 150);
    const cakes = await saveAt(c, berlin(19, 0), "dinner", "p-3", 40);
    c.state.now = berlin(20, 0);
    const first = await send(c, "change the rice to 120 g");
    expect(first.json()).toMatchObject({ outcome: "answered", changed_entry_id: null });
    const second = await send(c, "the rice cakes");
    expect(second.json()).toMatchObject({ outcome: "changed", changed_entry_id: cakes });
    expect(await amounts(c)).toEqual({ [rice]: 150, [cakes]: 120 });
  });

  // characterization: the source is ticket #462
  it("changes the entry named exactly when another product contains the name", async () => {
    const c = await setup([changeCall("rice", 120), say("Changed.")], [item("Rice", 130, 3, 1), item("Rice cakes", 380, 8, 3)]);
    const plain = await saveAt(c, berlin(12, 0), "lunch", "p-3", 150);
    const cakes = await saveAt(c, berlin(19, 0), "dinner", "p-4", 40);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "changed", changed_entry_id: plain });
    expect(await amounts(c)).toEqual({ [plain]: 120, [cakes]: 40 });
  });

  // characterization: the source is ticket #462
  it("changes nothing on a second change after the ambiguous refusal", async () => {
    const c = await setup(
      [changeCall("rice", 120, "c1"), changeCall("rice cakes", 120, "c2"), say("Which one?")],
      [item("Rice cakes", 380, 8, 3)],
    );
    const rice = await saveAt(c, berlin(12, 0), "lunch", P.rice, 150);
    const cakes = await saveAt(c, berlin(19, 0), "dinner", "p-3", 40);
    c.state.now = berlin(20, 0);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "answered", changed_entry_id: null });
    expect(resultsOf(c, 2)[0]).toMatchObject({ is_error: true });
    expect(resultsOf(c, 2)[0]!.content).toContain("change.one_per_message");
    expect(await amounts(c)).toEqual({ [rice]: 150, [cakes]: 40 });
  });

  // characterization: the source is ticket #462
  it("undoes the reply before the ambiguous refusal", async () => {
    const c = await setup(
      [
        findCall("rice"),
        logCall([{ meal: "lunch", product_id: P.rice, grams: 150 }]),
        say("Saved."),
        changeCall("rice", 120),
        say("Which one?"),
        undoCall(),
        say("Undone."),
      ],
      [item("Rice cakes", 380, 8, 3)],
    );
    const cakes = await saveAt(c, berlin(11, 0), "dinner", "p-3", 40);
    c.state.now = berlin(12, 0);
    const first = await send(c, "Lunch: 150 g cooked rice");
    const riceId = (first.json() as { saved_entry_ids: string[] }).saved_entry_ids[0]!;
    expect(await amounts(c)).toEqual({ [riceId]: 150, [cakes]: 40 });
    const second = await send(c, "change the rice to 120 g");
    expect(second.json()).toMatchObject({ outcome: "answered", changed_entry_id: null });
    expect(await amounts(c)).toEqual({ [riceId]: 150, [cakes]: 40 });
    const third = await send(c, "undo that");
    expect(third.statusCode).toBe(200);
    expect(await amounts(c)).toEqual({ [cakes]: 40 });
  });

  // characterization: the source is ticket #462, with REQ-027/AC-019
  it("answers day_closed before ambiguous on a closed day", async () => {
    const c = await setup([changeCall("rice", 120), say("Today is closed.")], [item("Rice cakes", 380, 8, 3)]);
    const rice = await saveAt(c, berlin(12, 0), "lunch", P.rice, 150);
    const cakes = await saveAt(c, berlin(19, 0), "dinner", "p-3", 40);
    c.state.now = berlin(20, 0);
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    const res = await send(c, "change the rice to 120 g");
    expect(res.json()).toMatchObject({ outcome: "day_closed", screen_ref: `log:${TODAY}`, changed_entry_id: null });
    expect(resultsOf(c, 1)[0]!.content).toContain("day.closed");
    expect(await amounts(c)).toEqual({ [rice]: 150, [cakes]: 40 });
  });
});
