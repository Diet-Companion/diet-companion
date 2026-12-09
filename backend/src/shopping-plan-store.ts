/** A plan entry as saved (ADR-027/C-004): the product id, one amount, the mark and the alternative pointer. */
export interface StoredShoppingEntry {
  id: string;
  /** Order on the plan, in the order the entries were added. */
  position: number;
  product_id: string;
  grams: number | null;
  pieces: number | null;
  mark: "bought" | "cancelled" | null;
  alternative_entry_id: string | null;
}

/** The one weekly shopping plan with its entries in position order (ADR-027/C-002). Dates are YYYY-MM-DD. */
export interface StoredShoppingPlan {
  id: string;
  starts_on: string;
  ends_on: string;
  entries: StoredShoppingEntry[];
}

export interface NewShoppingPlan {
  starts_on: string;
  ends_on: string;
}

/** An entry to add: the exact product id and exactly one of grams and pieces. */
export interface NewShoppingEntry {
  product_id: string;
  grams: number | null;
  pieces: number | null;
}

/** The new amount of an entry: exactly one of grams and pieces. */
export interface ShoppingAmount {
  grams: number | null;
  pieces: number | null;
}

/** Storage seam for the weekly shopping plan. Only CMP-002 reaches the database (ADR-003/C-002). */
export interface ShoppingPlanStore {
  /** The one plan with its entries, or undefined when none was started. */
  read(): Promise<StoredShoppingPlan | undefined>;
  /**
   * Starts a plan in one transaction, all or none (ADR-027/C-002): lock the weekly_plan row, run `suggest` (so the
   * suggestion is computed in the same transaction, ADR-028/C-001), delete the old plan with its entries, insert the
   * new plan and the suggested entries in order. A throw from `suggest` or from an insert leaves the earlier plan
   * unchanged. `at` is the creation time of the plan.
   */
  replace(plan: NewShoppingPlan, suggest: () => Promise<NewShoppingEntry[]>, at: Date): Promise<StoredShoppingPlan>;
  /** Adds an entry after the existing ones and returns the plan. Undefined when no plan exists. */
  addEntry(entry: NewShoppingEntry): Promise<StoredShoppingPlan | undefined>;
  /** Sets the amount of an entry and keeps its mark. Returns the plan, or undefined when no entry has this id. */
  changeEntry(entryId: string, amount: ShoppingAmount): Promise<StoredShoppingPlan | undefined>;
  /** Removes an entry; an alternative that named it no longer does. Returns the plan, or undefined for an unknown id. */
  removeEntry(entryId: string): Promise<StoredShoppingPlan | undefined>;
}

function copyPlan(plan: StoredShoppingPlan): StoredShoppingPlan {
  return { ...plan, entries: plan.entries.map((entry) => ({ ...entry })) };
}

/** A fake ShoppingPlanStore for unit tests. It follows the contract, including keeping the earlier plan on a throw. */
export class InMemoryShoppingPlanStore implements ShoppingPlanStore {
  private current: StoredShoppingPlan | undefined;

  constructor(private readonly newId: () => string) {}

  async read(): Promise<StoredShoppingPlan | undefined> {
    return this.current ? copyPlan(this.current) : undefined;
  }

  async replace(plan: NewShoppingPlan, suggest: () => Promise<NewShoppingEntry[]>, _at: Date): Promise<StoredShoppingPlan> {
    // A throw here leaves `current` as it was.
    const entries = await suggest();
    const saved: StoredShoppingPlan = {
      id: this.newId(),
      starts_on: plan.starts_on,
      ends_on: plan.ends_on,
      entries: entries.map((entry, position) => ({
        id: this.newId(),
        position,
        product_id: entry.product_id,
        grams: entry.grams,
        pieces: entry.pieces,
        mark: null,
        alternative_entry_id: null,
      })),
    };
    this.current = saved;
    return copyPlan(saved);
  }

  async addEntry(entry: NewShoppingEntry): Promise<StoredShoppingPlan | undefined> {
    if (!this.current) return undefined;
    const position = this.current.entries.reduce((next, stored) => Math.max(next, stored.position + 1), 0);
    this.current.entries.push({
      id: this.newId(),
      position,
      product_id: entry.product_id,
      grams: entry.grams,
      pieces: entry.pieces,
      mark: null,
      alternative_entry_id: null,
    });
    return copyPlan(this.current);
  }

  async changeEntry(entryId: string, amount: ShoppingAmount): Promise<StoredShoppingPlan | undefined> {
    const entry = this.current?.entries.find((stored) => stored.id === entryId);
    if (!this.current || !entry) return undefined;
    entry.grams = amount.grams;
    entry.pieces = amount.pieces;
    return copyPlan(this.current);
  }

  async removeEntry(entryId: string): Promise<StoredShoppingPlan | undefined> {
    if (!this.current?.entries.some((stored) => stored.id === entryId)) return undefined;
    this.current.entries = this.current.entries.filter((stored) => stored.id !== entryId);
    for (const stored of this.current.entries) {
      if (stored.alternative_entry_id === entryId) stored.alternative_entry_id = null;
    }
    return copyPlan(this.current);
  }

  /** The in-memory form of removePlanEntriesOfProduct: drops every entry of the product (ADR-027/C-003). */
  async removeEntriesOfProduct(productId: string): Promise<void> {
    if (!this.current) return;
    const gone = new Set(this.current.entries.filter((stored) => stored.product_id === productId).map((stored) => stored.id));
    this.current.entries = this.current.entries.filter((stored) => !gone.has(stored.id));
    for (const stored of this.current.entries) {
      if (stored.alternative_entry_id !== null && gone.has(stored.alternative_entry_id)) stored.alternative_entry_id = null;
    }
  }
}
