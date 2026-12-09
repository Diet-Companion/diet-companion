import { MEALS, type Meal } from "./plan-store.js";
import type { ShareSet } from "./balance-store.js";
import { roundTotal } from "./totals.js";

/** One history log line, already expanded: a whole-dish row is its lines of the exact dish id (ADR-028/C-003, REQ-018/AC-037). */
export interface HistoryRow {
  meal: Meal;
  productId: string;
  /** Grams as logged, or pieces times the exact product's piece weight (ADR-028/C-003). */
  grams: number;
}

/** The facts of a product the suggestion needs. */
export interface SuggestionProduct {
  /** True when the ADR-010/C-003 predicate selects it. Rows of other products never reach the list or the scaling (R-022). */
  selectable: boolean;
  proteinPer100g: number;
  /** Average piece weight in grams, or null when not counted by the piece (R-003). */
  pieceWeightGrams: number | null;
}

export interface SuggestionInput {
  rows: readonly HistoryRow[];
  /** Facts by product id. A row whose product is missing here is left out. */
  products: ReadonlyMap<string, SuggestionProduct>;
  /** Window weeks with any log row, of any product or meal (A-067, R-018). */
  weeksWithLog: number;
  /** Midpoint of the daily protein range in force, or null when none is in force (A-068). */
  dailyProteinMidpoint: number | null;
  /** The saved protein shares, or null when no protein balance is saved (R-020). */
  proteinShares: ShareSet | null;
}

export interface SuggestedEntry {
  productId: string;
  /** Whole grams. For a piece-counted product, pieces times the piece weight. */
  grams: number;
  /** Whole pieces for a piece-counted product, else null. */
  pieces: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SATURDAY = 6;

function parseDay(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface WeekWindow {
  startsOn: string;
  endsOn: string;
  historyFrom: string;
  historyTo: string;
}

/**
 * ADR-028/C-002, A-062: the week starts on the most recent Saturday on or before today and ends on the Friday 6 days
 * later. The history window is the 4 Saturday-to-Friday weeks before it, so it ends on the Friday before the week and
 * a log row of the planning day is outside it (REQ-018/AC-028). Days are Owner-zone dates (YYYY-MM-DD).
 */
export function weekWindow(today: string): WeekWindow {
  const todayMs = parseDay(today);
  const back = (new Date(todayMs).getUTCDay() - SATURDAY + 7) % 7;
  const start = todayMs - back * DAY_MS;
  return {
    startsOn: formatDay(start),
    endsOn: formatDay(start + 6 * DAY_MS),
    historyFrom: formatDay(start - 28 * DAY_MS),
    historyTo: formatDay(start - DAY_MS),
  };
}

/**
 * The suggested list (R-016, R-018 to R-023, ADR-028/C-004). Pure: no database, no clock.
 * Per meal, each product's average weekly grams is scaled by one factor so the meal's protein equals the midpoint of its
 * weekly target (7 x daily midpoint x share). A product's unrounded grams are summed over its meals, then rounded once;
 * a piece-counted product then goes up to whole pieces (A-066).
 */
export function suggestShoppingEntries(input: SuggestionInput): SuggestedEntry[] {
  if (input.weeksWithLog <= 0) return [];

  const perMeal = new Map<Meal, Map<string, number>>();
  for (const row of input.rows) {
    const product = input.products.get(row.productId);
    if (!product || !product.selectable) continue;
    if (!(row.grams > 0)) continue;
    const products = perMeal.get(row.meal) ?? new Map<string, number>();
    products.set(row.productId, (products.get(row.productId) ?? 0) + row.grams);
    perMeal.set(row.meal, products);
  }

  const totals = new Map<string, number>();
  for (const meal of MEALS) {
    const logged = perMeal.get(meal);
    if (!logged) continue;
    const averages = new Map<string, number>();
    let historyProtein = 0;
    for (const [productId, grams] of logged) {
      const average = grams / input.weeksWithLog;
      averages.set(productId, average);
      historyProtein += (average * (input.products.get(productId)?.proteinPer100g ?? 0)) / 100;
    }
    let factor = 1;
    const share = input.proteinShares ? input.proteinShares[meal] : 0;
    if (input.dailyProteinMidpoint !== null && share > 0 && historyProtein > 0) {
      factor = (7 * input.dailyProteinMidpoint * (share / 100)) / historyProtein;
    }
    for (const [productId, average] of averages) {
      totals.set(productId, (totals.get(productId) ?? 0) + average * factor);
    }
  }

  const entries: SuggestedEntry[] = [];
  for (const [productId, unrounded] of totals) {
    const grams = roundTotal(unrounded);
    if (grams <= 0) continue;
    const pieceWeight = input.products.get(productId)?.pieceWeightGrams ?? null;
    if (pieceWeight !== null && pieceWeight > 0) {
      const pieces = Math.ceil(Number((grams / pieceWeight).toFixed(6)));
      entries.push({ productId, grams: pieces * pieceWeight, pieces });
    } else {
      entries.push({ productId, grams, pieces: null });
    }
  }
  return entries;
}
