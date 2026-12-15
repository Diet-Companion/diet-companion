import { describe, expect, it } from "vitest";
import { InMemoryDishStore } from "../in-memory-dish-store.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import type { Meal } from "../plan-store.js";
import type { PlanRouteDeps } from "../plan.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryTargetStore } from "../target-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";
import { MessageTransaction, type UndoAnswer } from "./message-transaction.js";

const DAY = "2026-12-10";
const AT = new Date("2026-12-10T11:00:00.000Z");
const item = (name: string): NewProduct => ({ name, shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" });

async function setup() {
  let p = 0;
  let e = 0;
  let d = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const deps: PlanRouteDeps = {
    plans,
    products,
    dishes: new InMemoryDishStore(() => `d-${++d}`),
    targets: new InMemoryTargetStore(),
    timeZone: "Europe/Berlin",
  };
  const ids = {
    rice: (await products.add(item("Cooked rice"))).id,
    chicken: (await products.add(item("Chicken breast"))).id,
    apple: (await products.add(item("Apple"))).id,
  };
  return { deps, plans, ids, store: new InMemoryMessageStore(plans, products) };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const save = (c: Ctx, tx: MessageTransaction, meal: Meal, productId: string, grams: number) =>
  tx.addEntry(c.deps, { meal, product_id: productId, grams }, meal);

/** One stored reply: the work of a message, its undo rows with the reply's id, then the commit. Gives the saved ids. */
async function reply(c: Ctx, replyId: string, work: (tx: MessageTransaction) => Promise<void>): Promise<string[]> {
  const tx = new MessageTransaction(c.store, DAY, AT);
  await work(tx);
  await tx.flushUndo(replyId);
  await tx.commit();
  return [...tx.savedIds];
}

/** One undo message over the given earlier replies, stored under `replyId`. */
async function undo(c: Ctx, replyIds: readonly string[], replyId = "u-9"): Promise<UndoAnswer> {
  const tx = new MessageTransaction(c.store, DAY, AT);
  tx.undoReplyIds = replyIds;
  const answer = await tx.undoLast();
  await tx.flushUndo(replyId);
  await tx.commit();
  return answer;
}

const logIds = async (c: Ctx): Promise<string[]> => (await c.plans.read(DAY, "log")).entries.map((entry) => entry.id);

describe("undoLast on the message transaction", () => {
  // cites: REQ-027/AC-030
  it("removes the entries of the newest reply and keeps the entries of the one before", async () => {
    const c = await setup();
    const first = await reply(c, "r-1", async (tx) => {
      await save(c, tx, "lunch", c.ids.rice, 150);
      await save(c, tx, "lunch", c.ids.chicken, 180);
      await save(c, tx, "lunch", c.ids.apple, 100);
    });
    const second = await reply(c, "r-2", async (tx) => {
      await save(c, tx, "afternoon_snack", c.ids.apple, 100);
      await save(c, tx, "afternoon_snack", c.ids.rice, 50);
    });
    const answer = await undo(c, ["r-1", "r-2"]);
    expect(answer).toEqual({
      done: { outcome: "removed", removed: second, alreadyGone: [], changedId: undefined, day: DAY, productIds: [] },
    });
    expect(await logIds(c)).toEqual(first);
  });

  // cites: REQ-027/AC-032
  it("reports an entry deleted on a screen since as already gone and removes the other", async () => {
    const c = await setup();
    const saved = await reply(c, "r-1", async (tx) => {
      await save(c, tx, "lunch", c.ids.chicken, 180);
      await save(c, tx, "lunch", c.ids.rice, 150);
    });
    const [chicken, rice] = saved;
    await c.plans.mutate(DAY, AT, (tx) => tx.remove(rice!), "log");
    const answer = await undo(c, ["r-1"]);
    expect(answer).toEqual({
      done: {
        outcome: "removed_some_gone",
        removed: [chicken],
        alreadyGone: [rice],
        changedId: undefined,
        day: DAY,
        productIds: [],
      },
    });
    expect(await logIds(c)).toEqual([]);
  });

  // cites: REQ-027/AC-025
  it("puts the amount of a changed entry back and answers changed", async () => {
    const c = await setup();
    const [rice] = await reply(c, "r-1", async (tx) => {
      await save(c, tx, "lunch", c.ids.rice, 150);
    });
    await reply(c, "r-2", async (tx) => {
      await tx.changeEntry(c.deps, "rice", { grams: 120 });
    });
    expect((await c.plans.read(DAY, "log")).entries.map((entry) => entry.grams)).toEqual([120]);
    const answer = await undo(c, ["r-1", "r-2"]);
    expect(answer).toEqual({
      done: { outcome: "changed", removed: [], alreadyGone: [], changedId: rice, day: DAY, productIds: [] },
    });
    expect((await c.plans.read(DAY, "log")).entries.map((entry) => entry.grams)).toEqual([150]);
  });

  // cites: R-013
  it("refuses everything on a closed day and leaves the reply undoable", async () => {
    const c = await setup();
    await reply(c, "r-1", async (tx) => {
      await save(c, tx, "lunch", c.ids.rice, 150);
    });
    await c.plans.closeDay(DAY, AT, async () => []);
    const answer = await undo(c, ["r-1"]);
    expect(answer).toEqual({ refusal: "day_closed", day: DAY });
    expect(await logIds(c)).toHaveLength(1);
    expect(c.store.storedUndoRows().some((row) => row.record.kind === "undid")).toBe(false);
    const read = await c.store.run(DAY, AT, (handle) => handle.readUndo(["r-1"]));
    expect(read.undone).toEqual([]);
    expect(read.rows).toHaveLength(1);
  });

  // cites: REQ-027/AC-034
  it("takes the reply before the undone one on a second undo", async () => {
    const c = await setup();
    const first = await reply(c, "r-1", async (tx) => {
      await save(c, tx, "lunch", c.ids.rice, 150);
      await save(c, tx, "lunch", c.ids.chicken, 180);
      await save(c, tx, "lunch", c.ids.apple, 100);
    });
    await reply(c, "r-2", async (tx) => {
      await save(c, tx, "afternoon_snack", c.ids.apple, 100);
      await save(c, tx, "afternoon_snack", c.ids.rice, 50);
    });
    await undo(c, ["r-1", "r-2"], "u-3");
    expect(await logIds(c)).toEqual(first);
    const answer = await undo(c, ["r-1", "r-2", "u-3"], "u-4");
    expect(answer).toEqual({
      done: { outcome: "removed", removed: first, alreadyGone: [], changedId: undefined, day: DAY, productIds: [] },
    });
    expect(await logIds(c)).toEqual([]);
  });
});
