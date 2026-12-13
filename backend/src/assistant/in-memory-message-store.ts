import type { PlanStore, PlanTx } from "../plan-store.js";
import type { InMemoryProductStore } from "../products.js";
import type { MessageHandle, MessageStore } from "./message-store.js";

class RolledBack extends Error {}

/** A plan store that keeps assistant_marks rows for entries, as the in-memory one does. */
interface MarksEntries {
  /** Adds the mark and returns the step that takes it back. */
  markAssistant(id: string): () => void;
}

function canMark(plans: PlanStore): plans is PlanStore & MarksEntries {
  return typeof (plans as Partial<MarksEntries>).markAssistant === "function";
}

/** The entry session of one run: held open on the plan store's mutate until the run settles. */
interface Session {
  settle?: (commit: boolean) => void;
  finished?: Promise<void>;
  entries?: Promise<PlanTx>;
}

/**
 * The handle on in-memory stores (ADR-046/C-017). Entry operations go through the plan store's mutate of the day with
 * kind log, opened on the first entries() call (for the day that call names, else the run's day); product and mark
 * operations keep an undo step each, so a rollback restores the products, shop_order and assistant_marks. Without a
 * product store it serves entry operations only, which is how an app with a plan store that offers only mutate keeps
 * working; such a plan store keeps no entry marks.
 */
export class InMemoryMessageStore implements MessageStore {
  constructor(
    private readonly plans: PlanStore,
    private readonly products?: InMemoryProductStore,
  ) {}

  async run<T>(day: string, at: Date, work: (handle: MessageHandle) => Promise<T>): Promise<T> {
    const undo: Array<() => void> = [];
    const session: Session = {};
    const handle: MessageHandle = {
      entries: (forDay = day) => {
        session.entries ??= new Promise<PlanTx>((resolve, reject) => {
          const finished = this.plans.mutate(
            forDay,
            at,
            async (tx) => {
              resolve(tx);
              const commit = await new Promise<boolean>((done) => {
                session.settle = done;
              });
              if (!commit) throw new RolledBack();
            },
            "log",
          );
          session.finished = finished;
          // A closed day rejects before the work runs; once the work has started this has no effect.
          void finished.then(undefined, reject);
        });
        return session.entries;
      },
      markEntry: async (entryId) => {
        if (canMark(this.plans)) undo.push(this.plans.markAssistant(entryId));
      },
      addProduct: async (product) => {
        if (!this.products) throw new Error("this store has no product operations");
        const added = await this.products.addMarked(product);
        undo.push(added.undo);
        return added.product;
      },
    };
    const undoProducts = (): void => {
      for (const step of undo.splice(0).reverse()) step();
    };
    let result: T;
    try {
      result = await work(handle);
    } catch (error) {
      undoProducts();
      session.settle?.(false);
      await session.finished?.catch(() => undefined);
      throw error;
    }
    if (session.settle) {
      session.settle(true);
      try {
        await session.finished;
      } catch (error) {
        undoProducts();
        throw error;
      }
    }
    return result;
  }
}
