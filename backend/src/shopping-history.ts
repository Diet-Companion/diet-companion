import type { DishStore } from "./dish-store.js";
import { nextDay } from "./plan.js";
import type { PlanStore } from "./plan-store.js";
import { isSelectable, type ProductStore } from "./products.js";
import type { HistoryRow, SuggestionProduct, WeekWindow } from "./shopping-suggestion.js";

/** What the history query reads (CMP-002 only, ADR-003/C-002). */
export interface HistoryDeps {
  plans: PlanStore;
  products: ProductStore;
  dishes: DishStore;
}

/** The history part of the input of suggestShoppingEntries (ADR-028/C-003). */
export interface History {
  rows: HistoryRow[];
  products: Map<string, SuggestionProduct>;
  weeksWithLog: number;
}

const WEEKS = 4;
const DAYS_PER_WEEK = 7;

/**
 * The log of the 4 Saturday-to-Friday weeks of the window, by the day column (ADR-028/C-002). Only log rows are read, never
 * day plans (REQ-018/AC-017). One row per log line: a whole-dish row becomes the lines of the exact dish id (REQ-018/AC-037);
 * grams are as logged, or pieces times the exact product's piece weight. `selectable` is the ADR-010/C-003 predicate.
 * A week counts when any of its days has a log row of any product or dish (A-067).
 */
export async function readHistory(deps: HistoryDeps, window: WeekWindow): Promise<History> {
  const rows: HistoryRow[] = [];
  const facts = new Map<string, SuggestionProduct>();
  const known = async (productId: string): Promise<SuggestionProduct | undefined> => {
    const cached = facts.get(productId);
    if (cached) return cached;
    const found = await deps.products.get(productId);
    if (!found) return undefined;
    const fact: SuggestionProduct = {
      selectable: isSelectable(found.state),
      proteinPer100g: found.product.protein,
      pieceWeightGrams: found.product.piece_weight ?? null,
    };
    facts.set(productId, fact);
    return fact;
  };
  const gramsOf = (fact: SuggestionProduct, grams: number | null, pieces: number | null): number =>
    grams ?? (pieces ?? 0) * (fact.pieceWeightGrams ?? 0);

  let weeksWithLog = 0;
  let day = window.historyFrom;
  for (let week = 0; week < WEEKS; week++) {
    let anyRow = false;
    for (let offset = 0; offset < DAYS_PER_WEEK; offset++) {
      const read = await deps.plans.read(day, "log");
      if (read.entries.length > 0) anyRow = true;
      for (const entry of read.entries) {
        if (entry.product_id !== null) {
          const fact = await known(entry.product_id);
          if (fact) rows.push({ meal: entry.meal, productId: entry.product_id, grams: gramsOf(fact, entry.grams, entry.pieces) });
        } else if (entry.dish_id !== null) {
          const dish = await deps.dishes.get(entry.dish_id);
          if (!dish) continue;
          for (const line of [...dish.dish.lines].sort((a, b) => a.position - b.position)) {
            const fact = await known(line.product_id);
            if (fact) rows.push({ meal: entry.meal, productId: line.product_id, grams: gramsOf(fact, line.grams, line.pieces) });
          }
        }
      }
      day = nextDay(day);
    }
    if (anyRow) weeksWithLog++;
  }
  return { rows, products: facts, weeksWithLog };
}
