import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeCompleter, type FakeCompleter } from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import { InMemoryPlanningNotesStore } from "./planning-notes-store.js";
import type { Meal } from "./plan-store.js";
import { InMemoryProductStore, type NewProduct } from "./products.js";
import { InMemoryShoppingPlanStore } from "./shopping-plan-store.js";
import { InMemoryTargetStore } from "./target-store.js";
import {
  ALLOWED_KEY_PATHS,
  SUGGESTION_BUDGET_MS,
  SUGGESTION_INSTRUCTION,
  requestSuggestion,
  validateSuggestionPayload,
  type SuggestionPayload,
  type SuggestionRequestDeps,
} from "./suggestion-request.js";

// Today is Saturday 2026-03-14 in UTC, so tomorrow is Sunday 2026-03-15. All data below is made up.
const NOW = new Date("2026-03-14T10:00:00.000Z");
const TODAY = "2026-03-14";
const TOMORROW = "2026-03-15";
const RUN_ID = "run-test-1";

function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function product(name: string, extra: Partial<NewProduct> = {}): NewProduct {
  return { name, shop: "test shop", calories: 100, protein: 5, fat: 2, source: "manual", ...extra };
}

function addDays(date: string, days: number): string {
  const moved = new Date(`${date}T00:00:00.000Z`);
  moved.setUTCDate(moved.getUTCDate() + days);
  return moved.toISOString().slice(0, 10);
}

interface World {
  deps: SuggestionRequestDeps;
  products: InMemoryProductStore;
  plans: InMemoryPlanStore;
  shopping: InMemoryShoppingPlanStore;
  notes: InMemoryPlanningNotesStore;
  dishes: InMemoryDishStore;
  targets: InMemoryTargetStore;
  fake: FakeCompleter;
  logs: string[];
}

function world(fake: FakeCompleter = createFakeCompleter()): World {
  const products = new InMemoryProductStore(counter("product"));
  const plans = new InMemoryPlanStore(counter("sentinel-entry"));
  const shopping = new InMemoryShoppingPlanStore(counter("sentinel-shopping"));
  const notes = new InMemoryPlanningNotesStore();
  const dishes = new InMemoryDishStore(counter("dish"));
  const targets = new InMemoryTargetStore();
  const logs: string[] = [];
  const deps: SuggestionRequestDeps = {
    products,
    dishes,
    targets,
    plans,
    shopping,
    notes,
    timeZone: "UTC",
    completer: fake,
    clock: () => NOW,
    log: (message) => logs.push(message),
  };
  return { deps, products, plans, shopping, notes, dishes, targets, fake, logs };
}

async function logEntry(w: World, day: string, meal: Meal, productId: string, grams: number): Promise<void> {
  await w.plans.mutate(
    day,
    NOW,
    async (tx) => {
      await tx.add({ meal, product_id: productId, dish_id: null, grams, pieces: null, from_dish_id: null });
    },
    "log",
  );
}

async function startShoppingPlan(w: World, endsOn: string, productIds: string[]): Promise<void> {
  await w.shopping.replace(
    { starts_on: addDays(endsOn, -6), ends_on: endsOn },
    async () => productIds.map((id) => ({ product_id: id, grams: 500, pieces: null })),
    NOW,
  );
}

async function markAll(w: World, marks: Record<string, "bought" | "cancelled" | null>): Promise<void> {
  const plan = await w.shopping.read();
  for (const entry of plan?.entries ?? []) {
    const mark = marks[entry.product_id];
    if (mark !== undefined) await w.shopping.setMark(entry.id, mark);
  }
}

function recordedPayload(fake: FakeCompleter): SuggestionPayload {
  expect(fake.calls).toHaveLength(1);
  return JSON.parse(fake.calls[0]!.payload) as SuggestionPayload;
}

/** The key paths of a JSON value, written independently of the module under test. */
function keyPathsOf(value: unknown, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keyPathsOf(item, `${path}[]`, out);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) keyPathsOf(child, path === "" ? key : `${path}.${key}`, out);
    return out;
  }
  out.add(path);
  return out;
}

describe("suggestion request content", () => {
  // cites: ADR-030/C-017, REQ-024/AC-005, REQ-024/AC-006, REQ-024/AC-016, REQ-024/AC-022
  it("sends exactly the allow-listed key paths and no never-sent sentinel", async () => {
    const w = world();
    const oats = await w.products.add(product("test oat flakes", { brand: "sentinel-brand", shop: "sentinel-shop", type: "other" }));
    const apple = await w.products.add(product("test apple", { piece_weight: 150, type: "fruits" }));
    await w.dishes.add({ name: "test porridge", lines: [{ product_id: oats.id, grams: 50, pieces: null }, { product_id: apple.id, grams: null, pieces: 1 }] }, NOW);
    await w.targets.save({ nutrient: "calories", minimum: 1800, maximum: 2200, effective_from: "2026-01-01" });
    await w.targets.save({ nutrient: "protein", minimum: 80, maximum: 120, effective_from: "2026-01-01" });
    await w.targets.save({ nutrient: "fat", minimum: 50, maximum: 90, effective_from: "2026-01-01" });
    await startShoppingPlan(w, "2026-03-15", [oats.id]);
    await markAll(w, { [oats.id]: "bought" });
    await logEntry(w, TODAY, "lunch", oats.id, 60);
    await w.notes.save("sentinel-notes text", NOW);

    const reply = await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(reply.ok).toBe(true);

    const call = w.fake.calls[0]!;
    expect([...keyPathsOf(JSON.parse(call.payload))].sort()).toEqual(Object.keys(ALLOWED_KEY_PATHS).sort());

    const neverSent = ["sentinel-brand", "sentinel-shop", "sentinel-entry", "sentinel-shopping", TODAY, TOMORROW, "2026-03-09"];
    for (const sentinel of neverSent) {
      expect(call.instruction).not.toContain(sentinel);
      expect(call.payload).not.toContain(sentinel);
    }
    expect(call.instruction).not.toContain("sentinel-notes");
    expect(call.payload).toContain("sentinel-notes text");
  });

  // cites: ADR-030/C-017
  it("sends the stored fixed instruction", async () => {
    const w = world();
    await requestSuggestion(w.deps, { runId: RUN_ID });
    const stored = readFileSync(join(import.meta.dirname, "fixtures", "suggestion-instruction.txt"), "utf8");
    expect(w.fake.calls[0]!.instruction).toBe(stored);
    expect(SUGGESTION_INSTRUCTION).toBe(stored);
  });

  // cites: REQ-024/AC-005
  it("sends the planning notes unchanged, with spaces and line breaks", async () => {
    const w = world();
    const text = "  this fruit doesn't agree with me\n\nand no fish  \n";
    await w.notes.save(text, NOW);
    await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(recordedPayload(w.fake).notes).toBe(text);
  });

  // cites: REQ-024/AC-006
  it("lists a bought entry and not a cancelled or unmarked one", async () => {
    const w = world();
    const a = await w.products.add(product("test product A"));
    const b = await w.products.add(product("test product B"));
    const c = await w.products.add(product("test product C"));
    await startShoppingPlan(w, "2026-03-15", [a.id, b.id, c.id]);
    await markAll(w, { [a.id]: "bought", [b.id]: "cancelled" });
    await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(recordedPayload(w.fake).bought).toEqual([{ product_id: a.id, grams: 500 }]);
  });

  // cites: REQ-024/AC-006
  it("does not list the bought entry of a plan that has ended", async () => {
    const w = world();
    const a = await w.products.add(product("test product A"));
    await startShoppingPlan(w, "2026-03-13", [a.id]);
    await markAll(w, { [a.id]: "bought" });
    await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(recordedPayload(w.fake).bought).toEqual([]);
  });

  // cites: REQ-024/AC-016
  it("holds the log of the last 7 days and not the eighth-oldest day", async () => {
    const w = world();
    const oats = await w.products.add(product("test oat flakes"));
    const soup = await w.products.add(product("test lentil soup"));
    await w.products.softDelete(soup.id, NOW);
    for (let daysAgo = 0; daysAgo < 7; daysAgo += 1) {
      await logEntry(w, addDays(TODAY, -daysAgo), "dinner", oats.id, 100 + daysAgo);
    }
    await logEntry(w, addDays(TODAY, -7), "dinner", soup.id, 250);
    await requestSuggestion(w.deps, { runId: RUN_ID });
    const payload = recordedPayload(w.fake);
    expect(payload.log.map((entry) => entry.days_ago).sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(payload.log[0]).toEqual({ days_ago: 0, weekday: "saturday", meal: "dinner", product_name: "test oat flakes", grams: 100 });
    expect(w.fake.calls[0]!.payload).not.toContain("test lentil soup");
  });

  // cites: REQ-024/AC-022
  it("sends no notes text when the notes are empty", async () => {
    const w = world();
    await requestSuggestion(w.deps, { runId: RUN_ID });
    const payload = recordedPayload(w.fake);
    expect("notes" in payload).toBe(false);
    expect(payload.tomorrow_weekday).toBe("sunday");
    expect(payload.meals_to_fill).toEqual(["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"]);
  });

  // cites: ADR-030/C-015
  it("lists as meals to fill only the meals of tomorrow with no entries", async () => {
    const w = world();
    const rice = await w.products.add(product("test rice"));
    await w.plans.mutate(TOMORROW, NOW, async (tx) => {
      await tx.add({ meal: "lunch", product_id: rice.id, dish_id: null, grams: 150, pieces: null, from_dish_id: null });
    });
    await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(recordedPayload(w.fake).meals_to_fill).toEqual(["breakfast", "brunch", "afternoon_snack", "dinner"]);
  });

  // cites: ADR-030/C-016
  it("sends nothing and gives suggestion.unavailable when the payload fails the schema", async () => {
    const w = world();
    await w.products.add(product("test broken product", { calories: Number.NaN }));
    const reply = await requestSuggestion(w.deps, { runId: RUN_ID });
    expect(reply).toEqual({ ok: false, code: "suggestion.unavailable" });
    expect(w.fake.calls).toHaveLength(0);
    expect(w.logs).toEqual([`suggestion run ${RUN_ID}: payload.invalid`]);
  });

  // cites: ADR-030/C-016
  it("refuses a key outside the allow-list at any level", () => {
    const valid: SuggestionPayload = {
      tomorrow_weekday: "sunday",
      meals_to_fill: ["dinner"],
      ranges: {
        calories: { minimum: 1800, maximum: 2200 },
        protein: { minimum: null, maximum: null },
        fat: { minimum: 1, maximum: 2 },
      },
      products: [{ id: "product-1", name: "test rice", calories: 1, protein: 1, fat: 1, piece_weight: null, type: null }],
      dishes: [{ id: "dish-1", name: "test dish", lines: [{ product_id: "product-1", grams: 5, pieces: null }] }],
      bought: [{ product_id: "product-1", grams: null }],
      log: [{ days_ago: 0, weekday: "saturday", meal: "lunch", product_name: "test rice", grams: 5 }],
    };
    expect(validateSuggestionPayload(valid)).toBe(true);
    expect(validateSuggestionPayload({ ...valid, notes: "x" })).toBe(true);
    expect(validateSuggestionPayload({ ...valid, date: "2026-03-15" })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, ranges: { ...valid.ranges, fat: { minimum: 1, maximum: 2, extra: 1 } } })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, products: [{ ...valid.products[0]!, shop: "test shop" }] })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, dishes: [{ id: "dish-1", name: "x", lines: [{ product_id: "p", grams: 1, pieces: null, id: "line-1" }] }] })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, log: [{ ...valid.log[0]!, id: "entry-1" }] })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, products: [{ id: "product-1" }] })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, tomorrow_weekday: 7 })).toBe(false);
    expect(validateSuggestionPayload({ ...valid, meals_to_fill: "dinner" })).toBe(false);
  });

  const OUTCOMES = [
    ["provider.malformed", "suggestion.unusable"],
    ["provider.timeout", "suggestion.unavailable"],
    ["provider.unreachable", "suggestion.unavailable"],
    ["provider.http", "suggestion.unavailable"],
    ["provider.config", "suggestion.unavailable"],
  ] as const;

  // cites: ADR-030/C-013
  it.each(OUTCOMES)("maps %s to %s", async (code, expected) => {
    const w = world(createFakeCompleter([{ code }]));
    expect(await requestSuggestion(w.deps, { runId: RUN_ID })).toEqual({ ok: false, code: expected });
    expect(w.fake.calls).toHaveLength(1);
  });

  // cites: ADR-030/C-013
  it("returns the reply text unread", async () => {
    const w = world(createFakeCompleter([{ text: "{\"meals\":[]}" }]));
    expect(await requestSuggestion(w.deps, { runId: RUN_ID })).toEqual({ ok: true, text: "{\"meals\":[]}" });
  });

  // cites: ADR-030/C-013
  it("gives suggestion.unavailable and sends nothing without a completer", async () => {
    const w = world();
    const reply = await requestSuggestion({ ...w.deps, completer: undefined }, { runId: RUN_ID });
    expect(reply).toEqual({ ok: false, code: "suggestion.unavailable" });
    expect(w.fake.calls).toHaveLength(0);
  });

  // cites: ADR-030/C-013, A-079
  it("passes the time left of 60 seconds from the start of the request", async () => {
    const fresh = world();
    await requestSuggestion(fresh.deps, { runId: RUN_ID });
    expect(fresh.fake.calls[0]!.deadlineMs).toBe(SUGGESTION_BUDGET_MS);
    expect(fresh.fake.calls[0]!.runId).toBe(RUN_ID);

    const late = world();
    await requestSuggestion(late.deps, { runId: RUN_ID, startedAt: new Date(NOW.getTime() - 5_000) });
    expect(late.fake.calls[0]!.deadlineMs).toBe(55_000);

    const over = world();
    await requestSuggestion(over.deps, { runId: RUN_ID, startedAt: new Date(NOW.getTime() - 90_000) });
    expect(over.fake.calls[0]!.deadlineMs).toBe(0);
  });
});
