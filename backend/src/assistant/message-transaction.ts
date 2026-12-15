import { addEntryWork, changeEntryWork, dishPickWork, type PlanRouteDeps } from "../plan.js";
import { sortEntries, type Meal, type PlanTx, type StoredEntry } from "../plan-store.js";
import type { NewProduct, Product } from "../products.js";
import type { MessageHandle, MessageStore } from "./message-store.js";

class RolledBack extends Error {}

/** A message names a second day for its entries: one message logs to one day (ADR-046/C-015). */
export class OneDayPerMessageError extends Error {}

/**
 * The one transaction of an assistant message (ADR-034/C-013, ADR-046/C-015). It holds the store's handle open from the
 * first write until the final answer: commit() saves everything once, rollback() saves nothing. It opens on the first
 * write, so a message that writes nothing never touches the store. Entry and product writes share the handle.
 */
export class MessageTransaction {
  /** The ids of the entries saved so far by this message. */
  readonly savedIds: string[] = [];
  /** The ids of the products saved so far by this message. */
  readonly savedProductIds: string[] = [];
  /** Plain lines the server adds to the reply, such as a closed day (REQ-026/AC-012, AC-013, AC-015). */
  readonly notices: string[] = [];
  /** The day this message's entries go to, once an entry operation has asked for one. */
  entryDay: string | undefined;
  /** The id of the entry this message changed (REQ-027). A message changes at most one entry. */
  changedId: string | undefined;
  /** Why the change tool changed nothing: no entry matched, or today is closed (REQ-027/AC-015, AC-019). */
  changeRefusal: "no_match" | "day_closed" | undefined;
  private session: Promise<MessageHandle> | undefined;
  private settle: ((commit: boolean) => void) | undefined;
  private finished: Promise<void> | undefined;
  private poisoned = false;

  /** `day` is today in the Owner's zone: the day entries go to when a call names none. */
  constructor(
    private readonly store: MessageStore,
    readonly day: string,
    private readonly at: Date,
  ) {}

  private open(): Promise<MessageHandle> {
    this.session ??= new Promise<MessageHandle>((resolve, reject) => {
      const finished = this.store.run(this.day, this.at, async (handle) => {
        resolve(handle);
        const commit = await new Promise<boolean>((done) => {
          this.settle = done;
        });
        if (!commit) throw new RolledBack();
      });
      this.finished = finished;
      // A store that cannot open rejects before the work runs; once the work has started this has no effect.
      void finished.then(undefined, reject);
    });
    return this.session;
  }

  /**
   * The handle and the entry operations of one day. The first entry operation fixes the day of the message; a call for
   * another day throws OneDayPerMessageError. A closed day throws DayClosedError. A refused day after a product was saved
   * rolls the whole message back at commit (ADR-046/C-016).
   */
  private async entryTx(day: string): Promise<{ handle: MessageHandle; tx: PlanTx }> {
    if (this.entryDay !== undefined && this.entryDay !== day) throw new OneDayPerMessageError();
    this.entryDay = day;
    const handle = await this.open();
    try {
      return { handle, tx: await handle.entries(day) };
    } catch (error) {
      if (this.savedProductIds.length > 0) this.poisoned = true;
      throw error;
    }
  }

  /**
   * Saves one entry through the work function of addLogEntry and writes its assistant_marks row in the same transaction
   * (ADR-034/C-016). Throws DayClosedError, OneDayPerMessageError, EntryRefused or a store error.
   */
  async addEntry(deps: PlanRouteDeps, body: Record<string, unknown>, meal: Meal, day?: string): Promise<StoredEntry> {
    const { handle, tx } = await this.entryTx(day ?? this.day);
    const saved = await addEntryWork(deps, body, meal, tx);
    await handle.markEntry(saved.id);
    this.savedIds.push(saved.id);
    return saved;
  }

  /**
   * Changes the amount of today's log entry whose product name contains `name`, ignoring letter case, whether the
   * assistant or a screen saved it (REQ-027/AC-029). With several matches the one saved last is changed: the latest
   * creation time, and on a tie the one later in day order (later meal, then higher position). The change goes through
   * changeEntryWork, the function behind changeLogEntry (ADR-044/C-002). Returns undefined when no entry matches.
   * Throws DayClosedError (also when nothing would match), OneDayPerMessageError, EntryMissing, EntryRefused or a store error.
   */
  async changeEntry(deps: PlanRouteDeps, name: string, body: Record<string, unknown>): Promise<StoredEntry | undefined> {
    const { tx } = await this.entryTx(this.day);
    const needle = name.trim().toLowerCase();
    const listed = await tx.listCreated();
    const times = new Map(listed.map((item) => [item.entry.id, item.created_at.getTime()] as const));
    let winner: StoredEntry | undefined;
    for (const entry of sortEntries(listed.map((item) => item.entry))) {
      if (entry.product_id === null) continue;
      const found = await deps.products.get(entry.product_id);
      if (!found?.product.name.toLowerCase().includes(needle)) continue;
      if (!winner || (times.get(entry.id) ?? 0) >= (times.get(winner.id) ?? 0)) winner = entry;
    }
    if (!winner) return undefined;
    const saved = await changeEntryWork(deps, body, winner.id, tx);
    this.changedId = saved.id;
    return saved;
  }

  /**
   * Saves a dish as one product entry per dish line, as the log screen's dish prefill does (R-007), each with its
   * assistant_marks row. No whole-dish entry is made. Throws DishPickRefused when the dish or a line is refused, and
   * the errors of addEntry for the day.
   */
  async addDish(deps: PlanRouteDeps, dishId: string, meal: Meal, day?: string): Promise<StoredEntry[]> {
    const { handle, tx } = await this.entryTx(day ?? this.day);
    const saved = await dishPickWork(deps, dishId, meal, tx);
    for (const entry of saved) {
      await handle.markEntry(entry.id);
      this.savedIds.push(entry.id);
    }
    return saved;
  }

  /** Saves one product with its shop_order and assistant_marks rows. Throws DuplicateProductError or a store error. */
  async addProduct(product: NewProduct): Promise<Product> {
    const handle = await this.open();
    const saved = await handle.addProduct(product);
    this.savedProductIds.push(saved.id);
    return saved;
  }

  /** Commits once, after the final answer. Throws when the store cannot commit, or when an entry operation was refused. */
  async commit(): Promise<void> {
    if (!this.settle) return;
    if (this.poisoned) {
      await this.rollback();
      throw new RolledBack();
    }
    this.settle(true);
    await this.finished;
  }

  /** Saves nothing. Only this message's own writes are undone. */
  async rollback(): Promise<void> {
    if (!this.settle) return;
    this.settle(false);
    await this.finished?.catch(() => undefined);
  }
}
