import { addEntryWork, changeEntryWork, dishPickWork, type PlanRouteDeps } from "../plan.js";
import { DayClosedError, sortEntries, type EntryKind, type Meal, type PlanTx, type StoredEntry } from "../plan-store.js";
import type { NewProduct, Product } from "../products.js";
import { MEMORY_LIMIT, type MessageHandle, type MessageStore, type StoredMemory, type UndoRecord } from "./message-store.js";
import type { NoFitReason } from "./plan-day.js";

class RolledBack extends Error {}

/** A memory save at the limit of 100: nothing is saved (ADR-036/C-002, memory.limit_reached). */
export class MemoryLimitError extends Error {}

/** A message names a second day for its entries: one message logs to one day (ADR-046/C-015). */
export class OneDayPerMessageError extends Error {}

/** One day a question asked about (REQ-030): the date the server worked out, and whether the entries are asked for. */
export interface ShownDay {
  day: string;
  entries: boolean;
}

/** What an undo did (REQ-027, ADR-034/C-015). */
export interface UndoneReply {
  outcome: "removed" | "removed_some_gone" | "already_gone" | "changed";
  /** The ids of the entries removed now, in the order they were saved. */
  removed: string[];
  /** The ids of the entries that were already gone (deleted on a screen since). */
  alreadyGone: string[];
  /** The entry whose amount went back, when an amount was changed back. */
  changedId: string | undefined;
  /** The day of the entries the undo touched; undefined when it touched no entry. */
  day: string | undefined;
  /** "plan" when the undo touched the day's plan rows (REQ-028); absent when it touched log rows. */
  entryKind?: "plan";
  /** The products soft-deleted now. */
  productIds: string[];
  /** The planned entries put back now, because the reply being undone had removed them (ADR-034/C-014). */
  restored?: string[];
  /** The memories deleted now, because the reply being undone had saved them (ADR-036/C-003). */
  memoryIds?: string[];
  /** The memories put back now, because the reply being undone had forgotten them (ADR-036/C-003). */
  memoryRestoredIds?: string[];
}

export type UndoAnswer =
  | { done: UndoneReply }
  | { refusal: "nothing_to_undo" }
  | { refusal: "day_closed"; day: string };

/** A change that matched entries of different products and changed nothing: the matching product names (ticket #462). */
export interface AmbiguousChange {
  ambiguous: string[];
}

/** A product name as compared: outer spaces and letter case do not count. */
const sameName = (name: string): string => name.trim().toLowerCase();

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
  /** The memories this message saved, in order (REQ-032/AC-001). The reply's 'Remembered:' lines and saved_memory_ids come from them. */
  readonly savedMemories: StoredMemory[] = [];
  /** The memories this message replaced: the new one saved and the old one deleted (REQ-032/AC-006). */
  readonly replacedMemories: Array<{ saved: StoredMemory; old: StoredMemory }> = [];
  /** The ids of the memories a conflict question of this message names (REQ-032/AC-005); undefined when it asked none. */
  askedMemoryIds: string[] | undefined;
  /** True once this message's reply asks which memory to drop at the limit of 100 (REQ-032/AC-008). */
  askedLimit = false;
  /** True once this message's reply asks which to keep, a planning note or the new fact (REQ-032/AC-007). */
  askedNote = false;
  /** The Owner's answer to a note question, recorded by answer_note_conflict (REQ-032/AC-016, AC-018). Nothing is saved either way. */
  noteAnswer: "kept" | "change_advised" | undefined;
  /** The memories this message deleted on 'forget that' (REQ-032/AC-013). */
  readonly forgotten: StoredMemory[] = [];
  /**
   * Set once a memory tool call was refused because this message already changed a memory (ADR-057/C-001, R-038). The
   * reply copies it as memory_refusal (ADR-058/C-002). The message still commits with the kept change.
   */
  memoryRefusal: "one_change_per_message" | undefined;
  /** True once forget_memory found no memory to delete (REQ-032/AC-020). */
  nothingToForget = false;
  /**
   * The memories 'forget that' names because the newest reply only used them, in their current text and creation order
   * (REQ-032/AC-019). Nothing is deleted. Empty when forget_memory did not find such a reply.
   */
  onlyUsed: StoredMemory[] = [];
  /** The ids the model reported with report_used_memories, in order, each checked against the stored memories (ADR-053/C-001). */
  private readonly reportedUsed: string[] = [];
  /** Plain lines the server adds to the reply, such as a closed day (REQ-026/AC-012, AC-013, AC-015). */
  readonly notices: string[] = [];
  /** The inverse of every write of this message, in order; flushUndo stores them with the reply's id (ADR-034/C-014). */
  readonly undoRecords: UndoRecord[] = [];
  /** The replies of today's conversation, oldest first: the ones an undo may reverse (ADR-034/C-015). */
  undoReplyIds: readonly string[] = [];
  /** The day this message's entries go to, once an entry operation has asked for one. */
  entryDay: string | undefined;
  /** The id of the entry this message changed (REQ-027). A message changes at most one entry. */
  changedId: string | undefined;
  /** Why the change tool changed nothing: no entry matched, or today is closed (REQ-027/AC-015, AC-019). */
  changeRefusal: "no_match" | "day_closed" | undefined;
  /**
   * True once the change tool refused because the matches were different products (ticket #462). The reply stays
   * answered, and this message changes, logs, adds and undoes nothing more.
   */
  changeAmbiguous = false;
  /** What this message's undo did (REQ-027). A message undoes one reply at most. */
  undone: UndoneReply | undefined;
  /** Why the undo tool undid nothing: no reply to undo, or the day is closed (REQ-027/AC-017, AC-018). */
  undoRefusal: "nothing_to_undo" | "day_closed" | undefined;
  /** True once the redo tool was called: it always refuses (REQ-027/AC-027). */
  redoRefused = false;
  /**
   * The days the show_day tool was asked about (REQ-030), each once, in the order asked. The tool only records the
   * request; the server writes the lines after the commit. It writes nothing and opens no store handle.
   */
  readonly shownDays: ShownDay[] = [];
  /** The ids of the plan entries of today that this message saved (REQ-028). A message that plans logs and undoes nothing. */
  readonly plannedIds: string[] = [];
  /** The ids of the plan entries an adjustment of this message saved (REQ-028/AC-027, AC-029). Removed entries are not listed. */
  readonly adjustedIds: string[] = [];
  /** Set when adjust_plan saved an adjustment: inside every range, or saved with a range missed (REQ-028/AC-029, Q-004). */
  adjustOutcome: "adjusted" | "adjusted_out_of_range" | undefined;
  /** Why the planning tools saved nothing, when they answered one of these outcomes (REQ-028, IF-001 AssistantOutcome). */
  planOutcome: "no_plan_fits" | "nothing_left_to_plan" | "day_closed" | "day_not_plannable" | undefined;
  /** Why no plan fits, set with planOutcome no_plan_fits by the plan tools; the reply copies it (ADR-048/C-001). */
  planReason: NoFitReason | undefined;
  /** How many proposed plans plan_today has checked in this message. */
  planChecked = 0;
  /** The day this message plans (today or tomorrow), once a planning call has opened it. */
  planDay: string | undefined;
  private planOpened = false;
  private session: Promise<MessageHandle> | undefined;
  private settle: ((commit: boolean) => void) | undefined;
  private finished: Promise<void> | undefined;
  private poisoned = false;
  /** True once the open transaction gave this message today's log; a refused (closed) day never sets it. */
  private todayOpened = false;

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
  private async entryTx(day: string, kind: EntryKind = "log"): Promise<{ handle: MessageHandle; tx: PlanTx }> {
    // The message's one entry session acts on plan rows once planning has opened it: a message never mixes kinds.
    if (this.planOpened) throw new OneDayPerMessageError();
    if (this.entryDay !== undefined && this.entryDay !== day) throw new OneDayPerMessageError();
    this.entryDay = day;
    const handle = await this.open();
    try {
      const tx = await handle.entries(day, kind);
      if (day === this.day && kind === "log") this.todayOpened = true;
      return { handle, tx };
    } catch (error) {
      if (this.savedProductIds.length > 0) this.poisoned = true;
      throw error;
    }
  }

  /**
   * The plan entry operations of today, for planning (REQ-028). The day is locked and checked on the first call: a closed
   * day throws DayClosedError. It throws OneDayPerMessageError when the message already used its log session, so one
   * message never mixes log and plan rows. Reads through `tx.list(meal, kind)` see this transaction.
   */
  async planTx(day: string = this.day): Promise<{ handle: MessageHandle; tx: PlanTx }> {
    if (this.entryDay !== undefined) throw new OneDayPerMessageError();
    // One message plans one day: today or tomorrow, never both (ADR-046/C-015).
    if (this.planDay !== undefined && this.planDay !== day) throw new OneDayPerMessageError();
    this.planDay = day;
    this.planOpened = true;
    const handle = await this.open();
    try {
      return { handle, tx: await handle.entries(day, "plan") };
    } catch (error) {
      if (this.savedProductIds.length > 0) this.poisoned = true;
      throw error;
    }
  }

  /**
   * Saves one plan entry of today through the work function of addPlanEntry, with its assistant_marks row in the same
   * transaction (ADR-034/C-016), and records its inverse, a created plan entry that undo removes (ADR-034/C-014).
   * Throws DayClosedError, OneDayPerMessageError, EntryRefused or a store error. `into` is the list the new id goes to:
   * the planned ids by default, the adjusted ids for an adjustment.
   */
  async addPlanEntry(
    deps: PlanRouteDeps,
    body: Record<string, unknown>,
    meal: Meal,
    day: string = this.day,
    into: string[] = this.plannedIds,
  ): Promise<StoredEntry> {
    const { handle, tx } = await this.planTx(day);
    const saved = await addEntryWork(deps, body, meal, tx);
    await handle.markEntry(saved.id);
    into.push(saved.id);
    this.undoRecords.push({ kind: "entry_created", day, entry_id: saved.id, entry_kind: "plan" });
    return saved;
  }

  /** Records the inverse of a planned entry that adjust_plan removed: an undo creates it again (ADR-034/C-014). */
  recordRemoved(day: string, entry: StoredEntry): void {
    if (entry.product_id === null) return;
    this.undoRecords.push({
      kind: "entry_removed",
      day,
      meal: entry.meal,
      product_id: entry.product_id,
      grams: entry.grams,
      pieces: entry.pieces,
      entry_kind: "plan",
    });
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
    this.undoRecords.push({ kind: "entry_created", day: day ?? this.day, entry_id: saved.id });
    return saved;
  }

  /**
   * Changes the amount of today's log entry whose product name contains `name`, ignoring letter case, whether the
   * assistant or a screen saved it (REQ-027/AC-029). The matches' product names are compared, ignoring letter case and
   * outer spaces (ticket #462). All the same name: the match saved last is changed: the latest creation time, and on a
   * tie the one later in day order (later meal, then higher position). Different names, and one is exactly `name`: only
   * the entries of that name count. Different names otherwise: nothing is changed and the matching names come back.
   * The change goes through changeEntryWork, the function behind changeLogEntry (ADR-044/C-002). The amount before is
   * kept as the undo record. Returns undefined when no entry matches.
   * Throws DayClosedError (also when nothing would match), OneDayPerMessageError, EntryMissing, EntryRefused or a store error.
   */
  async changeEntry(
    deps: PlanRouteDeps,
    name: string,
    body: Record<string, unknown>,
  ): Promise<StoredEntry | AmbiguousChange | undefined> {
    const { tx } = await this.entryTx(this.day);
    const needle = name.trim().toLowerCase();
    const listed = await tx.listCreated();
    const times = new Map(listed.map((item) => [item.entry.id, item.created_at.getTime()] as const));
    let matches: Array<{ entry: StoredEntry; product: string }> = [];
    for (const entry of sortEntries(listed.map((item) => item.entry))) {
      if (entry.product_id === null) continue;
      const found = await deps.products.get(entry.product_id);
      if (!found?.product.name.toLowerCase().includes(needle)) continue;
      matches.push({ entry, product: found.product.name });
    }
    if (new Set(matches.map((match) => sameName(match.product))).size > 1) {
      const exact = matches.filter((match) => sameName(match.product) === needle);
      if (exact.length === 0) {
        const names = new Map<string, string>();
        for (const match of matches) {
          if (!names.has(sameName(match.product))) names.set(sameName(match.product), match.product.trim());
        }
        return { ambiguous: [...names.values()] };
      }
      matches = exact;
    }
    let winner: StoredEntry | undefined;
    for (const { entry } of matches) {
      if (!winner || (times.get(entry.id) ?? 0) >= (times.get(winner.id) ?? 0)) winner = entry;
    }
    if (!winner) return undefined;
    const saved = await changeEntryWork(deps, body, winner.id, tx);
    this.changedId = saved.id;
    this.undoRecords.push({
      kind: "amount_changed",
      day: this.day,
      entry_id: saved.id,
      grams: winner.grams,
      pieces: winner.pieces,
    });
    return saved;
  }

  /**
   * Saves a dish as one product entry per dish line, as the log screen's dish prefill does (R-007), each with its
   * assistant_marks row. No whole-dish entry is made. Throws DishPickRefused when the dish or a line is refused, and
   * the errors of addEntry for the day.
   */
  async addDish(deps: PlanRouteDeps, dishId: string, meal: Meal, day?: string): Promise<StoredEntry[]> {
    const forDay = day ?? this.day;
    const { handle, tx } = await this.entryTx(forDay);
    const saved = await dishPickWork(deps, dishId, meal, tx);
    for (const entry of saved) {
      await handle.markEntry(entry.id);
      this.savedIds.push(entry.id);
      this.undoRecords.push({ kind: "entry_created", day: forDay, entry_id: entry.id });
    }
    return saved;
  }

  /**
   * Saves a stated memory in the message's transaction and records its inverse, a created memory that an undo deletes
   * (ADR-036/C-003). It touches no entry, so a closed day never stops it.
   */
  async saveMemory(
    text: string,
    origin: StoredMemory["origin"] = "stated",
    patternKey?: string,
  ): Promise<StoredMemory> {
    const handle = await this.open();
    // The count is read under the memory lock, in this transaction, so two messages cannot pass the limit (ADR-036/C-002).
    await handle.lockMemories();
    if ((await handle.listMemories()).length >= MEMORY_LIMIT) throw new MemoryLimitError();
    const saved = await handle.saveMemory(text, this.at, origin, patternKey);
    this.savedMemories.push(saved);
    this.undoRecords.push({ kind: "memory_created", memory_id: saved.id });
    return saved;
  }

  /**
   * The pattern keys the Owner dismissed, as this message sees them: through the open transaction when the message
   * already wrote, else as committed (ADR-056/C-003). It opens no transaction.
   */
  async dismissedPatterns(): Promise<string[]> {
    if (this.session !== undefined) return (await this.open()).listDismissedPatterns();
    return this.store.listDismissedPatterns();
  }

  /** True once this message saved, replaced or forgot a memory: the message's one memory change is taken (R-038). */
  memoryChanged(): boolean {
    return this.savedMemories.length > 0 || this.replacedMemories.length > 0 || this.forgotten.length > 0;
  }

  /** True when the message's one memory change is a noticed save and nothing else (ADR-057/C-002). */
  holdsNoticedSave(): boolean {
    const [only] = this.savedMemories;
    return (
      this.savedMemories.length === 1 &&
      only?.origin === "noticed" &&
      this.replacedMemories.length === 0 &&
      this.forgotten.length === 0
    );
  }

  /**
   * Undoes this message's noticed save in the same transaction, with its inverse, so a stated change can take the slot
   * (ADR-057/C-002). The pattern records no dismissal and may be offered in a later message. Returns false, changing
   * nothing, when the message holds no noticed save. `after` is true when the stated change was already made, so the
   * noticed save is no longer the only change.
   */
  async dropNoticedSave(after = false): Promise<boolean> {
    if (!after && !this.holdsNoticedSave()) return false;
    const dropped = this.savedMemories.find((memory) => memory.origin === "noticed");
    if (dropped === undefined) return false;
    const handle = await this.open();
    await handle.deleteMemory(dropped.id);
    this.savedMemories.splice(this.savedMemories.indexOf(dropped), 1);
    const at = this.undoRecords.findIndex((record) => record.kind === "memory_created" && record.memory_id === dropped.id);
    if (at >= 0) this.undoRecords.splice(at, 1);
    return true;
  }

  /**
   * Saves a new memory and deletes the old one in the message's transaction, so both happen or neither does, and records
   * the inverse (ADR-036/C-003). Returns undefined when the old memory is not there; nothing is then changed.
   */
  async replaceMemory(text: string, oldId: string): Promise<{ saved: StoredMemory; old: StoredMemory } | undefined> {
    const handle = await this.open();
    await handle.lockMemories();
    const old = (await handle.listMemories()).find((memory) => memory.id === oldId);
    if (!old) return undefined;
    const saved = await handle.saveMemory(text, this.at);
    await handle.deleteMemory(old.id);
    const done = { saved, old };
    this.replacedMemories.push(done);
    this.undoRecords.push({
      kind: "memory_replaced",
      memory_id: saved.id,
      old: { id: old.id, text: old.text, origin: old.origin, created_at: old.created_at.toISOString() },
    });
    return done;
  }

  /**
   * Records the pending conflict of this message's reply: the memories its question names (ADR-036/C-005). It is stored
   * with the reply's undo rows, so the next message finds it on the newest reply of today. It changes no memory.
   */
  askConflict(memoryIds: string[]): void {
    this.askedMemoryIds = memoryIds;
    this.undoRecords.push({ kind: "conflict_asked", memory_ids: memoryIds });
  }

  /**
   * The memory ids of the conflict the newest reply of today's conversation asked about, or [] when that reply asked none
   * (or was undone). A replace is allowed only for a memory named here (ADR-036/C-005).
   */
  async pendingConflict(): Promise<string[]> {
    const records = await this.newestReplyRecords();
    return records.flatMap((record) => (record.kind === "conflict_asked" ? record.memory_ids : []));
  }

  /** The undo records of the newest reply of today's conversation; [] when there is none or it was undone. */
  private async newestReplyRecords(): Promise<UndoRecord[]> {
    return (await this.newestReply())?.records ?? [];
  }

  /** The newest reply of today's conversation and its undo records; undefined when there is none or it was undone. */
  private async newestReply(): Promise<{ id: string; records: UndoRecord[] } | undefined> {
    const newest = this.undoReplyIds[this.undoReplyIds.length - 1];
    if (newest === undefined) return undefined;
    const { rows, undone } = await (await this.open()).readUndo([newest]);
    if (undone.includes(newest)) return undefined;
    return { id: newest, records: rows.filter((row) => row.reply_id === newest).map((row) => row.record) };
  }

  /**
   * Records the memories this reply used, as the model reported them (ADR-053/C-001). Every id must be a memory that
   * exists as this message sees it; with any other id nothing is recorded and the unknown ids come back. No undo record:
   * it changes no data. A memory this same reply saves, replaces or forgets is left out when the reply is stored.
   */
  async reportUsedMemories(ids: readonly string[]): Promise<{ unknown: string[] }> {
    const known = new Set((await this.listMemories()).map((memory) => memory.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) return { unknown };
    for (const id of ids) {
      if (!this.reportedUsed.includes(id)) this.reportedUsed.push(id);
    }
    return { unknown: [] };
  }

  /**
   * The memories this reply used, in the order reported, without any memory the same reply saved, replaced or forgot
   * (ADR-053/C-002). On the reply that answers 'forget that' with the used-only refusal, the memories it names.
   */
  get usedMemoryIds(): string[] {
    if (this.onlyUsed.length > 0) return this.onlyUsed.map((memory) => memory.id);
    const touched = new Set<string>([
      ...this.savedMemories.map((memory) => memory.id),
      ...this.replacedMemories.flatMap((item) => [item.saved.id, item.old.id]),
      ...this.forgotten.map((memory) => memory.id),
    ]);
    return this.reportedUsed.filter((id) => !touched.has(id));
  }

  /** True when this message reported used memories that its reply must record (not the ones 'forget that' names). */
  recordsUsedMemories(): boolean {
    return this.onlyUsed.length === 0 && this.usedMemoryIds.length > 0;
  }

  /**
   * Records that this message's reply asks which memory to drop, because 100 are kept (ADR-036/C-002). It saves and
   * changes nothing; the next message's replace_memory may then name the memory the Owner chose.
   */
  askLimit(): void {
    if (this.askedLimit) return;
    this.askedLimit = true;
    this.undoRecords.push({ kind: "limit_asked" });
  }

  /**
   * Records that this message's reply asks which to keep, a planning note or the new fact (ADR-036/C-005). It saves and
   * changes nothing, and no tool writes the note.
   */
  askNoteConflict(): void {
    if (this.askedNote) return;
    this.askedNote = true;
    this.undoRecords.push({ kind: "note_conflict_asked" });
  }

  /** True when the newest reply of today asked which to keep, a planning note or the new fact (ADR-036/C-005). */
  async pendingNoteConflict(): Promise<boolean> {
    return (await this.newestReplyRecords()).some((record) => record.kind === "note_conflict_asked");
  }

  /** True when the newest reply of today asked which memory to drop at the limit (ADR-036/C-002). */
  async pendingLimit(): Promise<boolean> {
    return (await this.newestReplyRecords()).some((record) => record.kind === "limit_asked");
  }

  /**
   * 'Forget that' (ADR-036/C-003, REQ-032/AC-013, AC-014): deletes the memory the newest reply of today's conversation
   * saved, in this message's transaction, and records its inverse. Returns undefined, changing nothing, when that reply
   * saved none (or was undone, or its memory is already gone).
   */
  async forgetMemory(): Promise<StoredMemory | undefined> {
    const newest = await this.newestReply();
    const records = newest?.records ?? [];
    const ids = records.flatMap((record) =>
      record.kind === "memory_created" || record.kind === "memory_replaced" ? [record.memory_id] : [],
    );
    const id = ids[ids.length - 1];
    if (id === undefined) {
      // A newest reply that saved none and only used memories: nothing is deleted, and the memories that still exist are
      // named in their current text (REQ-032/AC-019). A used memory deleted since is not named (operator decision, TR-5).
      if (newest !== undefined) {
        const reader = await this.open();
        const used = new Set(await reader.readUsedMemories(newest.id));
        if (used.size > 0) this.onlyUsed = (await reader.listMemories()).filter((memory) => used.has(memory.id));
      }
      return undefined;
    }
    const handle = await this.open();
    const found = (await handle.listMemories()).find((memory) => memory.id === id);
    // 'Forget that' records the pattern key of a noticed memory as dismissed in this transaction (ADR-056/C-002, R-037).
    if (!found || !(await handle.deleteMemoryDismissing(id, this.at))) return undefined;
    this.forgotten.push(found);
    this.undoRecords.push({
      kind: "memory_forgotten",
      memory: {
        id: found.id,
        text: found.text,
        origin: found.origin,
        created_at: found.created_at.toISOString(),
        ...(found.pattern_key ? { pattern_key: found.pattern_key } : {}),
      },
    });
    return found;
  }

  /**
   * Every memory as this message sees it: through the open transaction when the message already wrote, so a memory it
   * just saved counts, else as committed. It opens no transaction, so a message that only reads writes nothing.
   */
  async listMemories(): Promise<StoredMemory[]> {
    if (this.session !== undefined) return (await this.open()).listMemories();
    return this.store.listMemories();
  }

  /** Saves one product with its shop_order and assistant_marks rows. Throws DuplicateProductError or a store error. */
  async addProduct(product: NewProduct): Promise<Product> {
    const handle = await this.open();
    const saved = await handle.addProduct(product);
    this.savedProductIds.push(saved.id);
    this.undoRecords.push({ kind: "product_created", product_id: saved.id });
    return saved;
  }

  /**
   * Today's log entries as this message's open transaction sees them, in day order, so food the message just saved,
   * changed or undid counts (REQ-030/AC-008). Undefined when the message has no entry write on today's log: the committed
   * log is then the whole truth. It opens no transaction, so a message that only asks writes nothing.
   */
  async loggedToday(): Promise<StoredEntry[] | undefined> {
    if (this.session === undefined || !this.todayOpened) return undefined;
    const { tx } = await this.entryTx(this.day);
    return sortEntries((await tx.listCreated()).map((item) => item.entry));
  }

  /** True when this message wrote something that an undo could reverse, or undid a reply. */
  hasUndoRecords(): boolean {
    return this.undoRecords.length > 0;
  }

  /** True when the reply needs its id before the commit: it has undo rows or used memories to store with it. */
  needsReplyId(): boolean {
    return this.hasUndoRecords() || this.recordsUsedMemories();
  }

  /**
   * Writes the undo rows of this message with the id of its reply, in the same transaction, before the commit
   * (ADR-034/C-013, C-014). Call it once. A message with no undo records writes nothing.
   */
  async flushUndo(replyId: string): Promise<void> {
    const used = this.recordsUsedMemories() ? this.usedMemoryIds : [];
    if (this.undoRecords.length === 0 && used.length === 0) return;
    const handle = await this.open();
    if (this.undoRecords.length > 0) await handle.writeUndo(replyId, this.undoRecords);
    if (used.length > 0) await handle.writeUsedMemories(replyId, used);
  }

  /**
   * Reverses the newest reply of today's conversation that has undo records and is not undone yet (ADR-034/C-015).
   * Entries it created are removed, also when they were edited on a screen since; an entry deleted on a screen since is
   * reported as already gone and never recreated. A changed amount goes back to the amount before. Products it created
   * are soft-deleted, unless they were deleted or replaced since. A closed day refuses the whole undo and writes nothing,
   * so the reply stays undoable (R-013). The reply's own undid row is stored with the reply (flushUndo).
   */
  async undoLast(): Promise<UndoAnswer> {
    const handle = await this.open();
    const { rows, undone } = await handle.readUndo(this.undoReplyIds);
    const done = new Set(undone);
    // A question reverses nothing, so a reply that only asked is passed over (REQ-027).
    const reversible = rows.filter(
      (row) =>
        row.record.kind !== "conflict_asked" && row.record.kind !== "limit_asked" && row.record.kind !== "note_conflict_asked",
    );
    const target = [...this.undoReplyIds].reverse().find((id) => !done.has(id) && reversible.some((row) => row.reply_id === id));
    if (target === undefined) return { refusal: "nothing_to_undo" };
    const records = reversible.filter((row) => row.reply_id === target).map((row) => row.record);
    // One message logs to one day (ADR-046/C-015), so a reply's entry records all name the same day.
    const days = records.flatMap((record) =>
      record.kind === "entry_created" || record.kind === "amount_changed" || record.kind === "entry_removed"
        ? [record.day]
        : [],
    );
    const day = days[0];
    // A reply holds log rows or plan rows, never both: one message never mixes kinds (ADR-046/C-015).
    const entryKind: EntryKind = records.some(
      (record) => record.kind === "entry_removed" || (record.kind === "entry_created" && record.entry_kind === "plan"),
    )
      ? "plan"
      : "log";
    const answer: UndoneReply = {
      outcome: "removed",
      removed: [],
      alreadyGone: [],
      changedId: undefined,
      day,
      productIds: [],
      ...(entryKind === "plan" ? { entryKind: "plan" as const } : {}),
    };
    if (day !== undefined) {
      let tx: PlanTx;
      try {
        tx = (await this.entryTx(day, entryKind)).tx;
      } catch (error) {
        if (error instanceof DayClosedError) return { refusal: "day_closed", day };
        throw error;
      }
      for (const record of records) {
        if (record.kind === "entry_created") {
          if (await tx.remove(record.entry_id)) answer.removed.push(record.entry_id);
          else answer.alreadyGone.push(record.entry_id);
        } else if (record.kind === "entry_removed") {
          const back = await tx.add({
            meal: record.meal,
            product_id: record.product_id,
            dish_id: null,
            grams: record.grams,
            pieces: record.pieces,
            from_dish_id: null,
          });
          (answer.restored ??= []).push(back.id);
        } else if (record.kind === "amount_changed") {
          if (await tx.setAmount(record.entry_id, { grams: record.grams, pieces: record.pieces })) {
            answer.changedId = record.entry_id;
          } else {
            answer.alreadyGone.push(record.entry_id);
          }
        }
      }
    }
    for (const record of records) {
      if (record.kind === "product_created" && (await handle.softDeleteProduct(record.product_id, this.at))) {
        answer.productIds.push(record.product_id);
      }
      if (record.kind === "memory_created" && (await handle.deleteMemory(record.memory_id))) {
        (answer.memoryIds ??= []).push(record.memory_id);
      }
      if (record.kind === "memory_replaced" && (await handle.deleteMemory(record.memory_id))) {
        (answer.memoryIds ??= []).push(record.memory_id);
        await handle.restoreMemory({ ...record.old, created_at: new Date(record.old.created_at) });
      }
      if (record.kind === "memory_forgotten") {
        await handle.restoreMemory({ ...record.memory, created_at: new Date(record.memory.created_at) });
        (answer.memoryRestoredIds ??= []).push(record.memory.id);
      }
    }
    this.undoRecords.push({ kind: "undid", reply_id: target });
    if (answer.changedId !== undefined) answer.outcome = "changed";
    else if (answer.removed.length > 0) answer.outcome = answer.alreadyGone.length > 0 ? "removed_some_gone" : "removed";
    else if (answer.alreadyGone.length > 0) answer.outcome = "already_gone";
    this.undone = answer;
    return { done: answer };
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
