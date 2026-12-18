import type { PlanRouteDeps } from "../plan.js";
import type { Meal, StoredEntry } from "../plan-store.js";
import { dinnerEntries, type DinnerItem } from "./dinner.js";
import { readPlanState, resultOf } from "./plan-day.js";
import { buildSheetParts, entryValues, roundTotal, type DayResult, type NutrientResult } from "../totals.js";

const MEAL_NAMES: Record<Meal, string> = {
  breakfast: "Breakfast",
  brunch: "Brunch",
  lunch: "Lunch",
  afternoon_snack: "Afternoon snack",
  dinner: "Dinner",
};

const NUTRIENT_NAMES: Record<NutrientResult["nutrient"], string> = { calories: "Calories", protein: "Protein", fat: "Fat" };

/** The weekday names, Sunday first as Date.getUTCDay counts them (REQ-030/AC-004, A-101). */
export const WEEKDAYS: readonly string[] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The weekday name of a calendar date, worked out by the server. */
export function weekdayName(day: string): string {
  return WEEKDAYS[new Date(`${day}T00:00:00.000Z`).getUTCDay()] ?? "";
}

/** The amount as the Owner gave it: grams, or pieces with the weight the piece weight gives (REQ-026/AC-001, R-003). */
function amountText(entry: StoredEntry, weight: number): string {
  if (entry.pieces !== null) return `${entry.pieces} ${entry.pieces === 1 ? "piece" : "pieces"} (${weight} g)`;
  return `${entry.grams ?? 0} g`;
}

/** One line of a saved entry: meal, product, amount, kcal, protein and fat, from the one totals function (REQ-026/AC-002). */
async function entryLine(deps: PlanRouteDeps, entry: StoredEntry): Promise<string> {
  const found = entry.product_id === null ? undefined : await deps.products.get(entry.product_id);
  const name = found?.product.name ?? "Dish";
  const weight = entry.grams ?? (entry.pieces ?? 0) * (found?.product.piece_weight ?? 0);
  const values = await entryValues(deps, entry);
  const kcal = roundTotal(values.calories);
  const protein = roundTotal(values.protein);
  const fat = roundTotal(values.fat);
  return `${MEAL_NAMES[entry.meal]}: ${name}, ${amountText(entry, weight)}, ${kcal} kcal, ${protein} g protein, ${fat} g fat`;
}

/** One nutrient of the day against its range, with the excess as R-012 shows it. */
function totalLine(n: NutrientResult): string {
  const base = `${NUTRIENT_NAMES[n.nutrient]}: ${n.total} ${n.unit}`;
  if (n.minimum === null || n.maximum === null) return `${base}, no target range set`;
  const range = `${base}, target ${n.minimum} to ${n.maximum} ${n.unit}`;
  if (n.total < n.minimum) return `${range}, ${n.minimum - n.total} ${n.unit} below the minimum`;
  if (n.total > n.maximum) return `${range}, above the range, ${n.total - n.maximum} ${n.unit} over the maximum`;
  return `${range}, within the range`;
}

/**
 * One nutrient of the day as an answer to a question about how the day stands (REQ-030/AC-001, AC-002, A-100): the total,
 * the range, and the distance to the minimum and to the maximum (R-012). At the maximum the distance to it is 0.
 */
function distanceLine(n: NutrientResult): string {
  const base = `${NUTRIENT_NAMES[n.nutrient]}: ${n.total} ${n.unit}`;
  if (n.minimum === null || n.maximum === null) return `${base}, no target range set`;
  const range = `${base}, target ${n.minimum} to ${n.maximum} ${n.unit}`;
  if (n.total < n.minimum) {
    return `${range}, ${n.minimum - n.total} ${n.unit} to the minimum, ${n.maximum - n.total} ${n.unit} to the maximum`;
  }
  if (n.total > n.maximum) return `${range}, above the range, ${n.total - n.maximum} ${n.unit} over the maximum`;
  if (n.total === n.maximum) return `${range}, at the maximum, 0 ${n.unit} left to the maximum`;
  return `${range}, within the range, minimum reached, ${n.maximum - n.total} ${n.unit} to the maximum`;
}

/**
 * The server's part of the reply (REQ-026/AC-002): one line per entry this message saved or changed, then the day's totals
 * for calories, protein and fat against the ranges. Read after the commit and worked out from the stored entries, never
 * typed by the model.
 */
export async function savedEntriesBlock(deps: PlanRouteDeps, day: string, savedIds: readonly string[]): Promise<string> {
  const log = await deps.plans.read(day, "log");
  const lines: string[] = [];
  for (const id of savedIds) {
    const entry = log.entries.find((e) => e.id === id);
    if (entry) lines.push(await entryLine(deps, entry));
  }
  const parts = await buildSheetParts(deps, day, log.entries, log.closed);
  return [...lines, "", `Totals for ${day}:`, ...parts.result.nutrients.map(totalLine)].join("\n");
}

/**
 * The server's part of the reply of a planned day (REQ-028/AC-022): one line per plan entry this message saved, then the
 * day's totals against the ranges with every logged entry, the plans kept and the new plan counted (R-012). Read after
 * the commit from the stored entries, never typed by the model. `result` is the same totals as the reply's totals field.
 */
export async function plannedBlock(
  deps: PlanRouteDeps,
  day: string,
  plannedIds: readonly string[],
  title: string = `Planned for ${day}:`,
): Promise<{ text: string; result: DayResult }> {
  const plan = await deps.plans.read(day, "plan");
  const lines: string[] = [];
  for (const id of plannedIds) {
    const entry = plan.entries.find((e) => e.id === id);
    if (entry) lines.push(await entryLine(deps, entry));
  }
  const result = await resultOf(deps, day, (await readPlanState(deps, day)).base);
  const text = [title, ...lines, "", `Totals for ${day} with this plan:`, ...result.nutrients.map(totalLine)].join(
    "\n",
  );
  return { text, result };
}

/** The day's totals as the reply's totals field holds them (IF-001@2.3.0 AssistantReply), from the one totals function. */
export async function dayTotals(deps: PlanRouteDeps, day: string): Promise<DayResult> {
  const log = await deps.plans.read(day, "log");
  return (await buildSheetParts(deps, day, log.entries, log.closed)).result;
}

/**
 * Today's logged entries plus the proposed dinner, through the one totals function (REQ-030/AC-008, R-012). Nothing is
 * stored: the items are valued as entries of the dinner meal. A closed day shows the ranges stored when it was closed.
 */
export async function dinnerNutrients(
  deps: PlanRouteDeps,
  day: string,
  items: readonly DinnerItem[],
  logged?: readonly StoredEntry[],
): Promise<NutrientResult[]> {
  // `logged` is today's log as the message's open transaction sees it; an open transaction means an open day.
  const log = logged ? { entries: [...logged], closed: false } : await deps.plans.read(day, "log");
  const parts = await buildSheetParts(deps, day, [...log.entries, ...dinnerEntries(items)], log.closed);
  return parts.result.nutrients;
}

/** One nutrient outside its range, with the distance to the crossed limit; undefined when inside or with no range. */
function misfitLine(n: NutrientResult): string | undefined {
  if (n.minimum === null || n.maximum === null) return undefined;
  if (n.total < n.minimum) return `${NUTRIENT_NAMES[n.nutrient]}: ${n.minimum - n.total} ${n.unit} under the minimum`;
  if (n.total > n.maximum) return `${NUTRIENT_NAMES[n.nutrient]}: ${n.total - n.maximum} ${n.unit} over the maximum`;
  return undefined;
}

/**
 * The server's facts about a suggested dinner (REQ-030/AC-007, AC-008, ADR-044/C-002), worked out after the commit from
 * the kept proposal: one line per product under a heading that says nothing is saved, the day's totals with the dinner
 * against the ranges, and one line for each nutrient outside its range. Read only.
 */
export async function dinnerBlock(deps: PlanRouteDeps, day: string, items: readonly DinnerItem[]): Promise<string> {
  const lines: string[] = [];
  for (const entry of dinnerEntries(items)) lines.push(await entryLine(deps, entry));
  const nutrients = await dinnerNutrients(deps, day, items);
  const misfits = nutrients.flatMap((n) => misfitLine(n) ?? []);
  const parts = [
    "Suggested dinner (a suggestion, not saved):",
    ...lines,
    "",
    `Totals for ${day} with this dinner against the targets:`,
    ...nutrients.map(distanceLine),
  ];
  if (misfits.length > 0) parts.push("", "This dinner does not fit the targets:", ...misfits);
  return parts.join("\n");
}

/**
 * The server's answer to a question about a day (REQ-030/AC-001, AC-002, AC-004, AC-005, AC-006, AC-009): the figures come
 * from the one totals function, so a closed day shows the ranges stored when it was closed (R-013). Read only; written
 * after the commit. With `withEntries` it lists the day's entries by meal in day order, then the totals; a day with no
 * entries gets one line and no totals (A-101).
 */
export async function showDayBlock(deps: PlanRouteDeps, day: string, withEntries = false): Promise<string> {
  const log = await deps.plans.read(day, "log");
  const result = (await buildSheetParts(deps, day, log.entries, log.closed)).result;
  if (!withEntries) return [`How ${day} stands against the targets:`, ...result.nutrients.map(distanceLine)].join("\n");
  const title = `${weekdayName(day)} ${day}`;
  if (log.entries.length === 0) return `Nothing is logged for ${title}.`;
  const lines: string[] = [];
  for (const entry of log.entries) lines.push(await entryLine(deps, entry));
  return [`${title}:`, ...lines, "", `Totals for ${day} against the targets:`, ...result.nutrients.map(distanceLine)].join("\n");
}
