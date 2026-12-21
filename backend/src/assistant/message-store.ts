import type { EntryKind, Meal, PlanTx } from "../plan-store.js";
import type { NewProduct, Product } from "../products.js";

/** The inverse of one write of a reply, as assistant_undo keeps it (ADR-034/C-014). `undid` marks a reply as undone. */
export type UndoRecord =
  /** `entry_kind` is "plan" for a planned entry (REQ-028); absent for a log entry. */
  | { kind: "entry_created"; day: string; entry_id: string; entry_kind?: "plan" }
  | { kind: "amount_changed"; day: string; entry_id: string; grams: number | null; pieces: number | null }
  /** A planned entry that adjust_plan took out; the undo puts it back as it was (REQ-028, ADR-034/C-014). */
  | {
      kind: "entry_removed";
      day: string;
      meal: Meal;
      product_id: string;
      grams: number | null;
      pieces: number | null;
      entry_kind: "plan";
    }
  | { kind: "product_created"; product_id: string }
  /** A memory this reply saved; the undo deletes it (ADR-036/C-003). */
  | { kind: "memory_created"; memory_id: string }
  /** A memory this reply saved in place of `old`, which it deleted; the undo deletes the new one and puts `old` back (ADR-036/C-003). */
  | {
      kind: "memory_replaced";
      memory_id: string;
      old: { id: string; text: string; origin: "stated" | "noticed"; created_at: string };
    }
  /** The pending conflict this reply asked about: the memories it names (ADR-036/C-005). It reverses nothing. */
  | { kind: "conflict_asked"; memory_ids: string[] }
  /** The reply asked which memory to drop because 100 are kept; the next replace_memory may use it (ADR-036/C-002). Reverses nothing. */
  | { kind: "limit_asked" }
  /** The reply asked which to keep, a planning note or the Owner's new fact; the next answer_note_conflict may use it (REQ-032/AC-007). Reverses nothing. */
  | { kind: "note_conflict_asked" }
  /** A memory this reply deleted on 'forget that'; the undo puts it back (ADR-036/C-003). */
  | {
      kind: "memory_forgotten";
      memory: { id: string; text: string; origin: "stated" | "noticed"; created_at: string; pattern_key?: string | null };
    }
  | { kind: "undid"; reply_id: string };

/** The largest text of one memory: a starting value, as no source states it yet (ADR-036, A-129). */
export const MAX_MEMORY_TEXT = 500;

/** The length of a memory text in Unicode code points, as IF-001@2.9.0 counts it (R-036, A-173). */
export function memoryTextLength(text: string): number {
  return Array.from(text).length;
}

/** The most memories the assistant keeps (REQ-032 scope, ADR-036/C-002). */
export const MEMORY_LIMIT = 100;

/** One memory as stored (ADR-051/C-001, IF-001@2.6.0 Memory). */
export interface StoredMemory {
  id: string;
  text: string;
  origin: "stated" | "noticed";
  created_at: Date;
  /** The candidate id a noticed memory was saved from; absent or null otherwise (ADR-056/C-001). Never in IF-001. */
  pattern_key?: string | null;
}

/** One stored undo row: the reply it belongs to, its place in the reply, and the record. */
export interface UndoRow {
  reply_id: string;
  seq: number;
  record: UndoRecord;
}

/** What readUndo gives back. */
export interface UndoRead {
  /** The reversible rows of the asked replies (never `undid` rows), in reply and seq order. */
  rows: UndoRow[];
  /** The asked replies that an `undid` row of any reply names: they are undone already. */
  undone: string[];
}

/**
 * The one handle of an assistant message (ADR-046/C-015). It carries the plan entry operations and the product
 * operations on the same transaction, so they commit or roll back together.
 */
export interface MessageHandle {
  /**
   * The entry operations of a day's log: the day given, else the day the run was opened for. The day is locked and
   * checked on the first call: a closed day throws DayClosedError. Only this call reads the day (ADR-046/C-016).
   * A message uses one day: the caller never asks for a second day after the first call. `kind` is the kind of rows the
   * operations act on, log by default; the first call fixes it for the message, so the caller never mixes kinds.
   */
  entries(day?: string, kind?: EntryKind): Promise<PlanTx>;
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
  /**
   * Writes the undo rows of one reply, seq from 1 in the order given, in the same transaction (ADR-034/C-013, C-014).
   * Call it once per reply. The rows go with the transaction on a rollback.
   */
  writeUndo(replyId: string, records: readonly UndoRecord[]): Promise<void>;
  /**
   * Reads the undo rows of the given replies and which of them an `undid` row names. It takes the undo lock first and
   * keeps it until the transaction ends, so two undos never read the same reply as not undone (ADR-034/C-015).
   */
  readUndo(replyIds: readonly string[]): Promise<UndoRead>;
  /**
   * Writes the memories one reply used, in the same transaction (ADR-053/C-002). Call it once per reply; the rows go with
   * the transaction on a rollback.
   */
  writeUsedMemories(replyId: string, memoryIds: readonly string[]): Promise<void>;
  /** The ids of the memories a stored reply used, in the order written; [] when it used none (ADR-053/C-002). */
  readUsedMemories(replyId: string): Promise<string[]>;
  /**
   * Soft-deletes a product with the effects of deleteProduct (R-006, ADR-027/C-003). True when it was deleted now;
   * false when it was already deleted, was replaced by a newer version, or is unknown: it is then left as it is.
   */
  softDeleteProduct(id: string, at: Date): Promise<boolean>;
  /** Saves a stated memory in the same transaction (ADR-036/C-003). The row goes with the transaction on a rollback. */
  saveMemory(text: string, at: Date, origin?: StoredMemory["origin"], patternKey?: string): Promise<StoredMemory>;
  /** Takes the memory lock until the transaction ends, so two messages cannot both pass the limit (ADR-036/C-002). */
  lockMemories(): Promise<void>;
  /** Every memory as this transaction sees it, oldest first, so one this message just saved counts. */
  listMemories(): Promise<StoredMemory[]>;
  /** Deletes a memory; true when it was there. Used by an undo (ADR-036/C-003). */
  deleteMemory(id: string): Promise<boolean>;
  /**
   * Deletes a memory as 'forget that' does and, when it has a pattern key, records the key as dismissed in the same
   * transaction (ADR-056/C-002). True when it was there. A key already dismissed stays as it is.
   */
  deleteMemoryDismissing(id: string, at: Date): Promise<boolean>;
  /** The pattern keys the Owner dismissed, as this transaction sees them (ADR-056/C-003). */
  listDismissedPatterns(): Promise<string[]>;
  /** Puts a memory back as it was, with its id and times. Used by an undo of a replace (ADR-036/C-003). */
  restoreMemory(memory: StoredMemory): Promise<void>;
}

/** Storage seam of the message transaction (ADR-046/C-015, C-017). */
export interface MessageStore {
  /** Runs `work` on one transaction: when it returns, everything commits; when it throws, nothing is saved. */
  run<T>(day: string, at: Date, work: (handle: MessageHandle) => Promise<T>): Promise<T>;
  /** Every committed memory, oldest first, read outside any message transaction. */
  listMemories(): Promise<StoredMemory[]>;
  /** Changes the text of a memory and nothing else, not even created_at (IF-001@2.6.0 editMemory). Undefined when unknown. */
  editMemory(id: string, text: string, at: Date): Promise<StoredMemory | undefined>;
  /** Deletes a memory outside any message transaction (IF-001@2.6.0 deleteMemory). True when it was there. */
  removeMemory(id: string, at?: Date): Promise<boolean>;
  /** The pattern keys the Owner dismissed by deleting a noticed memory, read outside any message transaction (ADR-056/C-003). */
  listDismissedPatterns(): Promise<string[]>;
}
