import { addEntryWork, type PlanRouteDeps } from "../plan.js";
import type { Meal, PlanStore, PlanTx, StoredEntry } from "../plan-store.js";

class RolledBack extends Error {}

/**
 * The one transaction of an assistant message (ADR-034/C-013). It is the seam later slices widen to other days and to
 * products. In this slice it is the plan store's mutate of today with kind log, held open from the first write until the
 * final answer: commit() saves everything once, rollback() saves nothing. It opens on the first write, so a message
 * that writes nothing never touches the store.
 */
export class MessageTransaction {
  /** The ids of the entries saved so far by this message. */
  readonly savedIds: string[] = [];
  private session: Promise<PlanTx> | undefined;
  private settle: ((commit: boolean) => void) | undefined;
  private finished: Promise<void> | undefined;

  constructor(
    private readonly plans: PlanStore,
    private readonly day: string,
    private readonly at: Date,
  ) {}

  private open(): Promise<PlanTx> {
    this.session ??= new Promise<PlanTx>((resolve, reject) => {
      const finished = this.plans.mutate(
        this.day,
        this.at,
        async (tx) => {
          resolve(tx);
          const commit = await new Promise<boolean>((done) => {
            this.settle = done;
          });
          if (!commit) throw new RolledBack();
        },
        "log",
      );
      this.finished = finished;
      // A closed day rejects before the work runs; once the work has started this has no effect.
      void finished.then(undefined, reject);
    });
    return this.session;
  }

  /** Saves one entry through the work function of addLogEntry. Throws DayClosedError, EntryRefused or a store error. */
  async addEntry(deps: PlanRouteDeps, body: Record<string, unknown>, meal: Meal): Promise<StoredEntry> {
    const tx = await this.open();
    const saved = await addEntryWork(deps, body, meal, tx);
    this.savedIds.push(saved.id);
    return saved;
  }

  /** Commits once, after the final answer. Throws when the store cannot commit. */
  async commit(): Promise<void> {
    if (!this.settle) return;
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
