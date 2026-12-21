import type { LabelValues, LookupValues, ProductLookupProvider } from "@diet-companion/label-reader";
import type { PlanningNotesStore } from "../planning-notes-store.js";
import { DayClosedError, isMeal, MEALS, type Meal, type PlanTx, type StoredEntry } from "../plan-store.js";
import type { NutrientResult } from "../totals.js";
import { MAX_PLAN_PROPOSALS, NO_PLAN_FOUND, noFitReason, planState, readPlanState, readPlanStateIn, resultOf } from "./plan-day.js";
import { DishPickRefused, EntryMissing, EntryRefused, readAmount, type PlanRouteDeps } from "../plan.js";
import { MAX_LOOKUP_NAME } from "../product-lookup.js";
import { DuplicateProductError, isSelectable, type NewProduct, type Product } from "../products.js";
import { MemoryLimitError, OneDayPerMessageError, type MessageTransaction } from "./message-transaction.js";
import { MAX_MEMORY_TEXT, memoryTextLength } from "./message-store.js";
import type { NoticedCandidate } from "./noticed.js";
import {
  closerProposal,
  distanceOutside,
  MAX_DINNER_PROPOSALS,
  type DinnerItem,
  type DinnerState,
} from "./dinner.js";
import { dinnerNutrients, WEEKDAYS } from "./reply-block.js";

/** A save threw something other than a refusal: the message ends as assistant.save_failed. */
export class SaveFailedError extends Error {}

/** What goes back to the model: the tool_result content, and whether it is an error. */
export interface ToolResult {
  content: string;
  isError: boolean;
}

export interface ToolContext {
  deps: PlanRouteDeps;
  tx: MessageTransaction;
  /** The lookup seam (CMP-003) of add_product_from_lookup. Absent: the tool answers lookup.unavailable. */
  lookup?: ProductLookupProvider;
  runId?: string;
  /** What this message keeps of its suggested dinners (REQ-030/AC-007). */
  dinner: DinnerState;
  /** The planning notes seam (REQ-023): plan_options hands the notes to the model. Absent: no notes are sent. */
  notes?: PlanningNotesStore;
  /** The patterns the server offered with this message (ADR-036/C-004): save_noticed_memory accepts only these. Absent: none. */
  noticed?: readonly NoticedCandidate[];
  /** The values read from this message's label photo, held by the server (ADR-055/C-002). Absent: no photo. */
  labelRead?: LabelValues;
}

const ENTRY_KEYS: readonly string[] = ["meal", "product_id", "grams", "pieces"];
const DISH_KEYS: readonly string[] = ["meal", "dish_name", "day_offset"];
const PRODUCT_KEYS: readonly string[] = ["name", "shop"];
const CHANGE_INPUT_KEYS: readonly string[] = ["product_name", "grams", "pieces"];
const SHOW_KEYS: readonly string[] = ["show", "day_offset", "weekday"];
const DINNER_ITEM_KEYS: readonly string[] = ["product_id", "grams", "pieces"];
/** The days a log call may name, counted from today. A day after today is refused, but the call is read. */
const MAX_OFFSET = 3650;
/** The values every add needs, and the R-031 limits per 100 g of the assistant's adds (an exact limit is allowed). */
const NUTRIENTS = ["calories", "protein", "fat"] as const;
const LIMITS: Record<(typeof NUTRIENTS)[number], number> = { calories: 900, protein: 100, fat: 100 };
const OPTIONAL_NUTRIENTS = ["carbohydrate", "sugars", "fibre", "salt"] as const;

const result = (value: unknown): ToolResult => ({ content: JSON.stringify(value), isError: false });
const refusal = (value: unknown): ToolResult => ({ content: JSON.stringify(value), isError: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when a tool that takes no input got none: nothing, or an empty object. */
function hasNoInput(input: unknown): boolean {
  return input === undefined || input === null || (isRecord(input) && Object.keys(input).length === 0);
}

/** The entries of a log_entries input when it fits the tool's schema, else undefined. */
function readEntries(input: unknown): Array<{ meal: Meal; body: Record<string, unknown> }> | undefined {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "entries" && key !== "day_offset")) return undefined;
  const raw = input.entries;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<{ meal: Meal; body: Record<string, unknown> }> = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item) || Object.keys(item).some((key) => !ENTRY_KEYS.includes(key))) return undefined;
    const meal: unknown = item.meal;
    if (!isMeal(meal) || typeof item.product_id !== "string") return undefined;
    if (item.grams !== undefined && typeof item.grams !== "number") return undefined;
    if (item.pieces !== undefined && typeof item.pieces !== "number") return undefined;
    out.push({ meal, body: item });
  }
  return out;
}

/** The day offset of a log call: 0 when absent, else a whole number within the limit; undefined when it does not fit. */
function readOffset(input: Record<string, unknown>): number | undefined {
  const value = input.day_offset;
  if (value === undefined) return 0;
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= MAX_OFFSET ? value : undefined;
}

function shiftDay(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The server's plain lines for a refused day (REQ-026/AC-012, AC-013, AC-015). */
const closedNotice = (day: string): string =>
  `The day ${day} is closed, so nothing was saved to it. You can view it on the log screen for ${day}.`;
const futureNotice = (day: string): string =>
  `The assistant logs only to today or earlier days, so nothing was saved for ${day}.`;
/** The server's plain line for a change refused on a closed day (REQ-027/AC-019, R-013). */
const changeClosedNotice = (day: string): string =>
  `The day ${day} is closed, so nothing in it was changed. You can view it on the log screen for ${day}.`;
/** The server's plain line for an undo refused on a closed day (REQ-027/AC-018, R-013). */
const undoClosedNotice = (day: string): string =>
  `The day ${day} is closed, so nothing in it was undone. You can view it on the log screen for ${day}.`;

/** The server's plain line when no target range is set, so no dinner is suggested (REQ-030/AC-010, A-165). */
const NO_RANGES_NOTICE = "No target ranges are set for calories, protein or fat, so no dinner is suggested.";

/** True when a nutrient has a target range. */
const hasRange = (n: { minimum: number | null; maximum: number | null }): boolean => n.minimum !== null && n.maximum !== null;

function note(ctx: ToolContext, text: string): void {
  if (!ctx.tx.notices.includes(text)) ctx.tx.notices.push(text);
}

/** The day a log call names, or the refusal: a day after today saves nothing (R-013, REQ-026/AC-015). */
function targetDay(ctx: ToolContext, offset: number): { day: string } | { refusal: ToolResult } {
  const day = shiftDay(ctx.tx.day, offset);
  if (day > ctx.tx.day) {
    note(ctx, futureNotice(day));
    return { refusal: refusal({ error: "day.future", date: day }) };
  }
  return { day };
}

/** The refusal of a closed day, or of a second day in one message; undefined for any other error. */
function dayFailure(ctx: ToolContext, error: unknown, day: string): ToolResult | undefined {
  if (error instanceof DayClosedError) {
    note(ctx, closedNotice(day));
    return refusal({ error: "day.closed", date: day });
  }
  if (error instanceof OneDayPerMessageError) return refusal({ error: "day.one_per_message" });
  return undefined;
}

/** True once this message called the undo tool, whether it undid something or was refused (REQ-027). */
const undoTried = (ctx: ToolContext): boolean => ctx.tx.undone !== undefined || ctx.tx.undoRefusal !== undefined;

/**
 * One kind of write per message: a message that changed an entry, was refused for an ambiguous change (ticket #462) or
 * undid a reply logs and adds nothing more, and one that logged changes or undoes nothing.
 */
const changeDone = (ctx: ToolContext): boolean =>
  ctx.tx.changedId !== undefined || ctx.tx.changeAmbiguous || undoTried(ctx) || ctx.tx.plannedIds.length > 0 || ctx.tx.adjustOutcome !== undefined;

/** find_products (read only): the names go to the model inside a delimited data block (ADR-044/C-006). */
async function findProducts(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const query: unknown = isRecord(input) && Object.keys(input).length === 1 ? input.query : undefined;
  if (typeof query !== "string" || query.trim() === "") return refusal({ error: "tool.input_invalid" });
  const needle = query.trim().toLowerCase();
  const records = [
    ...(await ctx.deps.products.listByState("selectable")),
    ...(await ctx.deps.products.listByState("deleted")),
  ];
  const found = records
    .filter((record) => record.product.name.toLowerCase().includes(needle))
    .map((record) => ({
      id: record.product.id,
      name: record.product.name,
      shop: record.product.shop,
      selectable: isSelectable(record.state),
    }));
  // A name cannot close the block: every less-than sign is escaped.
  const data = JSON.stringify(found).replaceAll("<", "&lt;");
  return { content: `<data kind="products">${data}</data>`, isError: false };
}

/**
 * log_entries: each entry goes through addEntryWork inside the message transaction (ADR-044/C-002). The call names a
 * day as an offset from today: a later day saves nothing, a closed day refuses the call (R-013). A refused entry is
 * reported with its code and the others are still tried. Any other failure is a save failure and ends the message.
 */
async function logEntries(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const entries = readEntries(input);
  const offset = entries && isRecord(input) ? readOffset(input) : undefined;
  if (!entries || offset === undefined) return refusal({ error: "tool.input_invalid" });
  if (changeDone(ctx)) return refusal({ error: "change.one_per_message" });
  const target = targetDay(ctx, offset);
  if ("refusal" in target) return target.refusal;
  const results: unknown[] = [];
  let refused = false;
  for (const [index, entry] of entries.entries()) {
    try {
      const saved = await ctx.tx.addEntry(ctx.deps, entry.body, entry.meal, target.day);
      results.push({ index, saved_entry_id: saved.id });
    } catch (error) {
      const stopped = dayFailure(ctx, error, target.day);
      if (stopped) return stopped;
      if (!(error instanceof EntryRefused)) throw new SaveFailedError("a save failed");
      refused = true;
      results.push({ index, error: "entry.invalid", reasons: error.reasons });
    }
  }
  return refused ? refusal({ results }) : result({ results });
}

/**
 * change_entry (REQ-027): the new amount of the entry whose product name the Owner gave. The server finds the entry in
 * today's log and changes it through changeEntryWork in the message's one transaction (ADR-044/C-002, ADR-034/C-013).
 * When the matches are all one product, the one saved last is changed (REQ-027/AC-029). When they are different
 * products and none is named exactly, nothing is changed and the answer is entry.ambiguous with the product names in a
 * data block (ticket #462, ADR-044/C-006). The model never names an entry ID. A closed day answers day.closed also when
 * nothing matches (REQ-027/AC-019, R-013). One change per message, and none after a save.
 */
async function changeEntry(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).some((key) => !CHANGE_INPUT_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  const name = typeof input.product_name === "string" ? input.product_name.trim() : "";
  if (name === "") return refusal({ error: "tool.input_invalid" });
  const body: Record<string, unknown> = {};
  for (const key of ["grams", "pieces"]) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number") return refusal({ error: "tool.input_invalid" });
    body[key] = value;
  }
  if (changeDone(ctx) || ctx.tx.savedIds.length > 0) return refusal({ error: "change.one_per_message" });
  try {
    const changed = await ctx.tx.changeEntry(ctx.deps, name, body);
    if (changed) {
      if ("ambiguous" in changed) {
        ctx.tx.changeAmbiguous = true;
        // A name cannot close the block: every less-than sign is escaped.
        const names = JSON.stringify(changed.ambiguous).replaceAll("<", "&lt;");
        return {
          content: `${JSON.stringify({ error: "entry.ambiguous" })}<data kind="products">${names}</data>`,
          isError: true,
        };
      }
      return result({ changed_entry_id: changed.id });
    }
  } catch (error) {
    if (error instanceof DayClosedError) {
      note(ctx, changeClosedNotice(ctx.tx.day));
      ctx.tx.changeRefusal = "day_closed";
      return refusal({ error: "day.closed", date: ctx.tx.day });
    }
    if (error instanceof OneDayPerMessageError) return refusal({ error: "day.one_per_message" });
    if (error instanceof EntryRefused) return refusal({ error: "entry.invalid", reasons: error.reasons });
    // An entry deleted since it was read is simply not there (REQ-027/AC-022).
    if (!(error instanceof EntryMissing)) throw new SaveFailedError("a save failed");
  }
  ctx.tx.changeRefusal = "no_match";
  return refusal({ error: "entry.no_match" });
}

/**
 * undo_last (REQ-027, ADR-034/C-015): no input. The server takes the newest reply of today's conversation that saved or
 * changed something and is not undone yet, and reverses it through undoLast in the message's one transaction. The model
 * never names a reply or an entry. One undo per message, and none in a message that also saved, changed or added.
 */
async function undoLast(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!hasNoInput(input)) return refusal({ error: "tool.input_invalid" });
  const wrote =
    ctx.tx.savedIds.length > 0 ||
    ctx.tx.savedProductIds.length > 0 ||
    ctx.tx.savedMemories.length > 0 ||
    ctx.tx.forgotten.length > 0 ||
    ctx.tx.changeRefusal !== undefined ||
    ctx.tx.plannedIds.length > 0;
  if (changeDone(ctx) || wrote) return refusal({ error: "change.one_per_message" });
  let answer: Awaited<ReturnType<MessageTransaction["undoLast"]>>;
  try {
    answer = await ctx.tx.undoLast();
  } catch (error) {
    if (error instanceof OneDayPerMessageError) return refusal({ error: "day.one_per_message" });
    throw new SaveFailedError("a save failed");
  }
  if ("refusal" in answer) {
    if (answer.refusal === "day_closed") {
      note(ctx, undoClosedNotice(answer.day));
      ctx.tx.undoRefusal = "day_closed";
      return refusal({ error: "day.closed", date: answer.day });
    }
    ctx.tx.undoRefusal = "nothing_to_undo";
    return refusal({ error: "undo.nothing_to_undo" });
  }
  const done = answer.done;
  return result({
    outcome: done.outcome,
    removed_entry_ids: done.removed,
    already_gone_entry_ids: done.alreadyGone,
    changed_entry_id: done.changedId ?? null,
    products_removed: done.productIds.length,
  });
}

/** redo_last (REQ-027/AC-027): always refuses, so the outcome redo_unsupported comes from the server. Changes nothing. */
function redoLast(ctx: ToolContext, input: unknown): ToolResult {
  if (!hasNoInput(input)) return refusal({ error: "tool.input_invalid" });
  ctx.tx.redoRefused = true;
  return refusal({ error: "redo.unsupported" });
}

/**
 * show_day (REQ-030/AC-001, AC-002, AC-004 to AC-006, AC-009): all input is optional. `show` is totals (the default) or
 * entries; the day is `day_offset` (0 today, -1 yesterday) or a `weekday` name, never both, and today with neither. The
 * server works out the date: a weekday name is the most recent past day with that name, so on a Friday "friday" is 7
 * days ago (A-101). A day after today, both day inputs and an unknown weekday name are refused with a code and show
 * nothing. The tool only records the request on the message: it opens no write transaction, creates no day record and
 * writes no undo row. The server writes the lines after the commit (ADR-044/C-002), so what goes back to the model holds
 * no figure, date or product name. A day asked twice is shown once, with its entries if either call asked for them.
 */
function showDay(ctx: ToolContext, input: unknown): ToolResult {
  const given = input === undefined || input === null ? {} : input;
  if (!isRecord(given) || Object.keys(given).some((key) => !SHOW_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  const show = given.show ?? "totals";
  const weekday = given.weekday;
  const offset = readOffset(given);
  if ((show !== "totals" && show !== "entries") || offset === undefined) return refusal({ error: "tool.input_invalid" });
  if (weekday !== undefined && typeof weekday !== "string") return refusal({ error: "tool.input_invalid" });
  if (weekday !== undefined && given.day_offset !== undefined) return refusal({ error: "day.inputs_conflict" });
  let shift = offset;
  if (typeof weekday === "string") {
    const named = WEEKDAYS.findIndex((name) => name.toLowerCase() === weekday.trim().toLowerCase());
    if (named < 0) return refusal({ error: "weekday.unknown" });
    const today = new Date(`${ctx.tx.day}T00:00:00.000Z`).getUTCDay();
    shift = -(((today - named + 6) % 7) + 1);
  }
  const day = shiftDay(ctx.tx.day, shift);
  if (day > ctx.tx.day) return refusal({ error: "day.future" });
  const entries = show === "entries";
  const asked = ctx.tx.shownDays.find((item) => item.day === day);
  if (asked) asked.entries = asked.entries || entries;
  else ctx.tx.shownDays.push({ day, entries });
  return result({
    shown: entries ? "day_entries" : "day_totals",
    note: "The app shows it under your answer. Nothing was changed.",
  });
}

/**
 * log_dish: a saved dish by name becomes one product entry per dish line, as the log screen's dish prefill does (R-007,
 * REQ-026/AC-016). A name that matches no dish or more than one saves nothing. Dish names go back inside a data block.
 */
async function logDish(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).some((key) => !DISH_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  const meal: unknown = input.meal;
  const needle = typeof input.dish_name === "string" ? input.dish_name.trim().toLowerCase() : "";
  const offset = readOffset(input);
  if (!isMeal(meal) || needle === "" || offset === undefined) return refusal({ error: "tool.input_invalid" });
  if (changeDone(ctx)) return refusal({ error: "change.one_per_message" });
  const target = targetDay(ctx, offset);
  if ("refusal" in target) return target.refusal;
  const named = (await ctx.deps.dishes.listByState("selectable")).filter((record) =>
    record.dish.name.toLowerCase().includes(needle),
  );
  const exact = named.filter((record) => record.dish.name.toLowerCase() === needle);
  const found = exact.length > 0 ? exact : named;
  const only = found[0];
  if (!only) return refusal({ error: "dish.not_found" });
  if (found.length > 1) {
    const names = JSON.stringify(found.map((record) => record.dish.name)).replaceAll("<", "&lt;");
    return { content: `${JSON.stringify({ error: "dish.ambiguous" })}<data kind="dishes">${names}</data>`, isError: true };
  }
  try {
    const saved = await ctx.tx.addDish(ctx.deps, only.dish.id, meal, target.day);
    return result({ results: saved.map((entry, index) => ({ index, saved_entry_id: entry.id })) });
  } catch (error) {
    const stopped = dayFailure(ctx, error, target.day);
    if (stopped) return stopped;
    if (error instanceof DishPickRefused) return refusal({ error: "entry.invalid", reasons: error.reasons, lines: error.lines });
    throw new SaveFailedError("a save failed");
  }
}

/**
 * dinner_options (REQ-030/AC-007, AC-008, read only): what the model needs to choose a dinner. Per nutrient with a range,
 * how much today's logged food leaves to the minimum and to the maximum (never below 0), and every selectable product with
 * its per-100 g values and piece weight inside a delimited data block with every less-than sign escaped (ADR-044/C-006).
 */
async function dinnerOptions(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!hasNoInput(input)) return refusal({ error: "tool.input_invalid" });
  const base = await dinnerNutrients(ctx.deps, ctx.tx.day, [], await ctx.tx.loggedToday());
  if (!base.some(hasRange)) {
    note(ctx, NO_RANGES_NOTICE);
    return result({ left_today: [], no_ranges: true, note: "No target range is set. Suggest no dinner." });
  }
  const left = base.flatMap((n) =>
    n.minimum === null || n.maximum === null
      ? []
      : [
          {
            nutrient: n.nutrient,
            unit: n.unit,
            to_minimum: Math.max(0, n.minimum - n.total),
            to_maximum: Math.max(0, n.maximum - n.total),
          },
        ],
  );
  const products = (await ctx.deps.products.listByState("selectable")).map(({ product }) => ({
    id: product.id,
    name: product.name,
    calories: product.calories,
    protein: product.protein,
    fat: product.fat,
    piece_weight: product.piece_weight ?? null,
  }));
  const data = JSON.stringify(products).replaceAll("<", "&lt;");
  return { content: `${JSON.stringify({ left_today: left })}<data kind="products">${data}</data>`, isError: false };
}

/** The items of a suggest_dinner input when it fits the tool's schema, else undefined. */
function readDinnerItems(input: unknown): Array<Record<string, unknown>> | undefined {
  if (!isRecord(input) || Object.keys(input).length !== 1 || !Array.isArray(input.items)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const item of input.items as unknown[]) {
    if (!isRecord(item) || Object.keys(item).some((key) => !DINNER_ITEM_KEYS.includes(key))) return undefined;
    if (typeof item.product_id !== "string") return undefined;
    if (item.grams !== undefined && typeof item.grams !== "number") return undefined;
    if (item.pieces !== undefined && typeof item.pieces !== "number") return undefined;
    out.push(item);
  }
  return out;
}

/** The refusal reasons of one proposed item, by the rules log_entries uses (R-007); empty when the item is fine. */
async function dinnerItemReasons(ctx: ToolContext, item: Record<string, unknown>): Promise<string[]> {
  const reasons: string[] = [];
  const amount = readAmount(item);
  if (typeof amount === "string") reasons.push(amount);
  const found = await ctx.deps.products.get(item.product_id as string);
  if (!found) reasons.push("product_not_found");
  else {
    if (!isSelectable(found.state)) reasons.push("product_not_selectable");
    if (typeof amount !== "string" && amount.pieces !== null && !((found.product.piece_weight ?? 0) > 0)) {
      reasons.push("piece_without_weight");
    }
  }
  return reasons;
}

/**
 * suggest_dinner (REQ-030/AC-007, AC-008): the model proposes products with amounts and the app checks them. Nothing is
 * saved and no write transaction opens. Every item is checked as log_entries checks it; a proposal with a refused item or
 * with no items is not kept. A checked proposal is valued as today's log plus the items through the one totals function,
 * kept when it is the closest so far, and answered per nutrient as below, inside or above its range and by how much. At
 * most MAX_DINNER_PROPOSALS are checked in a message. The server writes the answer's lines after the commit.
 */
async function suggestDinner(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const raw = readDinnerItems(input);
  if (!raw) return refusal({ error: "tool.input_invalid" });
  if (raw.length === 0) return refusal({ error: "dinner.no_items" });
  if (ctx.dinner.checked >= MAX_DINNER_PROPOSALS) return refusal({ error: "dinner.limit_reached" });
  const logged = await ctx.tx.loggedToday();
  if (!(await dinnerNutrients(ctx.deps, ctx.tx.day, [], logged)).some(hasRange)) {
    note(ctx, NO_RANGES_NOTICE);
    return refusal({ error: "dinner.no_ranges" });
  }
  const results: Array<{ index: number; reasons: string[] }> = [];
  for (const [index, item] of raw.entries()) {
    const reasons = await dinnerItemReasons(ctx, item);
    if (reasons.length > 0) results.push({ index, reasons });
  }
  if (results.length > 0) return refusal({ error: "entry.invalid", results });
  const items: DinnerItem[] = raw.map((item) => ({
    product_id: item.product_id as string,
    grams: typeof item.grams === "number" ? item.grams : null,
    pieces: typeof item.pieces === "number" ? item.pieces : null,
  }));
  const nutrients = await dinnerNutrients(ctx.deps, ctx.tx.day, items, logged);
  ctx.dinner.checked += 1;
  ctx.dinner.best = closerProposal(ctx.dinner.best, { items, nutrients });
  const fits = nutrients.every((n) => distanceOutside(n) === 0);
  return result({
    fits,
    nutrients: nutrients.map((n) => ({
      nutrient: n.nutrient,
      unit: n.unit,
      status: n.status === "no_range" ? "no_range" : n.status === "yellow" ? "below" : n.status === "red" ? "above" : "inside",
      by: distanceOutside(n),
    })),
    proposals_left: MAX_DINNER_PROPOSALS - ctx.dinner.checked,
    note: "Nothing was saved. The app shows the closest dinner it checked under your answer.",
  });
}

function foundNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The saved values go back as a data block with no source and no link (REQ-031/AC-017, ADR-044/C-006). A product read from
 * a label photo says so (REQ-031/AC-002); one from a lookup says found_online.
 */
function savedBlock(saved: Product, from: "lookup" | "label" = "lookup"): ToolResult {
  const shown: Record<string, unknown> = {
    name: saved.name,
    shop: saved.shop,
    calories: saved.calories,
    protein: saved.protein,
    fat: saved.fat,
  };
  for (const key of OPTIONAL_NUTRIENTS) {
    if (saved[key] !== undefined) shown[key] = saved[key];
  }
  if (from === "label") shown.read_from_label_photo = true;
  else shown.found_online = true;
  const data = JSON.stringify(shown).replaceAll("<", "&lt;");
  return { content: `<data kind="saved_product">${data}</data>`, isError: false };
}

/**
 * add_product_from_lookup (ADR-047 option c, ADR-046/C-015 to C-017): the tool takes a name and a shop and no numbers.
 * It looks the product up through CMP-003 and saves nothing unless the name, the shop and calories, protein and fat are
 * known, plausible (R-031) and not a repeat (R-003). It saves in the message's transaction with no confirmation.
 * A message that undid a reply, or whose change was refused as ambiguous (ticket #462), adds nothing (REQ-027).
 */
async function addProductFromLookup(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).some((key) => !PRODUCT_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > MAX_LOOKUP_NAME) return refusal({ error: "tool.input_invalid" });
  if (input.shop !== undefined && typeof input.shop !== "string") return refusal({ error: "tool.input_invalid" });
  if (undoTried(ctx) || ctx.tx.changeAmbiguous) return refusal({ error: "change.one_per_message" });
  const shop = typeof input.shop === "string" ? input.shop.trim() : "";
  if (shop === "") return refusal({ error: "product.shop_missing" });
  if (await ctx.deps.products.findSelectable(name, shop)) return refusal({ error: "product.duplicate_name_shop" });

  // One attempt. A spend stop makes the next model call refuse, which ends the message as limit_reached.
  let found: LookupValues;
  try {
    if (!ctx.lookup) throw new Error("no lookup provider");
    found = await ctx.lookup.lookupProduct(name, ctx.runId);
  } catch {
    return refusal({ error: "lookup.unavailable" });
  }

  const values: Record<(typeof NUTRIENTS)[number], number | undefined> = {
    calories: foundNumber(found.calories),
    protein: foundNumber(found.protein),
    fat: foundNumber(found.fat),
  };
  const { calories, protein, fat } = values;
  if (calories === undefined || protein === undefined || fat === undefined) {
    return refusal({ error: "product.values_missing", missing: NUTRIENTS.filter((key) => values[key] === undefined) });
  }
  const over = NUTRIENTS.find((key) => (values[key] ?? 0) > LIMITS[key]);
  if (over) return refusal({ error: "product.implausible", field: over, value: values[over], limit: LIMITS[over] });

  const product: NewProduct = { name, shop, calories, protein, fat, source: "lookup" };
  for (const key of OPTIONAL_NUTRIENTS) {
    const value = foundNumber(found[key]);
    if (value !== undefined) product[key] = value;
  }
  try {
    return savedBlock(await ctx.tx.addProduct(product));
  } catch (error) {
    if (error instanceof DuplicateProductError) return refusal({ error: "product.duplicate_name_shop" });
    throw new SaveFailedError("a save failed");
  }
}

/**
 * add_product_from_label (ADR-055/C-002): the tool takes a shop and an optional name and no numbers. The values are the
 * ones read from this message's photo, held by the server. It saves nothing unless the name, the shop and calories,
 * protein and fat were read, are plausible (R-031, an exact limit is allowed) and are not a repeat (R-003), and saves in
 * the message's transaction with source label and no confirmation. Without a photo in the message it refuses.
 */
async function addProductFromLabel(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).some((key) => !PRODUCT_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  if (input.name !== undefined && typeof input.name !== "string") return refusal({ error: "tool.input_invalid" });
  if (input.shop !== undefined && typeof input.shop !== "string") return refusal({ error: "tool.input_invalid" });
  if (!ctx.labelRead) return refusal({ error: "label.no_photo" });
  if (undoTried(ctx) || ctx.tx.changeAmbiguous) return refusal({ error: "change.one_per_message" });
  const read = ctx.labelRead;
  const shop = typeof input.shop === "string" ? input.shop.trim() : "";
  if (shop === "") return refusal({ error: "product.shop_missing" });
  const typed = typeof input.name === "string" ? input.name.trim() : "";
  const name = typed !== "" ? typed : (read.name ?? "").trim();
  const values: Record<(typeof NUTRIENTS)[number], number | undefined> = {
    calories: foundNumber(read.calories),
    protein: foundNumber(read.protein),
    fat: foundNumber(read.fat),
  };
  const missing: string[] = [
    ...(name === "" ? ["name"] : []),
    ...NUTRIENTS.filter((key) => values[key] === undefined),
  ];
  const { calories, protein, fat } = values;
  if (missing.length > 0 || calories === undefined || protein === undefined || fat === undefined) {
    return refusal({ error: "product.values_missing", missing });
  }
  if (name.length > MAX_LOOKUP_NAME) return refusal({ error: "tool.input_invalid" });
  const over = NUTRIENTS.find((key) => (values[key] ?? 0) > LIMITS[key]);
  if (over) return refusal({ error: "product.implausible", field: over, value: values[over], limit: LIMITS[over] });
  if (await ctx.deps.products.findSelectable(name, shop)) return refusal({ error: "product.duplicate_name_shop" });

  const product: NewProduct = { name, shop, calories, protein, fat, source: "label" };
  const brand = (read.brand ?? "").trim();
  if (brand !== "") product.brand = brand;
  try {
    return savedBlock(await ctx.tx.addProduct(product), "label");
  } catch (error) {
    if (error instanceof DuplicateProductError) return refusal({ error: "product.duplicate_name_shop" });
    throw new SaveFailedError("a save failed");
  }
}

/** True when this message may not plan: it already logged, changed, undid or planned, or used its log session. */
const planBlocked = (ctx: ToolContext): boolean =>
  changeDone(ctx) || ctx.tx.savedIds.length > 0 || ctx.tx.entryDay !== undefined;

/**
 * The refusal of a day the plan tools may not plan, or undefined for today (R-013, ADR-044/C-003, REQ-028/AC-020, AC-026,
 * AC-037). The day window is checked before the closed state: an earlier day, closed or not, and a day after tomorrow
 * answer day_not_plannable (plan.day_out_of_range) and save nothing. Today and tomorrow are planned, tomorrow whether or
 * not today is closed (REQ-028/AC-023, AC-030).
 */
function planDayRefusal(ctx: ToolContext, offset: number): ToolResult | undefined {
  if (offset === 0 || offset === 1) return undefined;
  ctx.tx.planOutcome = "day_not_plannable";
  return refusal({ error: "plan.day_out_of_range", date: shiftDay(ctx.tx.day, offset) });
}

/** The items of a plan_today input when it fits the tool's schema, else undefined. */
function readPlanItems(input: unknown): Array<{ meal: Meal; body: Record<string, unknown> }> | undefined {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => key !== "items" && key !== "day_offset") ||
    !Array.isArray(input.items) ||
    input.items.length === 0
  ) {
    return undefined;
  }
  const out: Array<{ meal: Meal; body: Record<string, unknown> }> = [];
  for (const item of input.items as unknown[]) {
    if (!isRecord(item) || Object.keys(item).some((key) => !ENTRY_KEYS.includes(key))) return undefined;
    const meal: unknown = item.meal;
    if (!isMeal(meal) || typeof item.product_id !== "string") return undefined;
    if (item.grams !== undefined && typeof item.grams !== "number") return undefined;
    if (item.pieces !== undefined && typeof item.pieces !== "number") return undefined;
    out.push({ meal, body: item });
  }
  return out;
}

/** The server's per-nutrient answer to a checked plan: below, inside or above its range, and by how much. */
function nutrientAnswer(nutrients: readonly NutrientResult[]) {
  return nutrients.map((n) => ({
    nutrient: n.nutrient,
    unit: n.unit,
    status: n.status === "no_range" ? "no_range" : n.status === "yellow" ? "below" : n.status === "red" ? "above" : "inside",
    by: distanceOutside(n),
  }));
}

/**
 * plan_options (REQ-028/AC-017, AC-024, AC-025, read only): what the model needs to plan today. The meals with no logged
 * and no planned entry, how much the day so far (logged entries and the plans of unlogged meals) leaves to each range
 * minimum and maximum (never below 0), and every selectable product inside a delimited data block with every less-than
 * sign escaped (ADR-044/C-006). With no open meal nothing is left to plan.
 */
async function planOptions(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const given = hasNoInput(input) ? {} : input;
  if (!isRecord(given) || Object.keys(given).some((key) => key !== "day_offset")) {
    return refusal({ error: "tool.input_invalid" });
  }
  const offset = readOffset(given);
  if (offset === undefined) return refusal({ error: "tool.input_invalid" });
  const outOfWindow = planDayRefusal(ctx, offset);
  if (outOfWindow) return outOfWindow;
  if (planBlocked(ctx)) return refusal({ error: "change.one_per_message" });
  const day = shiftDay(ctx.tx.day, offset);
  const state = await readPlanState(ctx.deps, day);
  if (state.closed) {
    ctx.tx.planOutcome = "day_closed";
    return refusal({ error: "day.closed", date: day });
  }
  if (state.open.length === 0) {
    ctx.tx.planOutcome = "nothing_left_to_plan";
    return result({ open_meals: [], note: "Every meal of the day is logged or planned. Nothing is left to plan." });
  }
  const noFit = await noFitReason(ctx.deps, day, state);
  if (noFit) {
    ctx.tx.planOutcome = "no_plan_fits";
    ctx.tx.planReason = noFit;
    return result({
      open_meals: state.open,
      reason: noFit.reason,
      reason_nutrient: noFit.nutrient,
      suggestion: noFit.suggestion,
      note: "No plan can fit. Nothing can be planned.",
    });
  }
  const nutrients = (await resultOf(ctx.deps, day, state.base)).nutrients;
  const left = nutrients.flatMap((n) =>
    n.minimum === null || n.maximum === null
      ? []
      : [
          {
            nutrient: n.nutrient,
            unit: n.unit,
            to_minimum: Math.max(0, n.minimum - n.total),
            to_maximum: Math.max(0, n.maximum - n.total),
          },
        ],
  );
  const products = (await ctx.deps.products.listByState("selectable")).map(({ product }) => ({
    id: product.id,
    name: product.name,
    calories: product.calories,
    protein: product.protein,
    fat: product.fat,
    piece_weight: product.piece_weight ?? null,
    type: product.type ?? null,
  }));
  const data = JSON.stringify(products).replaceAll("<", "&lt;");
  // The Owner's planning notes go to the model as data, unchanged but for the escaped less-than sign (REQ-028/AC-015,
  // ADR-044/C-006). Empty notes send none.
  const notes = ctx.notes ? (await ctx.notes.read()).text : "";
  const notesBlock = notes === "" ? "" : `<data kind="planning_notes">${notes.replaceAll("<", "&lt;")}</data>`;
  // The memories go next to the notes as data, in a block of their own (REQ-032/AC-015, ADR-036/C-006, ADR-044/C-006).
  const memories = (await ctx.tx.listMemories()).map((memory) => memory.text);
  const memoriesBlock =
    memories.length === 0 ? "" : `<data kind="memories">${JSON.stringify(memories).replaceAll("<", "&lt;")}</data>`;
  return {
    content: `${JSON.stringify({ open_meals: state.open, left_today: left })}<data kind="products">${data}</data>${notesBlock}${memoriesBlock}`,
    isError: false,
  };
}

/**
 * plan_today (REQ-028/AC-017, AC-022, AC-024, AC-025, AC-031): the model proposes products with amounts for the open
 * meals and the app checks them. Open meals are read in the message's own plan transaction. With no open meal nothing is
 * saved (nothing_left_to_plan). A proposal is refused with its reasons when it names a meal that is not open, leaves an
 * open meal empty or holds a refused item. Otherwise the day's totals, with every logged entry, the plans kept and the
 * proposal, are compared with the ranges (R-012): inside every range the whole plan is saved, else nothing is saved
 * (no_plan_fits) and the model may try again, at most MAX_PLAN_PROPOSALS times. A closed today saves nothing.
 */
async function planToday(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const raw = readPlanItems(input);
  if (!raw) return refusal({ error: "tool.input_invalid" });
  const offset = readOffset(input as Record<string, unknown>);
  if (offset === undefined) return refusal({ error: "tool.input_invalid" });
  const outOfWindow = planDayRefusal(ctx, offset);
  if (outOfWindow) return outOfWindow;
  if (planBlocked(ctx)) return refusal({ error: "change.one_per_message" });
  if (ctx.tx.planChecked >= MAX_PLAN_PROPOSALS) return refusal({ error: "plan.limit_reached" });
  const day = shiftDay(ctx.tx.day, offset);
  let tx: PlanTx;
  try {
    tx = (await ctx.tx.planTx(day)).tx;
  } catch (error) {
    if (error instanceof DayClosedError) {
      ctx.tx.planOutcome = "day_closed";
      return refusal({ error: "day.closed", date: day });
    }
    if (error instanceof OneDayPerMessageError) return refusal({ error: "change.one_per_message" });
    throw new SaveFailedError("a save failed");
  }
  const state = await readPlanStateIn(tx);
  if (state.open.length === 0) {
    ctx.tx.planOutcome = "nothing_left_to_plan";
    return result({ open_meals: [], note: "Every meal of the day is logged or planned. Nothing was saved." });
  }
  // R-035: a logged total at or over a maximum saves no plan entry.
  const noFit = await noFitReason(ctx.deps, day, state);
  if (noFit) {
    ctx.tx.planOutcome = "no_plan_fits";
    ctx.tx.planReason = noFit;
    return refusal(
      noFit.reason === "maximum_already_reached"
        ? { error: "plan.maximum_reached", nutrients: [noFit.nutrient], reason: noFit.reason, reason_nutrient: noFit.nutrient }
        : { error: "plan.protein_minimum_not_reachable", reason: noFit.reason, suggestion: noFit.suggestion },
    );
  }
  const problems: Array<{ index?: number; meal?: string; reasons: string[] }> = [];
  for (const [index, entry] of raw.entries()) {
    const reasons = await dinnerItemReasons(ctx, entry.body);
    if (!state.open.includes(entry.meal)) reasons.push("meal_not_open");
    if (reasons.length > 0) problems.push({ index, reasons });
  }
  for (const meal of state.open) {
    if (!raw.some((entry) => entry.meal === meal)) problems.push({ meal, reasons: ["meal_missing"] });
  }
  if (problems.length > 0) return refusal({ error: "plan.invalid", results: problems });
  const proposed: StoredEntry[] = raw.map((entry, index) => ({
    id: `proposed-${index + 1}`,
    meal: entry.meal,
    position: index + 1,
    product_id: entry.body.product_id as string,
    dish_id: null,
    grams: typeof entry.body.grams === "number" ? entry.body.grams : null,
    pieces: typeof entry.body.pieces === "number" ? entry.body.pieces : null,
    from_dish_id: null,
  }));
  const nutrients = (await resultOf(ctx.deps, day, [...state.base, ...proposed])).nutrients;
  ctx.tx.planChecked += 1;
  const left = MAX_PLAN_PROPOSALS - ctx.tx.planChecked;
  if (!nutrients.every((n) => distanceOutside(n) === 0)) {
    // Neither case of noFitReason holds, and the proposal fits no range: the reason is no_plan_found (ADR-049/C-001).
    ctx.tx.planOutcome = "no_plan_fits";
    ctx.tx.planReason = NO_PLAN_FOUND;
    return refusal({ error: "plan.no_fit", nutrients: nutrientAnswer(nutrients), proposals_left: left });
  }
  const saved: Array<{ index: number; saved_entry_id: string }> = [];
  try {
    for (const [index, entry] of raw.entries()) {
      saved.push({ index, saved_entry_id: (await ctx.tx.addPlanEntry(ctx.deps, entry.body, entry.meal, day)).id });
    }
  } catch {
    // The proposal was checked, so a failure here is a save failure and the message saves nothing.
    throw new SaveFailedError("a save failed");
  }
  ctx.tx.planOutcome = undefined;
  ctx.tx.planReason = undefined;
  return result({ planned: saved, nutrients: nutrientAnswer(nutrients) });
}

const ADJUST_KEYS: readonly string[] = ["remove", "add", "check_only", "day_offset"];
const REMOVE_KEYS: readonly string[] = ["product_name", "meal"];

interface AdjustInput {
  offset: number;
  remove: Array<{ name: string; meal: Meal | undefined }>;
  add: Array<{ meal: Meal; body: Record<string, unknown> }>;
  checkOnly: boolean;
}

/** The input of adjust_plan when it fits the tool's schema, else undefined. At least one removal or one addition. */
function readAdjust(input: unknown): AdjustInput | undefined {
  if (!isRecord(input) || Object.keys(input).some((key) => !ADJUST_KEYS.includes(key))) return undefined;
  const offset = readOffset(input);
  if (offset === undefined) return undefined;
  if (input.check_only !== undefined && typeof input.check_only !== "boolean") return undefined;
  const remove: AdjustInput["remove"] = [];
  if (input.remove !== undefined) {
    if (!Array.isArray(input.remove)) return undefined;
    for (const item of input.remove as unknown[]) {
      if (!isRecord(item) || Object.keys(item).some((key) => !REMOVE_KEYS.includes(key))) return undefined;
      const name = typeof item.product_name === "string" ? item.product_name.trim() : "";
      if (name === "") return undefined;
      const meal: unknown = item.meal;
      if (meal !== undefined && !isMeal(meal)) return undefined;
      remove.push({ name, meal });
    }
  }
  const add: AdjustInput["add"] = [];
  if (input.add !== undefined) {
    if (!Array.isArray(input.add)) return undefined;
    for (const item of input.add as unknown[]) {
      if (!isRecord(item) || Object.keys(item).some((key) => !ENTRY_KEYS.includes(key))) return undefined;
      const meal: unknown = item.meal;
      if (!isMeal(meal) || typeof item.product_id !== "string") return undefined;
      if (item.grams !== undefined && typeof item.grams !== "number") return undefined;
      if (item.pieces !== undefined && typeof item.pieces !== "number") return undefined;
      add.push({ meal, body: item });
    }
  }
  if (remove.length === 0 && add.length === 0) return undefined;
  return { offset, remove, add, checkOnly: input.check_only === true };
}

/**
 * adjust_plan (REQ-028/AC-027, AC-029): takes planned entries out and puts planned entries in, for today or tomorrow. The
 * day window is checked before the closed state (ADR-044/C-003). Every removal must match exactly one planned entry, and
 * every addition is checked as plan_today checks it, before anything is written, so a refused call changes nothing. The
 * result is valued through the one totals function (ADR-044/C-002, R-012). Unlike plan_today, an adjustment that leaves a
 * range is still saved (Q-004); the answer says which nutrient is out and by how much. check_only values it and saves
 * nothing. Logged entries are never touched, and the planned entries of a meal with logged entries are not counted
 * (planState), so no addition goes there.
 */
async function adjustPlan(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const given = readAdjust(input);
  if (!given) return refusal({ error: "tool.input_invalid" });
  const outOfWindow = planDayRefusal(ctx, given.offset);
  if (outOfWindow) return outOfWindow;
  if (planBlocked(ctx)) return refusal({ error: "change.one_per_message" });
  if (ctx.tx.planChecked >= MAX_PLAN_PROPOSALS) return refusal({ error: "plan.limit_reached" });
  const day = shiftDay(ctx.tx.day, given.offset);
  let tx: PlanTx;
  try {
    tx = (await ctx.tx.planTx(day)).tx;
  } catch (error) {
    if (error instanceof DayClosedError) {
      ctx.tx.planOutcome = "day_closed";
      return refusal({ error: "day.closed", date: day });
    }
    if (error instanceof OneDayPerMessageError) return refusal({ error: "change.one_per_message" });
    throw new SaveFailedError("a save failed");
  }
  const logged: StoredEntry[] = [];
  const planned: StoredEntry[] = [];
  for (const meal of MEALS) {
    logged.push(...(await tx.list(meal, "log")));
    planned.push(...(await tx.list(meal, "plan")));
  }

  // Each removal names exactly one planned entry; the entries are found by product name, ignoring letter case.
  const removeIds: string[] = [];
  for (const wanted of given.remove) {
    const needle = wanted.name.toLowerCase();
    const matches: Array<{ entry: StoredEntry; name: string }> = [];
    for (const entry of planned) {
      if (entry.product_id === null || removeIds.includes(entry.id)) continue;
      if (wanted.meal !== undefined && entry.meal !== wanted.meal) continue;
      const found = await ctx.deps.products.get(entry.product_id);
      if (found?.product.name.toLowerCase().includes(needle)) matches.push({ entry, name: found.product.name });
    }
    const exact = matches.filter((match) => match.name.trim().toLowerCase() === needle);
    const chosen = exact.length > 0 ? exact : matches;
    const only = chosen[0];
    if (!only) return refusal({ error: "entry.no_match" });
    if (chosen.length > 1) {
      // A name cannot close the block: every less-than sign is escaped.
      const shown = JSON.stringify(chosen.map((match) => ({ meal: match.entry.meal, product: match.name }))).replaceAll("<", "&lt;");
      return { content: `${JSON.stringify({ error: "entry.ambiguous" })}<data kind="planned_entries">${shown}</data>`, isError: true };
    }
    removeIds.push(only.entry.id);
  }

  const loggedMeals = new Set(logged.map((entry) => entry.meal));
  const problems: Array<{ index: number; reasons: string[] }> = [];
  for (const [index, entry] of given.add.entries()) {
    const reasons = await dinnerItemReasons(ctx, entry.body);
    if (loggedMeals.has(entry.meal)) reasons.push("meal_logged");
    if (reasons.length > 0) problems.push({ index, reasons });
  }
  if (problems.length > 0) return refusal({ error: "plan.invalid", results: problems });

  const proposed: StoredEntry[] = given.add.map((entry, index) => ({
    id: `proposed-${index + 1}`,
    meal: entry.meal,
    position: index + 1,
    product_id: entry.body.product_id as string,
    dish_id: null,
    grams: typeof entry.body.grams === "number" ? entry.body.grams : null,
    pieces: typeof entry.body.pieces === "number" ? entry.body.pieces : null,
    from_dish_id: null,
  }));
  const after = planState(logged, [...planned.filter((entry) => !removeIds.includes(entry.id)), ...proposed]);
  const nutrients = (await resultOf(ctx.deps, day, after.base)).nutrients;
  ctx.tx.planChecked += 1;
  const inside = nutrients.every((n) => distanceOutside(n) === 0);
  if (given.checkOnly) {
    return result({ saved: false, fits: inside, nutrients: nutrientAnswer(nutrients), proposals_left: MAX_PLAN_PROPOSALS - ctx.tx.planChecked });
  }

  const saved: Array<{ index: number; saved_entry_id: string }> = [];
  try {
    for (const id of removeIds) {
      const entry = planned.find((item) => item.id === id);
      if (entry && (await tx.remove(id))) ctx.tx.recordRemoved(day, entry);
    }
    for (const [index, entry] of given.add.entries()) {
      saved.push({ index, saved_entry_id: (await ctx.tx.addPlanEntry(ctx.deps, entry.body, entry.meal, day, ctx.tx.adjustedIds)).id });
    }
  } catch {
    // The call was checked, so a failure here is a save failure and the message saves nothing.
    throw new SaveFailedError("a save failed");
  }
  const outcome = inside ? "adjusted" : "adjusted_out_of_range";
  ctx.tx.adjustOutcome = outcome;
  ctx.tx.planOutcome = undefined;
  ctx.tx.planReason = undefined;
  return result({ outcome, removed: removeIds.length, saved, nutrients: nutrientAnswer(nutrients) });
}

/**
 * save_memory (REQ-032/AC-001, ADR-036/C-003): keeps a lasting fact the Owner stated as a memory of origin stated. It
 * saves at once in the message's transaction, with no confirmation. The server adds the 'Remembered:' line and sets
 * memory_outcome from the saved memory, never from the model's words (ADR-050/C-004). A blank or too long text, or any
 * other input, saves nothing. A message changes at most one memory: a later change is refused (R-038, ADR-057/C-001).
 */
async function saveMemory(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.text !== "string") {
    return refusal({ error: "tool.input_invalid" });
  }
  const text = input.text.trim();
  if (text === "" || memoryTextLength(text) > MAX_MEMORY_TEXT) return refusal({ error: "tool.input_invalid" });
  // The slot check runs before the conflict guard and the limit check (ADR-057/C-003).
  if (slotTaken(ctx)) return oneChangeRefused(ctx, text);
  // A message that asked which memory to keep saves nothing until the Owner answers (REQ-032/AC-005, ADR-036/C-005).
  if (ctx.tx.askedMemoryIds !== undefined || ctx.tx.askedNote || ctx.tx.noteAnswer !== undefined) {
    return refusal({ error: "memory.conflict_pending" });
  }
  // A stated fact is kept over a noticed pattern saved earlier in this message: that save is undone (ADR-057/C-002).
  const dropped = await ctx.tx.dropNoticedSave();
  try {
    const saved = await ctx.tx.saveMemory(text);
    return result({ saved_memory_id: saved.id, ...(dropped ? { noticed_pattern_dropped: true } : {}) });
  } catch (error) {
    return limitRefusal(ctx, error);
  }
}

/**
 * True when this message already made its one memory change and it is not a noticed save that a stated change may displace
 * (R-038, ADR-057/C-001, C-002).
 */
function slotTaken(ctx: ToolContext): boolean {
  return ctx.tx.memoryChanged() && !ctx.tx.holdsNoticedSave();
}

/**
 * The refusal of a second memory change in one message (R-038, ADR-057/C-001): nothing is written, no question is asked
 * and none is left pending, and the reply records memory_refusal (ADR-058/C-002). The tool result carries the text of the
 * refused fact, as data, so the model can name it. The message still commits with the kept change.
 */
function oneChangeRefused(ctx: ToolContext, refusedText?: string): ToolResult {
  ctx.tx.memoryRefusal = "one_change_per_message";
  const body = JSON.stringify({ error: "memory.one_change_refused", reason: "change.one_per_message" });
  if (refusedText === undefined) return { content: body, isError: true };
  // A refused fact cannot close the block: every less-than sign is escaped (ADR-044/C-006).
  return { content: `${body}<data kind="refused_fact">${JSON.stringify(refusedText).replaceAll("<", "&lt;")}</data>`, isError: true };
}

/** True once this message saved or replaced a memory: a message writes at most one memory. */
function memoryWritten(ctx: ToolContext): boolean {
  return ctx.tx.savedMemories.length > 0 || ctx.tx.replacedMemories.length > 0;
}

/** The refusal of a save at the limit of 100: nothing is saved and the reply asks which to drop (ADR-036/C-002). */
function limitRefusal(ctx: ToolContext, error: unknown): ToolResult {
  if (!(error instanceof MemoryLimitError)) throw new SaveFailedError("a save failed");
  ctx.tx.askLimit();
  return refusal({ error: "memory.limit_reached" });
}

/**
 * save_noticed_memory (REQ-032/AC-003, AC-004, ADR-036/C-004): keeps a pattern the server counted on at least 3 separate
 * days. It accepts only the id of a candidate offered with this message; any other id saves nothing and is an error to
 * the model. The text saved is the candidate's, never the model's, and the server adds the 'Noticed:' line.
 */
async function saveNoticedMemory(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.candidate_id !== "string") {
    return refusal({ error: "tool.input_invalid" });
  }
  const id = input.candidate_id;
  const candidate = (ctx.noticed ?? []).find((item) => item.id === id);
  if (!candidate) return refusal({ error: "memory.candidate_unknown" });
  // A dismissed pattern saves nothing, even if it was offered before it was dismissed (ADR-056/C-003, R-037).
  if ((await ctx.tx.dismissedPatterns()).includes(candidate.id)) return refusal({ error: "memory.candidate_dismissed" });
  if (ctx.tx.askedMemoryIds !== undefined || ctx.tx.askedNote || ctx.tx.noteAnswer !== undefined) {
    return refusal({ error: "memory.conflict_pending" });
  }
  if (ctx.tx.savedMemories.some((memory) => memory.text === candidate.text)) return refusal({ error: "memory.already_saved" });
  // A noticed pattern that meets another change of this message is dropped with no refusal, and the Owner stated nothing
  // that was lost (ADR-057/C-002, A-178). It records no memory_refusal and may be offered in a later message.
  if (ctx.tx.memoryChanged()) return refusal({ error: "memory.noticed_dropped" });
  try {
    const saved = await ctx.tx.saveMemory(candidate.text, "noticed", candidate.id);
    return result({ saved_memory_id: saved.id });
  } catch (error) {
    return limitRefusal(ctx, error);
  }
}

/** list_memories (REQ-032/AC-005): reads the memories with their ids, as data, so a contradiction can name them. Writes nothing. */
async function listMemories(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!hasNoInput(input)) return refusal({ error: "tool.input_invalid" });
  const memories = (await ctx.tx.listMemories()).map((memory) => ({ id: memory.id, text: memory.text }));
  // The planning notes come next to the memories as data, so a fact that contradicts a note can be found (REQ-032/AC-007).
  const notes = ctx.notes ? (await ctx.notes.read()).text : "";
  const notesBlock = notes === "" ? "" : `<data kind="planning_notes">${notes.replaceAll("<", "&lt;")}</data>`;
  return {
    content: `<data kind="memories">${JSON.stringify(memories).replaceAll("<", "&lt;")}</data>${notesBlock}`,
    isError: false,
  };
}

/**
 * ask_conflict (REQ-032/AC-005, ADR-036/C-005): the new fact contradicts the named memories, so the message ends with a
 * question about which to keep. It records the pending conflict on this reply and saves or changes no memory; the server
 * sets memory_outcome and asked_memory_ids from it (ADR-050/C-004). Unknown ids or a message that already saved a memory
 * are refused.
 */
async function askConflict(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (isRecord(input) && Object.keys(input).length === 1 && input.planning_note === true) return askNoteConflict(ctx);
  if (!isRecord(input) || Object.keys(input).length !== 1 || !Array.isArray(input.memory_ids)) {
    return refusal({ error: "tool.input_invalid" });
  }
  const ids = input.memory_ids as unknown[];
  if (ids.length === 0 || ids.some((id) => typeof id !== "string")) return refusal({ error: "tool.input_invalid" });
  const named = [...new Set(ids as string[])];
  if (slotTaken(ctx)) return oneChangeRefused(ctx);
  if (ctx.tx.askedMemoryIds !== undefined || ctx.tx.askedNote) return refusal({ error: "memory.conflict_pending" });
  const known = new Set((await ctx.tx.listMemories()).map((memory) => memory.id));
  if (named.some((id) => !known.has(id))) return refusal({ error: "memory.not_found" });
  await ctx.tx.dropNoticedSave();
  ctx.tx.askConflict(named);
  return result({ asked: true });
}

/**
 * ask_conflict with planning_note (REQ-032/AC-007, ADR-036/C-005): the new fact contradicts the Owner's planning note, so
 * the message ends with a question about which to keep. It records the pending question on this reply and saves nothing;
 * no tool ever writes the note. The server sets memory_outcome from it (ADR-050/C-004).
 */
async function askNoteConflict(ctx: ToolContext): Promise<ToolResult> {
  if (slotTaken(ctx)) return oneChangeRefused(ctx);
  if (ctx.tx.askedNote || ctx.tx.askedMemoryIds !== undefined) return refusal({ error: "memory.conflict_pending" });
  if (ctx.tx.noteAnswer !== undefined) return refusal({ error: "tool.input_invalid" });
  const notes = ctx.notes ? (await ctx.notes.read()).text : "";
  if (notes.trim() === "") return refusal({ error: "note.empty" });
  await ctx.tx.dropNoticedSave();
  ctx.tx.askNoteConflict();
  return result({ asked: true });
}

/**
 * answer_note_conflict (REQ-032/AC-016, AC-018, ADR-036/C-005): the Owner answered the newest reply's question about a
 * planning note. Either answer saves no memory and never changes the note. keep new_fact: the reply tells the Owner to
 * change the note on the notes screen; keep note: nothing more. The server sets memory_outcome and the reply's words from
 * the recorded answer (ADR-050/C-004).
 */
async function answerNoteConflict(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || (input.keep !== "new_fact" && input.keep !== "note")) {
    return refusal({ error: "tool.input_invalid" });
  }
  if (
    ctx.tx.askedNote ||
    ctx.tx.askedMemoryIds !== undefined ||
    ctx.tx.askedLimit ||
    ctx.tx.noteAnswer !== undefined ||
    ctx.tx.savedMemories.length > 0 ||
    ctx.tx.replacedMemories.length > 0 ||
    ctx.tx.forgotten.length > 0
  ) {
    return refusal({ error: "memory.conflict_pending" });
  }
  if (!(await ctx.tx.pendingNoteConflict())) return refusal({ error: "memory.conflict_pending" });
  ctx.tx.noteAnswer = input.keep === "new_fact" ? "change_advised" : "kept";
  return result({ answered: input.keep });
}

/**
 * replace_memory (REQ-032/AC-006, ADR-036/C-003, C-005): saves the new memory and deletes the old one in one transaction.
 * It is allowed only for a memory that the newest reply of today asked about, so the Owner has answered keep the new one.
 * The server's reply line and memory_outcome come from the result, never from the model's words (ADR-050/C-004).
 */
async function replaceMemory(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 2 ||
    typeof input.text !== "string" ||
    typeof input.old_memory_id !== "string"
  ) {
    return refusal({ error: "tool.input_invalid" });
  }
  const text = input.text.trim();
  if (text === "" || memoryTextLength(text) > MAX_MEMORY_TEXT) return refusal({ error: "tool.input_invalid" });
  if (slotTaken(ctx)) return oneChangeRefused(ctx, text);
  if (ctx.tx.askedMemoryIds !== undefined || ctx.tx.askedNote || ctx.tx.noteAnswer !== undefined || ctx.tx.askedLimit) {
    return refusal({ error: "memory.conflict_pending" });
  }
  try {
    // Allowed for a memory the newest reply asked about, or for any memory once it asked which to drop at the limit
    // (REQ-032/AC-008, ADR-036/C-002, C-005).
    const allowed = (await ctx.tx.pendingConflict()).includes(input.old_memory_id) || (await ctx.tx.pendingLimit());
    if (!allowed) return refusal({ error: "memory.conflict_pending" });
    const heldNoticed = ctx.tx.holdsNoticedSave();
    const done = await ctx.tx.replaceMemory(text, input.old_memory_id);
    if (!done) return refusal({ error: "memory.not_found" });
    const dropped = heldNoticed && (await ctx.tx.dropNoticedSave(true));
    return result({
      saved_memory_id: done.saved.id,
      removed_memory_id: done.old.id,
      ...(dropped ? { noticed_pattern_dropped: true } : {}),
    });
  } catch {
    throw new SaveFailedError("a save failed");
  }
}

/**
 * forget_memory (REQ-032/AC-013, AC-014, ADR-036/C-003): no input. The server deletes the memory the newest reply of today's
 * conversation saved; the model never names a memory. With none to forget it deletes nothing and the reply says so.
 */
async function forgetMemory(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!hasNoInput(input)) return refusal({ error: "tool.input_invalid" });
  if (slotTaken(ctx)) return oneChangeRefused(ctx);
  if (ctx.tx.askedMemoryIds !== undefined || ctx.tx.askedNote || ctx.tx.noteAnswer !== undefined || ctx.tx.askedLimit) {
    return refusal({ error: "change.one_per_message" });
  }
  try {
    const heldNoticed = ctx.tx.holdsNoticedSave();
    const gone = await ctx.tx.forgetMemory();
    if (gone) {
      const dropped = heldNoticed && (await ctx.tx.dropNoticedSave(true));
      return result({ removed_memory_id: gone.id, ...(dropped ? { noticed_pattern_dropped: true } : {}) });
    }
  } catch {
    throw new SaveFailedError("a save failed");
  }
  // The newest reply only used memories that still exist: nothing is deleted and the server names them (REQ-032/AC-019).
  if (ctx.tx.onlyUsed.length > 0) return refusal({ error: "memory.only_used" });
  ctx.tx.nothingToForget = true;
  return refusal({ error: "memory.nothing_to_forget" });
}

/**
 * report_used_memories (ADR-053/C-001, REQ-032/AC-019): the model reports the ids of the memories that shaped this reply.
 * The server accepts only ids of memories that exist, drops any memory the same reply saves, replaces or forgets when it
 * stores the reply, and records the rest with the reply. Any unknown id is a tool error and nothing is recorded. It
 * changes no data, so it records no undo record. It is refused in the message that answers 'forget that'.
 */
async function reportUsedMemories(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || !Array.isArray(input.memory_ids)) {
    return refusal({ error: "tool.input_invalid" });
  }
  const ids = input.memory_ids as unknown[];
  if (ids.length === 0 || ids.some((id) => typeof id !== "string" || id === "")) return refusal({ error: "tool.input_invalid" });
  if (ctx.tx.forgotten.length > 0 || ctx.tx.nothingToForget || ctx.tx.onlyUsed.length > 0) {
    return refusal({ error: "change.one_per_message" });
  }
  let checked: { unknown: string[] };
  try {
    checked = await ctx.tx.reportUsedMemories([...new Set(ids as string[])]);
  } catch {
    throw new SaveFailedError("a save failed");
  }
  if (checked.unknown.length > 0) return refusal({ error: "memory.not_found" });
  return result({ reported: true });
}

/** Runs one tool by its fixed name. An unknown name or an input that does not fit the schema is an error result. */
export async function runTool(ctx: ToolContext, name: unknown, input: unknown): Promise<ToolResult> {
  if (name === "find_products") return findProducts(ctx, input);
  if (name === "log_entries") return logEntries(ctx, input);
  if (name === "log_dish") return logDish(ctx, input);
  if (name === "change_entry") return changeEntry(ctx, input);
  if (name === "undo_last") return undoLast(ctx, input);
  if (name === "redo_last") return redoLast(ctx, input);
  if (name === "show_day") return showDay(ctx, input);
  if (name === "dinner_options") return dinnerOptions(ctx, input);
  if (name === "suggest_dinner") return suggestDinner(ctx, input);
  if (name === "plan_options") return planOptions(ctx, input);
  if (name === "plan_today") return planToday(ctx, input);
  if (name === "adjust_plan") return adjustPlan(ctx, input);
  if (name === "add_product_from_lookup") return addProductFromLookup(ctx, input);
  if (name === "add_product_from_label") return addProductFromLabel(ctx, input);
  if (name === "save_memory") return saveMemory(ctx, input);
  if (name === "save_noticed_memory") return saveNoticedMemory(ctx, input);
  if (name === "list_memories") return listMemories(ctx, input);
  if (name === "ask_conflict") return askConflict(ctx, input);
  if (name === "answer_note_conflict") return answerNoteConflict(ctx, input);
  if (name === "replace_memory") return replaceMemory(ctx, input);
  if (name === "forget_memory") return forgetMemory(ctx, input);
  if (name === "report_used_memories") return reportUsedMemories(ctx, input);
  return refusal({ error: "tool.unknown" });
}
