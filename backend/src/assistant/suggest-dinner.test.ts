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
import { MAX_DINNER_PROPOSALS } from "./dinner.js";

const ZONE = "Europe/Berlin";
const TODAY = "2026-12-10";
/** Noon in Berlin (UTC+1) on the given day of December 2026. */
const NOON = new Date(Date.UTC(2026, 11, 10, 11, 0));
const item = (name: string, calories: number, protein: number, fat: number, piece_weight?: number): NewProduct => ({
  name,
  shop: "Shop A",
  calories,
  protein,
  fat,
  source: "manual",
  ...(piece_weight === undefined ? {} : { piece_weight }),
});
// Made up, per 100 g. The ids follow this order.
const CATALOG: NewProduct[] = [
  item("Oat porridge", 80, 3, 2),
  item("Salmon fillet", 200, 20, 12),
  item("Cooked rice", 130, 4, 2),
  item("Protein bar", 400, 30, 10),
  item("Egg", 150, 12, 10, 60),
  item("Pasta", 350, 3, 1),
];
const P = { oat: "p-1", salmon: "p-2", rice: "p-3", bar: "p-4", egg: "p-5", pasta: "p-6" };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const logCall = (entries: object[]): FakeConverseReply => ask(use("l1", "log_entries", { entries }));
const optionsCall = (): FakeConverseReply => ask(use("o1", "dinner_options", {}));
const suggestCall = (items: unknown, id = "d1"): FakeConverseReply => ask(use(id, "suggest_dinner", { items }));

/** Logged before dinner: 1160 kcal, 55 g protein, 24 g fat (made up amounts of the catalog above). */
const EARLIER = [
  { meal: "breakfast", product_id: P.oat, grams: 300 },
  { meal: "lunch", product_id: P.rice, grams: 400 },
  { meal: "afternoon_snack", product_id: P.bar, grams: 100 },
];
const logTurns: FakeConverseTurn[] = [logCall(EARLIER), say("Saved.")];
/** The words of the model in these tests: no figure and no product name, so no test can pass on them. */
const WORDS = "Here is a suggestion.";

interface SetupOptions {
  /** Leave the fat range unset. */
  skipFat?: boolean;
  /** Set no range at all. */
  noRanges?: boolean;
  /** Set only the protein range. */
  onlyProtein?: boolean;
  /** Extra products after the catalog (ids p-7 and on). */
  extra?: NewProduct[];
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
    if (options.noRanges || (options.onlyProtein && nutrient !== "protein")) continue;
    await targets.save({ nutrient, minimum, maximum, effective_from: "2026-01-01" });
  }
  for (const product of [...CATALOG, ...(options.extra ?? [])]) await products.add(product);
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
  return { app, plans, products, fake };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Reply {
  outcome: string;
  text: string;
  screen_ref: string | null;
  changed_entry_id: string | null;
  removed_entry_ids: string[];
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

const QUESTION = "what could I eat for dinner and still be on target?";
/** The log and the plan of today, as stored. */
const stored = async (c: Ctx) => ({ log: await c.plans.read(TODAY, "log"), plan: await c.plans.read(TODAY, "plan") });
/** The tool results the model got in the request of one provider call. */
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

/** What a suggestion must leave: an answered reply that wrote nothing. */
function expectNothingSaved(res: Reply): void {
  expect(res).toMatchObject({
    outcome: "answered",
    totals: null,
    screen_ref: null,
    changed_entry_id: null,
    removed_entry_ids: [],
    saved_entry_ids: [],
  });
}

describe("suggest a dinner that keeps today on target", () => {
  // cites: REQ-030/AC-008
  it("shows the products, the amounts and three totals inside their ranges, and saves nothing", async () => {
    const dinner = [
      { product_id: P.salmon, grams: 300 },
      { product_id: P.rice, grams: 300 },
    ];
    const c = await setup([...logTurns, optionsCall(), suggestCall(dinner), say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    const before = await stored(c);
    expect(before.log.entries.some((entry) => entry.meal === "dinner")).toBe(false);
    expect(before.plan.entries).toEqual([]);

    const res = await send(c, QUESTION);

    expectNothingSaved(res);
    expect(res.text).toContain("Suggested dinner (a suggestion, not saved):");
    expect(res.text).toContain("Dinner: Salmon fillet, 300 g, 600 kcal, 60 g protein, 36 g fat");
    expect(res.text).toContain("Dinner: Cooked rice, 300 g, 390 kcal, 12 g protein, 6 g fat");
    expect(res.text).toContain("Calories: 2150 kcal, target 1800 to 2200 kcal, within the range, minimum reached, 50 kcal to the maximum");
    expect(res.text).toContain("Protein: 127 g, target 90 to 130 g, within the range, minimum reached, 3 g to the maximum");
    expect(res.text).toContain("Fat: 66 g, target 50 to 80 g, within the range, minimum reached, 14 g to the maximum");
    expect(res.text).not.toContain("does not fit");
    expect(res.text.endsWith(WORDS)).toBe(true);
    const answer = JSON.parse(resultsOf(c, 4)[0]!.content) as { fits: boolean };
    expect(answer.fits).toBe(true);
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-008
  it("gives the model what today leaves and every selectable product with its values", async () => {
    const c = await setup([...logTurns, optionsCall(), say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    await send(c, QUESTION);
    const back = resultsOf(c, 3)[0]!;
    expect(back.is_error).not.toBe(true);
    expect(back.content).toContain('"nutrient":"protein","unit":"g","to_minimum":35,"to_maximum":75');
    expect(back.content).toContain('"nutrient":"calories","unit":"kcal","to_minimum":640,"to_maximum":1040');
    expect(back.content).toContain('{"id":"p-5","name":"Egg","calories":150,"protein":12,"fat":10,"piece_weight":60}');
    expect(back.content).toContain('{"id":"p-2","name":"Salmon fillet","calories":200,"protein":20,"fat":12,"piece_weight":null}');
  });

  // cites: REQ-030/AC-007
  it("shows the closest of several dinners, 12 g under the protein minimum, and not the others", async () => {
    const far = [{ product_id: P.rice, grams: 100 }];
    const closest = [
      { product_id: P.salmon, grams: 85 },
      { product_id: P.pasta, grams: 200 },
    ];
    const last = [{ product_id: P.egg, pieces: 2 }];
    const script = [
      ...logTurns,
      optionsCall(),
      suggestCall(far, "d1"),
      suggestCall(closest, "d2"),
      suggestCall(last, "d3"),
      say(WORDS),
    ];
    const c = await setup(script, { skipFat: true });
    await send(c, "Breakfast, lunch and a snack");
    const before = await stored(c);

    const res = await send(c, QUESTION);

    expectNothingSaved(res);
    expect(res.text).toContain("Dinner: Salmon fillet, 85 g, 170 kcal, 17 g protein, 10 g fat");
    expect(res.text).toContain("Dinner: Pasta, 200 g, 700 kcal, 6 g protein, 2 g fat");
    expect(res.text).toContain("Protein: 78 g, target 90 to 130 g, 12 g to the minimum, 52 g to the maximum");
    expect(res.text).toContain("Fat: 36 g, no target range set");
    expect(res.text).toContain("This dinner does not fit the targets:");
    expect(res.text).toContain("Protein: 12 g under the minimum");
    expect(res.text).toContain("Calories: 2030 kcal, target 1800 to 2200 kcal, within the range");
    expect(res.text).not.toContain("Cooked rice");
    expect(res.text).not.toContain("Egg");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-007
  it("tells the model by how much each nutrient is below, inside or above its range", async () => {
    const c = await setup([...logTurns, suggestCall([{ product_id: P.rice, grams: 100 }]), say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    await send(c, QUESTION);
    const answer = JSON.parse(resultsOf(c, 3)[0]!.content) as {
      fits: boolean;
      proposals_left: number;
      nutrients: Array<{ nutrient: string; status: string; by: number }>;
    };
    expect(answer.fits).toBe(false);
    expect(answer.proposals_left).toBe(MAX_DINNER_PROPOSALS - 1);
    expect(answer.nutrients).toEqual([
      expect.objectContaining({ nutrient: "calories", status: "below", by: 510 }),
      expect.objectContaining({ nutrient: "protein", status: "below", by: 31 }),
      expect.objectContaining({ nutrient: "fat", status: "below", by: 24 }),
    ]);
  });

  // cites: REQ-030/AC-008
  it("counts what the message just saved when it also logs", async () => {
    const dinner = [{ product_id: P.salmon, grams: 100 }];
    const c = await setup([logCall(EARLIER), suggestCall(dinner), say(WORDS)]);
    const res = await send(c, "Log my day and suggest a dinner");
    expect(res.outcome).toBe("saved");
    // 1160 + 200 kcal, 55 + 20 g protein, 24 + 12 g fat: the lines count the logged entries.
    expect(res.text).toContain("Calories: 1360 kcal, target 1800 to 2200 kcal");
    expect(res.text).toContain("Protein: 75 g, target 90 to 130 g");
    expect(res.text.split("Totals for 2026-12-10").length).toBe(3);
  });

  // cites: REQ-030/AC-008
  it("still suggests when today is closed, with the ranges stored at closing", async () => {
    const dinner = [{ product_id: P.salmon, grams: 100 }];
    const c = await setup([...logTurns, suggestCall(dinner), say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    await c.plans.closeDay(TODAY, NOON, async () => [
      { nutrient: "calories", minimum: 1000, maximum: 1500 },
      { nutrient: "protein", minimum: 50, maximum: 100 },
      { nutrient: "fat", minimum: 20, maximum: 60 },
    ]);
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expect(res.text).toContain("Calories: 1360 kcal, target 1000 to 1500 kcal");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-008
  it("counts logged dinner entries, and not a planned dinner", async () => {
    const dinner = [{ product_id: P.rice, grams: 100 }];
    const c = await setup([logCall([{ meal: "dinner", product_id: P.salmon, grams: 100 }]), say("Saved."), suggestCall(dinner), say(WORDS)]);
    await send(c, "Dinner: salmon");
    await c.plans.mutate(
      TODAY,
      NOON,
      (tx) => tx.add({ meal: "dinner", product_id: P.bar, dish_id: null, grams: 500, pieces: null, from_dish_id: null }),
      "plan",
    );
    const res = await send(c, QUESTION);
    // 200 kcal of logged salmon plus 130 kcal of rice; the 2000 kcal of planned bars are not counted.
    expect(res.text).toContain("Calories: 330 kcal");
  });
});

describe("suggest a dinner in the remaining cases", () => {
  // cites: REQ-030/AC-010
  it("says no target ranges are set, suggests no dinner and saves nothing", async () => {
    const c = await setup([suggestCall([{ product_id: P.rice, grams: 100 }]), say(WORDS)], { noRanges: true });
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    expect(res.text).toContain("No target ranges are set");
    expect(res.text).not.toContain("Suggested dinner");
    expect(resultsOf(c, 1)[0]!.content).toContain("dinner.no_ranges");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-010
  it("gives the model no products when no range is set", async () => {
    const c = await setup([optionsCall(), say(WORDS)], { noRanges: true });
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    expect(res.text).toContain("No target ranges are set");
    const back = resultsOf(c, 1)[0]!.content;
    expect(back).toContain('"no_ranges":true');
    expect(back).not.toContain("<data");
  });

  // cites: REQ-030/AC-011
  it("checks the proposal against the ranges stored at closing when today is closed", async () => {
    const c = await setup([...logTurns, suggestCall([{ product_id: P.salmon, grams: 100 }]), say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    await c.plans.closeDay(TODAY, NOON, async () => [
      { nutrient: "calories", minimum: 1000, maximum: 1500 },
      { nutrient: "protein", minimum: 50, maximum: 100 },
      { nutrient: "fat", minimum: 20, maximum: 60 },
    ]);
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    expect(res.text).toContain("Dinner: Salmon fillet, 100 g");
    expect(res.text).not.toContain("does not fit");
    // Inside the closing ranges; the ranges set now (1800 to 2200 kcal) would make it fall short.
    expect((JSON.parse(resultsOf(c, 3)[0]!.content) as { fits: boolean }).fits).toBe(true);
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-012
  it("adds to the logged dinner entries, ignores the planned ones and saves nothing", async () => {
    const c = await setup([
      logCall([...EARLIER, { meal: "dinner", product_id: P.salmon, grams: 100 }]),
      say("Saved."),
      suggestCall([{ product_id: P.salmon, grams: 200 }]),
      say(WORDS),
    ]);
    await send(c, "Log my day");
    await c.plans.mutate(
      TODAY,
      NOON,
      (tx) => tx.add({ meal: "dinner", product_id: P.bar, dish_id: null, grams: 500, pieces: null, from_dish_id: null }),
      "plan",
    );
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    // 1160 + 200 logged + 400 suggested; the planned bars are not counted. Protein 55 + 20 + 40 = 115.
    expect(res.text).toContain("Calories: 1760 kcal");
    expect(res.text).toContain("Protein: 115 g, target 90 to 130 g, within the range");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-013
  it("uses the ranges that are set and says no range is set for the others", async () => {
    const c = await setup([...logTurns, suggestCall([{ product_id: P.salmon, grams: 200 }]), say(WORDS)], {
      onlyProtein: true,
    });
    await send(c, "Breakfast, lunch and a snack");
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    expect(res.text).toContain("Dinner: Salmon fillet, 200 g");
    expect(res.text).toContain("Protein: 95 g, target 90 to 130 g, within the range");
    expect(res.text).toContain("Calories: 1560 kcal, no target range set");
    expect(res.text).toContain("Fat: 48 g, no target range set");
    expect(res.text).not.toContain("does not fit");
    expect(await stored(c)).toEqual(before);
  });

  // cites: REQ-030/AC-014
  it("shows the closest dinner and by how much fat is over the maximum when the day is already over it", async () => {
    const butter = { meal: "lunch", product_id: "p-7", grams: 100 };
    const c = await setup(
      [logCall([...EARLIER, butter]), say("Saved."), suggestCall([{ product_id: P.rice, grams: 100 }]), say(WORDS)],
      { extra: [item("Butter", 700, 1, 80)] },
    );
    await send(c, "Breakfast, lunch and a snack");
    const before = await stored(c);
    const res = await send(c, QUESTION);
    expectNothingSaved(res);
    expect(res.text).toContain("Dinner: Cooked rice, 100 g");
    expect(res.text).toContain("Fat: 106 g, target 50 to 80 g, above the range, 26 g over the maximum");
    expect(res.text).toContain("This dinner does not fit the targets:");
    expect(res.text).toContain("Fat: 26 g over the maximum");
    expect(await stored(c)).toEqual(before);
  });
});

describe("suggest a dinner: refusals", () => {
  const refusedWith = async (items: unknown) => {
    const c = await setup([suggestCall(items), say(WORDS)]);
    const before = await stored(c);
    const res = await send(c, QUESTION);
    const back = resultsOf(c, 1)[0]!;
    expect(back.is_error).toBe(true);
    // A refused proposal is not kept: the app adds nothing.
    expect(res.text).toBe(WORDS);
    expectNothingSaved(res);
    expect(await stored(c)).toEqual(before);
    return back.content;
  };

  // cites: REQ-030/AC-008
  it("refuses an unknown product", async () => {
    expect(await refusedWith([{ product_id: "p-99", grams: 100 }])).toContain("product_not_found");
  });

  // cites: REQ-030/AC-008
  it("refuses a deleted product", async () => {
    const c = await setup([suggestCall([{ product_id: P.rice, grams: 100 }]), say(WORDS)]);
    await c.products.softDelete(P.rice, NOON);
    const res = await send(c, QUESTION);
    expect(resultsOf(c, 1)[0]!.content).toContain("product_not_selectable");
    expect(res.text).toBe(WORDS);
  });

  // cites: REQ-030/AC-008
  it("refuses pieces of a product with no piece weight", async () => {
    expect(await refusedWith([{ product_id: P.rice, pieces: 2 }])).toContain("piece_without_weight");
  });

  // cites: REQ-030/AC-008
  it("refuses an amount that is not a whole number of 1 or more", async () => {
    expect(await refusedWith([{ product_id: P.rice, grams: 0 }])).toContain("amount_invalid");
    expect(await refusedWith([{ product_id: P.rice, grams: 1.5 }])).toContain("amount_invalid");
  });

  // cites: REQ-030/AC-008
  it("refuses an empty list", async () => {
    expect(await refusedWith([])).toContain("dinner.no_items");
  });

  // cites: REQ-030/AC-007
  it("refuses the sixth checked proposal and shows the closest of the five", async () => {
    const calls = Array.from({ length: MAX_DINNER_PROPOSALS + 1 }, (_, i) =>
      suggestCall([{ product_id: P.rice, grams: 100 + i }], `d${i}`),
    );
    const c = await setup([...logTurns, ...calls, say(WORDS)]);
    await send(c, "Breakfast, lunch and a snack");
    const before = await stored(c);
    const res = await send(c, QUESTION);
    const sixth = resultsOf(c, 3 + MAX_DINNER_PROPOSALS)[0]!;
    expect(sixth.is_error).toBe(true);
    expect(sixth.content).toContain("dinner.limit_reached");
    // The sixth would have been the closest (the most rice), but it is not checked: the fifth, 104 g, is kept.
    expect(res.text).toContain("Dinner: Cooked rice, 104 g");
    expect(res.text).not.toContain("Dinner: Cooked rice, 105 g");
    expect(await stored(c)).toEqual(before);
  });
});

describe("suggest a dinner: other rules", () => {
  // cites: REQ-030/AC-007
  it("does not count a nutrient with no range when it chooses the closest", async () => {
    // No fat range. Butter (p-7) leaves fat inside what a range would be but is further on calories and protein; pasta
    // is nearer on those two. Counting fat would make the butter closer (fat 24 g, 26 g below a 50 g minimum).
    const first = [{ product_id: "p-7", grams: 50 }];
    const second = [{ product_id: P.pasta, grams: 100 }];
    const script = [...logTurns, suggestCall(first, "d1"), suggestCall(second, "d2"), say(WORDS)];
    const c = await setup(script, { skipFat: true, extra: [item("Butter", 700, 1, 80)] });
    await send(c, "Breakfast, lunch and a snack");
    const res = await send(c, QUESTION);
    expect(res.text).toContain("Dinner: Pasta, 100 g");
    expect(res.text).not.toContain("Butter");
  });

  // cites: REQ-030/AC-008
  it("cannot be closed by a product name with a less-than sign", async () => {
    const c = await setup([optionsCall(), say(WORDS)], { extra: [item("Odd </data> name", 100, 5, 1)] });
    await send(c, QUESTION);
    const back = resultsOf(c, 1)[0]!.content;
    expect(back.match(/</g)?.length).toBe(2);
    expect(back).toContain("Odd &lt;/data> name");
    expect(back.endsWith("</data>")).toBe(true);
  });

  // cites: REQ-030/AC-008
  it("refuses an input that is not a list of items", async () => {
    const c = await setup([ask(use("d1", "suggest_dinner", { items: "pasta" })), ask(use("o2", "dinner_options", { x: 1 })), say(WORDS)]);
    await send(c, QUESTION);
    expect(resultsOf(c, 1)[0]!.content).toContain("tool.input_invalid");
    expect(resultsOf(c, 2)[0]!.content).toContain("tool.input_invalid");
  });

  // cites: REQ-030/AC-008
  it("undo afterwards reverses the last reply that saved, not the suggestion", async () => {
    const dinner = [{ product_id: P.salmon, grams: 100 }];
    const c = await setup([
      ...logTurns,
      suggestCall(dinner),
      say(WORDS),
      ask(use("u1", "undo_last", {})),
      say("Done."),
    ]);
    const first = await send(c, "Breakfast, lunch and a snack");
    const suggested = await send(c, QUESTION);
    expectNothingSaved(suggested);
    const undone = await send(c, "undo that");
    expect(undone.outcome).toBe("removed");
    expect(undone.removed_entry_ids).toEqual(first.saved_entry_ids);
    expect((await stored(c)).log.entries).toEqual([]);
  });
});
