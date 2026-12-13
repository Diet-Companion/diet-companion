import { addEntryWork, type PlanRouteDeps } from "../plan.js";
import type { Meal, PlanTx, StoredEntry } from "../plan-store.js";
import type { NewProduct, Product } from "../products.js";
import type { MessageHandle, MessageStore } from "./message-store.js";

class RolledBack extends Error {}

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
  private session: Promise<MessageHandle> | undefined;
  private settle: ((commit: boolean) => void) | undefined;
  private finished: Promise<void> | undefined;
  private poisoned = false;

  constructor(
    private readonly store: MessageStore,
    private readonly day: string,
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
   * Saves one entry through the work function of addLogEntry and writes its assistant_marks row in the same transaction
   * (ADR-034/C-016). Throws DayClosedError, EntryRefused or a store error.
   * A refused day after a product was saved rolls the whole message back at commit (ADR-046/C-016).
   */
  async addEntry(deps: PlanRouteDeps, body: Record<string, unknown>, meal: Meal): Promise<StoredEntry> {
    const handle = await this.open();
    let tx: PlanTx;
    try {
      tx = await handle.entries();
    } catch (error) {
      if (this.savedProductIds.length > 0) this.poisoned = true;
      throw error;
    }
    const saved = await addEntryWork(deps, body, meal, tx);
    await handle.markEntry(saved.id);
    this.savedIds.push(saved.id);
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
