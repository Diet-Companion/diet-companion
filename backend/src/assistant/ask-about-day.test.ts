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
const CATALOG: NewProduct[] = [
  item("Protein bar", 400, 30, 10),
  item("Tofu block", 100, 28, 5),
  item("Cooked rice", 130, 4, 2),
  item("Chicken breast", 160, 30, 5),
];
const P = { bar: "p-1", tofu: "p-2", rice: "p-3", chicken: "p-4" };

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

interface SetupOptions {
  /** The moment of receipt. Default: noon on 2026-12-10. */
  at?: Date;
  /** Leave the fat range unset. */
  skipFat?: boolean;
}

async function setup(script: readonly FakeConverseTurn[], options: SetupOptions = {}) {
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
    if (options.skipFat && nutrient === "fat") continue;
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
    clock: () => options.at ?? NOON,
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

const FRIDAY = "2026-12-11";
const TUESDAY = "2026-12-08";
const WEDNESDAY = "2026-12-09";
/** Today is Friday 2026-12-11: noon in Berlin (UTC+1). */
const ON_FRIDAY: SetupOptions = { at: new Date(Date.UTC(2026, 11, 11, 11, 0)) };
/** Lunch on Tuesday 2026-12-08 (made up): 150 g of rice and 180 g of chicken. */
const TUESDAY_LUNCH = [
  { meal: "lunch", product_id: P.rice, grams: 150 },
  { meal: "lunch", product_id: P.chicken, grams: 180 },
];
/** What the server writes for that lunch: the day, each entry line, then the totals against the ranges. */
const TUESDAY_LINES = [
  `Tuesday ${TUESDAY}`,
  "Lunch: Cooked rice, 150 g, 195 kcal, 6 g protein, 3 g fat",
  "Lunch: Chicken breast, 180 g, 288 kcal, 54 g protein, 9 g fat",
  "Calories: 483 kcal, target 1800 to 2200 kcal, 1317 kcal to the minimum, 1717 kcal to the maximum",
  "Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum",
  "Fat: 12 g, target 50 to 80 g, 38 g to the minimum, 68 g to the maximum",
];

/** The turns of one message that logs entries to the day `offset` days from today, then answers. */
const logOn = (entries: object[], offset: number): FakeConverseTurn[] => [
  ask(use("l1", "log_entries", { entries, day_offset: offset })),
  say("Saved."),
];
const showWith = (input: object, id = "s1"): FakeConverseReply => ask(use(id, "show_day", input));
const dayAt = (c: Ctx, day: string) => c.plans.read(day, "log");

/** An answered question: nothing saved or changed, and what went back to the model holds no figure or product name. */
function expectQuiet(c: Ctx, res: Reply, call: number): void {
  expect(res).toMatchObject({
    outcome: "answered",
    totals: null,
    screen_ref: null,
    changed_entry_id: null,
    removed_entry_ids: [],
    already_gone_entry_ids: [],
    saved_entry_ids: [],
  });
  const back = resultsOf(c, call)[0]!;
  expect(back.is_error).not.toBe(true);
  expect(back.content).not.toMatch(/\d|rice|chicken/i);
}

/** A refused question: the model gets the code, nothing is shown, and nothing is changed. */
async function expectRefusal(input: object, code: string): Promise<void> {
  const c = await setup([showWith(input), say("I could not show that.")], ON_FRIDAY);
  const before = await dayAt(c, FRIDAY);
  const res = await send(c, "what did I eat?");
  const back = resultsOf(c, 1)[0]!;
  expect(back.is_error).toBe(true);
  expect(back.content).toContain(code);
  expect(res.outcome).toBe("answered");
  expect(res.text).toBe("I could not show that.");
  expect(await dayAt(c, FRIDAY)).toEqual(before);
}

describe("ask about an earlier day", () => {
  // cites: REQ-030/AC-004
  it("lists Tuesday's entries by meal with product and amount, then the totals against the ranges", async () => {
    const c = await setup(
      [...logOn(TUESDAY_LUNCH, -3), showWith({ show: "entries", weekday: "tuesday" }), say("Here is Tuesday.")],
      ON_FRIDAY,
    );
    await send(c, "Lunch on Tuesday: 150 g rice and 180 g chicken");
    const before = await dayAt(c, TUESDAY);
    expect(before.entries).toHaveLength(2);
    const res = await send(c, "what did I eat on Tuesday?");
    expectQuiet(c, res, 3);
    for (const line of TUESDAY_LINES) expect(res.text).toContain(line);
    expect(await dayAt(c, TUESDAY)).toEqual(before);
    expect((await dayAt(c, FRIDAY)).entries).toEqual([]);
  });

  // cites: REQ-030/AC-005
  it("says nothing is logged for Wednesday, with no totals, and changes nothing", async () => {
    const c = await setup([showWith({ show: "entries", weekday: "wednesday" }), say("Here is Wednesday.")], ON_FRIDAY);
    const before = await dayAt(c, WEDNESDAY);
    const res = await send(c, "what did I eat on Wednesday?");
    expectQuiet(c, res, 1);
    expect(res.text).toContain(`Nothing is logged for Wednesday ${WEDNESDAY}`);
    expect(res.text).not.toMatch(/Totals|target|kcal/);
    expect(await dayAt(c, WEDNESDAY)).toEqual(before);
    expect(before.entries).toEqual([]);
  });

  // cites: REQ-030/AC-006
  it("lists a closed day's entries and totals as for an open day, and leaves the closed day as it was", async () => {
    const c = await setup(
      [...logOn(TUESDAY_LUNCH, -3), showWith({ show: "entries", weekday: "tuesday" }), say("Here is Tuesday.")],
      ON_FRIDAY,
    );
    await send(c, "Lunch on Tuesday: 150 g rice and 180 g chicken");
    expect((await c.app.inject({ method: "POST", url: `/days/${TUESDAY}/close` })).statusCode).toBe(200);
    const before = await dayAt(c, TUESDAY);
    expect(before.closed).toBe(true);
    const res = await send(c, "what did I eat on Tuesday?");
    expectQuiet(c, res, 3);
    for (const line of TUESDAY_LINES) expect(res.text).toContain(line);
    const after = await dayAt(c, TUESDAY);
    expect(after).toEqual(before);
    expect(after.closed).toBe(true);
  });

  // cites: REQ-030/AC-004, A-101
  it("gives the day 7 days ago when the weekday named is today's weekday", async () => {
    const rice = [{ meal: "lunch", product_id: P.rice, grams: 150 }];
    const c = await setup(
      [...logOn(rice, -7), showWith({ show: "entries", weekday: "Friday" }), say("Here is last Friday.")],
      ON_FRIDAY,
    );
    await send(c, "Lunch last Friday: 150 g rice");
    const before = await dayAt(c, "2026-12-04");
    const res = await send(c, "what did I eat on Friday?");
    expectQuiet(c, res, 3);
    expect(res.text).toContain("Friday 2026-12-04");
    expect(res.text).toContain("Lunch: Cooked rice, 150 g");
    expect(res.text).not.toContain(FRIDAY);
    expect(await dayAt(c, "2026-12-04")).toEqual(before);
  });

  // cites: REQ-030/AC-004
  it("refuses a day after today and shows nothing", async () => {
    await expectRefusal({ show: "entries", day_offset: 1 }, "day.future");
  });

  // cites: REQ-030/AC-004
  it("refuses a weekday and a day offset together and shows nothing", async () => {
    await expectRefusal({ show: "entries", day_offset: -3, weekday: "tuesday" }, "day.inputs_conflict");
  });

  // cites: REQ-030/AC-004
  it("refuses an unknown weekday name and shows nothing", async () => {
    await expectRefusal({ show: "entries", weekday: "funday" }, "weekday.unknown");
  });

  // cites: REQ-030/AC-004
  it("shows each asked day once, in the order asked, when one message asks several questions", async () => {
    const c = await setup(
      [
        ...logOn(TUESDAY_LUNCH, -3),
        ask(
          use("s1", "show_day", { show: "entries", weekday: "tuesday" }),
          use("s2", "show_day", { day_offset: -3 }),
          use("s3", "show_day", {}),
        ),
        say("Here you go."),
      ],
      ON_FRIDAY,
    );
    await send(c, "Lunch on Tuesday: 150 g rice and 180 g chicken");
    const before = await dayAt(c, TUESDAY);
    const res = await send(c, "what did I eat on Tuesday, and how does today stand?");
    expect(res.outcome).toBe("answered");
    expect(res.text.split(`Tuesday ${TUESDAY}`)).toHaveLength(2);
    expect(res.text.split("Cooked rice, 150 g")).toHaveLength(2);
    expect(res.text).not.toContain(`How ${TUESDAY} stands`);
    expect(res.text.indexOf(`Tuesday ${TUESDAY}`)).toBeLessThan(res.text.indexOf(`How ${FRIDAY} stands`));
    expect(await dayAt(c, TUESDAY)).toEqual(before);
  });
});

/** 102 g protein: 200 g of the bar and 150 g of the tofu (made up), inside the range of 90 to 130 g. */
const INSIDE = [
  { meal: "lunch", product_id: P.bar, grams: 200 },
  { meal: "lunch", product_id: P.tofu, grams: 150 },
];
/** 158 g protein: 200 g of the bar and 350 g of the tofu (made up), above the range. */
const ABOVE = [
  { meal: "lunch", product_id: P.bar, grams: 200 },
  { meal: "lunch", product_id: P.tofu, grams: 350 },
];

describe("the total lines of a question about today", () => {
  // cites: REQ-030/AC-001, R-012
  it("says within the range, minimum reached, with the distance to the maximum", async () => {
    const c = await setup([...logTurns(INSIDE), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar and 150 g tofu");
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    expect(res.text.split("\n")).toContain(
      "Protein: 102 g, target 90 to 130 g, within the range, minimum reached, 28 g to the maximum",
    );
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-001, R-012
  it("says above the range, with the excess over the maximum", async () => {
    const c = await setup([...logTurns(ABOVE), showCall(), say("Here is the day.")]);
    await send(c, "Lunch: 200 g protein bar and 350 g tofu");
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    expect(res.text.split("\n")).toContain("Protein: 158 g, target 90 to 130 g, above the range, 28 g over the maximum");
    expect(await dayOf(c)).toEqual(before);
  });

  // cites: REQ-030/AC-001, R-012
  it("says no target range set for a nutrient with no range", async () => {
    const c = await setup([...logTurns(SIXTY), showCall(), say("Here is the day.")], { skipFat: true });
    await send(c, "Lunch: 200 g protein bar");
    const before = await dayOf(c);
    const res = await send(c, QUESTION);
    expectAnsweredWithoutFigures(c, res);
    const lines = res.text.split("\n");
    expect(lines).toContain("Fat: 20 g, no target range set");
    expect(lines).toContain("Protein: 60 g, target 90 to 130 g, 30 g to the minimum, 70 g to the maximum");
    expect(await dayOf(c)).toEqual(before);
  });
});
