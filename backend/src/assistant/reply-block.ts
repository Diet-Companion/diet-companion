import type { PlanRouteDeps } from "../plan.js";
import type { Meal, StoredEntry } from "../plan-store.js";
import { buildSheetParts, entryValues, roundTotal, type DayResult, type NutrientResult } from "../totals.js";

const MEAL_NAMES: Record<Meal, string> = {
  breakfast: "Breakfast",
  brunch: "Brunch",
  lunch: "Lunch",
  afternoon_snack: "Afternoon snack",
  dinner: "Dinner",
};

const NUTRIENT_NAMES: Record<NutrientResult["nutrient"], string> = { calories: "Calories", protein: "Protein", fat: "Fat" };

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

/** The day's totals as the reply's totals field holds them (IF-001@2.3.0 AssistantReply), from the one totals function. */
export async function dayTotals(deps: PlanRouteDeps, day: string): Promise<DayResult> {
  const log = await deps.plans.read(day, "log");
  return (await buildSheetParts(deps, day, log.entries, log.closed)).result;
}

/**
 * The server's answer to "how does the day stand" (REQ-030/AC-001, AC-002, AC-009): the figures come from the one totals
 * function, so a closed day shows the ranges stored when it was closed (R-013). Read only; written after the commit.
 */
export async function showDayBlock(deps: PlanRouteDeps, day: string): Promise<string> {
  const result = await dayTotals(deps, day);
  return [`How ${day} stands against the targets:`, ...result.nutrients.map(distanceLine)].join("\n");
}
