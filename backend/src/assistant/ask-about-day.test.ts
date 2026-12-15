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

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
/** Noon in Berlin (UTC+1) on the given day of December 2026. */
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
});
// Made up, per 100 g. The ids follow this order.
const CATALOG: NewProduct[] = [item("Protein bar", 400, 30, 10), item("Tofu block", 100, 28, 5)];
const P = { bar: "p-1", tofu: "p-2" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logCall = (entries: object[], id = "l1"): FakeConverseReply => ask(use(id, "log_entries", { entries }));
const showCall = (id = "s1"): FakeConverseReply => ask(use(id, "show_day", {}));
const undoCall = (): FakeConverseReply => ask(use("u1", "undo_last", {}));

/** The turns of one message that logs the given entries and then answers. */
const logTurns = (entries: object[]): FakeConverseTurn[] => [logCall(entries), say("Saved.")];
/** 60 g protein: 200 g of the bar (made up). */
const SIXTY = [{ meal: "lunch", product_id: P.bar, grams: 200 }];
/** 130 g protein: 200 g of the bar and 250 g of the tofu (made up). */
const MAXIMUM = [
  { meal: "lunch", product_id: P.bar, grams: 200 },
  { meal: "lunch", product_id: P.tofu, grams: 250 },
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
  return { app, plans, targets, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  outcome: string;
  text: string;
  screen_ref: string | null;
  changed_entry_id: string | null;
  removed_entry_ids: string[];
  already_gone_entry_ids: string[];
  saved_entry_ids: string[];
  totals: unknown;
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

const QUESTION = "how much protein do I have left today?";
const dayOf = (c: Ctx) => c.plans.read(TODAY, "log");
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

/** What a question must leave: the reply fields of an answered message, and no figure in what the model gets back. */
function expectAnsweredWithoutFigures(c: Ctx, res: Reply): void {
  expect(res).toMatchObject({
    outcome: "answered",
    totals: null,
    screen_ref: null,
    changed_entry_id: null,
    removed_entry_ids: [],
    already_gone_entry_ids: [],
    saved_entry_ids: [],
  });
  const back = resultsOf(c, 3)[0]!;
  expect(back.is_error).not.toBe(true);
  expect(back.content).not.toMatch(/\d/);
}

describe("ask how today stands", () => {
  // cites: REQ-030/AC-001
  it("says 60 g, 30 g to the minimum and 70 g to the maximum, and changes nothing", async () => {
    const c = await setup([...logTurns(SIXTY), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar");
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    expect(res.text).toContain("Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum");
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-002
  it("says 130 g, at the maximum, with 0 g left to the maximum, and changes nothing", async () => {
    const c = await setup([...logTurns(MAXIMUM), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar and 250 g tofu");
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    expect(res.text).toContain("Protein: 130 g, target 90 to 130 g, at the maximum, 0 g left to the maximum");
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-009
  it("answers as in AC-001 when today was closed before it ends, and leaves the closed day as it was", async () => {
    const c = await setup([...logTurns(SIXTY), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar");
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    const before = await dayOf(c);
    expect(before.closed).toBe(true);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    expect(res.text).toContain("Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum");
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-009, R-013
  it("shows the ranges the closed day was closed with after the ranges changed", async () => {
    const c = await setup([...logTurns(SIXTY), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar");
    expect((await c.app.inject({ method: "POST", url: `/days/${TODAY}/close` })).statusCode).toBe(200);
    await c.targets.save({ nutrient: "protein", minimum: 100, maximum: 140, effective_from: TODAY });
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expect(res.text).toContain("Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum");
    expect(res.text).not.toContain("target 100 to 140 g");
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-001
  it("shows the day after the save when the same message also saves", async () => {
    const c = await setup([logCall(SIXTY), showCall(), say("Saved.")]);
    const res = await send(c, "Lunch: 200 g protein bar, and how much protein is left?");
    expect(res).toMatchObject({ outcome: "saved" });
    expect(res.saved_entry_ids).toHaveLength(1);
    expect(res.text).toContain("Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum");
  });

  // cites: REQ-030/AC-001
  it("lets 'undo that' after a question reverse the last reply that saved", async () => {
    const c = await setup([...logTurns(SIXTY), showCall(), say("Here is the day."), undoCall(), say("Undone.")]);
    const first = await send(c, "Lunch: 200 g protein bar");
    const asked = await send(c, QUESTION);
    expect(asked.outcome).toBe("answered");
    const res = await send(c, "undo that");
    expect(res).toMatchObject({ outcome: "removed", removed_entry_ids: first.saved_entry_ids });
    expect((await dayOf(c)).entries).toEqual([]);
  });
});
