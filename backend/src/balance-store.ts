import { MEALS } from "./plan-store.js";

/** The nutrients that have a daily balance (IF-001@2.1.0 BalanceNutrient). */
export const BALANCE_NUTRIENTS = ["calories", "protein", "fat"] as const;
export type BalanceNutrient = (typeof BALANCE_NUTRIENTS)[number];

export function isBalanceNutrient(value: string): value is BalanceNutrient {
  return (BALANCE_NUTRIENTS as readonly string[]).includes(value);
}

export type BalanceMeal = (typeof MEALS)[number];

/** The share in percent of each of the five meals (IF-001@2.1.0 ShareSet, A-007). */
export type ShareSet = Record<BalanceMeal, number>;

/** The saved balance: per nutrient its shares, or null when none was saved (IF-001@2.1.0 DailyBalance). */
export type StoredBalance = Record<BalanceNutrient, ShareSet | null>;

/** Daily balance storage seam (CMP-002 owns the table, ADR-027/C-001). */
export interface BalanceStore {
  /** The saved shares of every nutrient. */
  read(): Promise<StoredBalance>;
  /** Replaces the five shares of one nutrient in one transaction (ADR-027/C-007). Other nutrients are never touched. */
  save(nutrient: BalanceNutrient, shares: ShareSet): Promise<ShareSet>;
}

export class InMemoryBalanceStore implements BalanceStore {
  private readonly rows = new Map<BalanceNutrient, ShareSet>();

  async read(): Promise<StoredBalance> {
    const copy = (nutrient: BalanceNutrient): ShareSet | null => {
      const found = this.rows.get(nutrient);
      return found ? { ...found } : null;
    };
    return { calories: copy("calories"), protein: copy("protein"), fat: copy("fat") };
  }

  async save(nutrient: BalanceNutrient, shares: ShareSet): Promise<ShareSet> {
    this.rows.set(nutrient, { ...shares });
    return { ...shares };
  }
}
