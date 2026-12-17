import type { StoredEntry } from "../plan-store.js";
import type { NutrientResult } from "../totals.js";

/** The checked proposals one message may make; after that suggest_dinner refuses and the model answers (REQ-030/AC-007). */
export const MAX_DINNER_PROPOSALS = 5;

/** One item of a proposed dinner: a product and an amount in whole grams or whole pieces, as log_entries takes them. */
export interface DinnerItem {
  product_id: string;
  grams: number | null;
  pieces: number | null;
}

/** A proposal the app checked: its items and the day's nutrients with the dinner added, as the day sheet compares them. */
export interface DinnerProposal {
  items: DinnerItem[];
  nutrients: NutrientResult[];
}

/** What one message keeps of its suggestions: how many were checked, and the closest one so far. */
export interface DinnerState {
  checked: number;
  best: DinnerProposal | undefined;
}

export const newDinnerState = (): DinnerState => ({ checked: 0, best: undefined });

/** How far a nutrient is outside its range: the distance to the crossed limit, or 0 inside or with no range. */
export function distanceOutside(n: NutrientResult): number {
  if (n.minimum === null || n.maximum === null) return 0;
  if (n.total < n.minimum) return n.minimum - n.total;
  if (n.total > n.maximum) return n.total - n.maximum;
  return 0;
}

/**
 * How far a proposal is from the ranges (REQ-030/AC-007): the sum, over the nutrients outside their range, of the
 * distance to the crossed limit divided by that limit; when the limit is 0 the distance itself. A nutrient with no
 * range is not counted. 0 means inside every range that is set.
 */
export function proposalDistance(nutrients: readonly NutrientResult[]): number {
  let sum = 0;
  for (const n of nutrients) {
    const distance = distanceOutside(n);
    if (distance === 0) continue;
    const limit = n.total < (n.minimum ?? 0) ? n.minimum : n.maximum;
    sum += limit ? distance / limit : distance;
  }
  return sum;
}

/** The proposal to keep: the new one only when it is strictly closer, so the earlier one wins a tie. */
export function closerProposal(kept: DinnerProposal | undefined, next: DinnerProposal): DinnerProposal {
  if (!kept) return next;
  return proposalDistance(next.nutrients) < proposalDistance(kept.nutrients) ? next : kept;
}

/** The items as day entries of the dinner meal, so the one totals function can value them. They are never stored. */
export function dinnerEntries(items: readonly DinnerItem[]): StoredEntry[] {
  return items.map((item, index) => ({
    id: `suggested-${index + 1}`,
    meal: "dinner",
    position: index + 1,
    product_id: item.product_id,
    dish_id: null,
    grams: item.grams,
    pieces: item.pieces,
    from_dish_id: null,
  }));
}
