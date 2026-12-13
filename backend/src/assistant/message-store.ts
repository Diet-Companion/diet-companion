import type { PlanTx } from "../plan-store.js";
import type { NewProduct, Product } from "../products.js";

/**
 * The one handle of an assistant message (ADR-046/C-015). It carries the plan entry operations and the product
 * operations on the same transaction, so they commit or roll back together.
 */
export interface MessageHandle {
  /**
   * The entry operations of a day's log: the day given, else the day the run was opened for. The day is locked and
   * checked on the first call: a closed day throws DayClosedError. Only this call reads the day (ADR-046/C-016).
   * A message uses one day: the caller never asks for a second day after the first call.
   */
  entries(day?: string): Promise<PlanTx>;
  /**
   * Adds the assistant_marks row of an entry this handle saved, in the same transaction (ADR-034/C-013, C-016).
   * Call it after entries().add; the row goes with the entry on a rollback.
   */
  markEntry(entryId: string): Promise<void>;
  /**
   * Adds the product, its shop_order row and its assistant_marks row. It never reads whether the day is open or
   * closed (ADR-046/C-016). Throws DuplicateProductError when R-003 would be broken.
   */
  addProduct(product: NewProduct): Promise<Product>;
}

/** Storage seam of the message transaction (ADR-046/C-015, C-017). */
export interface MessageStore {
  /** Runs `work` on one transaction: when it returns, everything commits; when it throws, nothing is saved. */
  run<T>(day: string, at: Date, work: (handle: MessageHandle) => Promise<T>): Promise<T>;
}
