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
import { InMemoryConversationStore } from "./conversation-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const item = (name: string): NewProduct => ({ name, shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" });
const P = { rice: "p-1", chicken: "p-2" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logBoth = (): FakeConverseReply =>
  ask(
    use("l1", "log_entries", {
      entries: [
        { meal: "lunch", product_id: P.rice, grams: 150 },
        { meal: "lunch", product_id: P.chicken, grams: 180 },
      ],
    }),
  );

async function setup(script: readonly FakeConverseTurn[]) {
  let p = 0;
  let e = 0;
  let m = 0;
  let d = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const dishes = new InMemoryDishStore(() => `d-${++d}`);
  const messages = new InMemoryMessageStore(plans, products);
  await products.add(item("Cooked rice"));
  await products.add(item("Chicken breast"));
  await dishes.add(
    {
      name: "Rice bowl",
      lines: [
        { product_id: P.rice, grams: 150, pieces: null },
        { product_id: P.chicken, grams: 100, pieces: null },
      ],
    },
    NOW,
  );
  const app = buildApp({
    store: products,
    planStore: plans,
    dishStore: dishes,
    dayCloser: plans,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: ZONE,
    conversationProvider: createFakeConversation(script),
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    lookupProvider: createFakeLookupProvider({ "Corn flakes": { calories: 370, protein: 7, fat: 1 } }),
    messageStore: messages,
    assistantLog: () => undefined,
  });
  await app.ready();
  return { app, plans, products, messages };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx, text: string) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });

/** The id of the newest stored reply, as the conversation read gives it. */
async function lastReplyId(c: Ctx): Promise<string> {
  const res = await c.app.inject({ method: "GET", url: `/assistant/conversations/${TODAY}` });
  const turns = (res.json() as { messages: Array<{ id: string; role: string }> }).messages;
  return turns.filter((turn) => turn.role === "assistant").pop()!.id;
}

const rowsOf = (c: Ctx, replyId: string) => c.messages.storedUndoRows().filter((row) => row.reply_id === replyId);

describe("undo rows of the assistant's writes", () => {
  // cites: REQ-027/AC-030
  it("leaves one entry_created row per logged entry, with the stored reply's id", async () => {
    const c = await setup([logBoth(), say("Saved.")]);
    const res = await send(c, "Lunch: 150 g cooked rice and 180 g chicken breast");
    expect(res.statusCode).toBe(200);
    const saved = (res.json() as { saved_entry_ids: string[] }).saved_entry_ids;
    expect(saved).toHaveLength(2);
    const replyId = await lastReplyId(c);
    expect(rowsOf(c, replyId)).toEqual([
      { reply_id: replyId, seq: 1, record: { kind: "entry_created", day: TODAY, entry_id: saved[0] } },
      { reply_id: replyId, seq: 2, record: { kind: "entry_created", day: TODAY, entry_id: saved[1] } },
    ]);
    expect(c.messages.storedUndoRows()).toHaveLength(2);
  });

  // cites: REQ-027/AC-030
  it("leaves one entry_created row per line of a logged dish", async () => {
    const dish = ask(use("d1", "log_dish", { meal: "dinner", dish_name: "Rice bowl" }));
    const c = await setup([dish, say("Saved the dish.")]);
    const res = await send(c, "Dinner: the rice bowl");
    expect(res.statusCode).toBe(200);
    const saved = (res.json() as { saved_entry_ids: string[] }).saved_entry_ids;
    expect(saved).toHaveLength(2);
    const replyId = await lastReplyId(c);
    expect(rowsOf(c, replyId).map((row) => row.record)).toEqual(
      saved.map((id) => ({ kind: "entry_created", day: TODAY, entry_id: id })),
    );
  });

  // cites: REQ-027/AC-025
  it("leaves an amount_changed row with the amount before, under the reply that changed it", async () => {
    const change = ask(use("c1", "change_entry", { product_name: "rice", grams: 120 }));
    const c = await setup([logBoth(), say("Saved."), change, say("Changed.")]);
    await send(c, "Lunch: 150 g cooked rice and 180 g chicken breast");
    const res = await send(c, "change the rice to 120 g");
    const changedId = (res.json() as { changed_entry_id: string }).changed_entry_id;
    const replyId = await lastReplyId(c);
    expect(rowsOf(c, replyId)).toEqual([
      {
        reply_id: replyId,
        seq: 1,
        record: { kind: "amount_changed", day: TODAY, entry_id: changedId, grams: 150, pieces: null },
      },
    ]);
    expect(c.messages.storedUndoRows()).toHaveLength(3);
  });

  // characterization: ADR-034/C-014 and the ticket text are the only sources
  it("leaves the undo row of an added product with the stored reply's id", async () => {
    const add = ask(use("a1", "add_product_from_lookup", { name: "Corn flakes", shop: "Shop Alpha" }));
    const c = await setup([add, say("Saved Corn flakes.")]);
    const res = await send(c, "add corn flakes from Shop Alpha to my catalog");
    expect(res.statusCode).toBe(200);
    const flakes = (await c.products.listByState("selectable")).find((record) => record.product.name === "Corn flakes");
    const replyId = await lastReplyId(c);
    expect(rowsOf(c, replyId)).toEqual([
      { reply_id: replyId, seq: 1, record: { kind: "product_created", product_id: flakes!.product.id } },
    ]);
  });

  // characterization: ADR-034/C-014 and the ticket text are the only sources
  it("writes no undo row for a message that wrote nothing", async () => {
    const c = await setup([say("Hello.")]);
    const res = await send(c, "hello");
    expect(res.statusCode).toBe(200);
    expect(c.messages.storedUndoRows()).toEqual([]);
  });

  // characterization: ADR-034/C-013 and the ticket text are the only sources
  it("leaves no undo row for a failed message", async () => {
    const c = await setup([logBoth(), { code: "provider.unreachable" }]);
    const res = await send(c, "Lunch: 150 g cooked rice and 180 g chicken breast");
    expect(res.statusCode).toBe(502);
    expect(c.messages.storedUndoRows()).toEqual([]);
    expect((await c.plans.read(TODAY, "log")).entries).toEqual([]);
  });
});
