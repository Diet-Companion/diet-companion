import { randomUUID } from "node:crypto";
import type { EntryKind, PlanStore, PlanTx } from "../plan-store.js";
import type { InMemoryProductStore } from "../products.js";
import type { MessageHandle, MessageStore, StoredMemory, UndoRow } from "./message-store.js";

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
 * kind log, opened on the first entries() call (for the day that call names, else the run's day); product, mark and
 * undo operations keep an undo step each, so a rollback restores the products, shop_order, assistant_marks and
 * assistant_undo rows. Without a product store it serves entry operations only, which is how an app with a plan store
 * that offers only mutate keeps working; such a plan store keeps no entry marks.
 */
export class InMemoryMessageStore implements MessageStore {
  /** The assistant_undo rows. Replaced, never edited in place. */
  private undoRows: readonly UndoRow[] = [];
  /** The assistant_reply_used_memories rows (ADR-053/C-002). Replaced, never edited in place. */
  private usedRows: ReadonlyArray<{ reply_id: string; memory_id: string }> = [];
  /** The end of the undo lock queue: a run that reads undo rows waits for the run that read them before it. */
  private undoTail: Promise<void> = Promise.resolve();

  /** The memories. Replaced, never edited in place. */
  private memories: readonly StoredMemory[] = [];

  /** The dismissed pattern keys (the dismissed_patterns table). Replaced, never edited in place. */
  private dismissed: ReadonlySet<string> = new Set();

  constructor(
    private readonly plans: PlanStore,
    private readonly products?: InMemoryProductStore,
    private readonly newId: () => string = randomUUID,
  ) {}

  async listMemories(): Promise<StoredMemory[]> {
    return [...this.memories];
  }

  async editMemory(id: string, text: string, _at: Date): Promise<StoredMemory | undefined> {
    const found = this.memories.find((item) => item.id === id);
    if (!found) return undefined;
    const changed: StoredMemory = { ...found, text };
    this.memories = this.memories.map((item) => (item === found ? changed : item));
    return changed;
  }

  async removeMemory(id: string, _at?: Date): Promise<boolean> {
    const found = this.memories.find((item) => item.id === id);
    if (!found) return false;
    this.memories = this.memories.filter((item) => item !== found);
    // The memory page: a noticed memory with a pattern key records it as dismissed (ADR-056/C-002).
    if (found.pattern_key) this.dismissed = new Set([...this.dismissed, found.pattern_key]);
    return true;
  }

  async listDismissedPatterns(): Promise<string[]> {
    return [...this.dismissed];
  }

  /** Puts a memory in the store as an earlier conversation would have left it. For tests and seeding only. */
  seedMemory(
    text: string,
    at: Date,
    origin: StoredMemory["origin"] = "stated",
    patternKey?: string,
  ): StoredMemory {
    const memory: StoredMemory = {
      id: this.newId(),
      text,
      origin,
      created_at: at,
      ...(patternKey === undefined ? {} : { pattern_key: patternKey }),
    };
    this.memories = [...this.memories, memory];
    return memory;
  }

  /** The stored assistant_undo rows, for tests. */
  storedUndoRows(): readonly UndoRow[] {
    return this.undoRows;
  }

  async run<T>(day: string, at: Date, work: (handle: MessageHandle) => Promise<T>): Promise<T> {
    const undo: Array<() => void | Promise<void>> = [];
    const session: Session = {};
    const lock: { release?: () => void } = {};
    const handle: MessageHandle = {
      entries: (forDay = day, kind: EntryKind = "log") => {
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
            kind,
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
      writeUndo: async (replyId, records) => {
        const added = records.map((record, index): UndoRow => ({ reply_id: replyId, seq: index + 1, record }));
        this.undoRows = [...this.undoRows, ...added];
        undo.push(() => {
          this.undoRows = this.undoRows.filter((row) => !added.includes(row));
        });
      },
      readUndo: async (replyIds) => {
        if (!lock.release) {
          const before = this.undoTail;
          this.undoTail = new Promise<void>((resolve) => {
            lock.release = resolve;
          });
          await before;
        }
        const wanted = new Set(replyIds);
        const named = new Set<string>();
        for (const row of this.undoRows) {
          if (row.record.kind === "undid") named.add(row.record.reply_id);
        }
        return {
          rows: this.undoRows.filter((row) => wanted.has(row.reply_id) && row.record.kind !== "undid"),
          undone: replyIds.filter((id) => named.has(id)),
        };
      },
      writeUsedMemories: async (replyId, memoryIds) => {
        const added = memoryIds.map((memory_id) => ({ reply_id: replyId, memory_id }));
        this.usedRows = [...this.usedRows, ...added];
        undo.push(() => {
          this.usedRows = this.usedRows.filter((row) => !added.includes(row));
        });
      },
      readUsedMemories: async (replyId) =>
        this.usedRows.filter((row) => row.reply_id === replyId).map((row) => row.memory_id),
      softDeleteProduct: async (id, at) => {
        if (!this.products) throw new Error("this store has no product operations");
        const store = this.products;
        const found = await store.get(id);
        if (!found || found.state.deleted_at !== null || found.state.replaced_by !== null) return false;
        await store.softDelete(id, at);
        undo.push(async () => {
          await store.restore(id).catch(() => undefined);
        });
        return true;
      },
      saveMemory: async (text, savedAt, origin = "stated", patternKey) => {
        const memory: StoredMemory = {
          id: this.newId(),
          text,
          origin,
          created_at: savedAt,
          ...(patternKey === undefined ? {} : { pattern_key: patternKey }),
        };
        this.memories = [...this.memories, memory];
        undo.push(() => {
          this.memories = this.memories.filter((item) => item !== memory);
        });
        return memory;
      },
      // One process, no concurrent transaction to wait for.
      lockMemories: async () => undefined,
      listMemories: async () => [...this.memories],
      deleteMemory: async (id) => {
        const found = this.memories.find((item) => item.id === id);
        if (!found) return false;
        this.memories = this.memories.filter((item) => item !== found);
        undo.push(() => {
          this.memories = [...this.memories, found];
        });
        return true;
      },
      deleteMemoryDismissing: async (id) => {
        const found = this.memories.find((item) => item.id === id);
        if (!found) return false;
        const before = this.dismissed;
        this.memories = this.memories.filter((item) => item !== found);
        if (found.pattern_key) this.dismissed = new Set([...before, found.pattern_key]);
        undo.push(() => {
          this.memories = [...this.memories, found];
          this.dismissed = before;
        });
        return true;
      },
      listDismissedPatterns: async () => [...this.dismissed],
      restoreMemory: async (memory) => {
        this.memories = [...this.memories, memory].sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
        undo.push(() => {
          this.memories = this.memories.filter((item) => item !== memory);
        });
      },
    };
    const undoProducts = async (): Promise<void> => {
      for (const step of undo.splice(0).reverse()) await step();
    };
    try {
      let result: T;
      try {
        result = await work(handle);
      } catch (error) {
        await undoProducts();
        session.settle?.(false);
        await session.finished?.catch(() => undefined);
        throw error;
      }
      if (session.settle) {
        session.settle(true);
        try {
          await session.finished;
        } catch (error) {
          await undoProducts();
          throw error;
        }
      }
      return result;
    } finally {
      lock.release?.();
    }
  }
}
