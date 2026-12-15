import { type DayCloser, type DayRange } from "./day-close.js";
import {
  DayClosedError,
  sortEntries,
  type EntryKind,
  type Meal,
  type NewStoredEntry,
  type PlanDay,
  type PlanStore,
  type PlanTx,
  type StoredEntry,
} from "./plan-store.js";

interface Row {
  day: string;
  kind: EntryKind;
  entry: StoredEntry;
  /** The time the entry was saved, as day_entries.created_at holds it. Kept through an amount change. */
  at: Date;
}

/** A fake PlanStore (and DayCloser) for unit tests. It follows the contract of PlanStore, including the rollback on a throw. */
export class InMemoryPlanStore implements PlanStore, DayCloser {
  private rows: Row[] = [];
  /** The suggested_entries rows: entry id to edited. Replaced, never edited in place. */
  private tracking: ReadonlyMap<string, boolean> = new Map();
  /** The assistant_marks rows of entries (ADR-034/C-016). Replaced, never edited in place. */
  private assistantIds: ReadonlySet<string> = new Set();
  private readonly days = new Map<string, { closed_at: Date | null }>();
  private readonly ranges = new Map<string, DayRange[]>();

  constructor(private readonly newId: () => string) {}

  /** Test seed: marks a day closed without stored ranges (ADR-019/C-002). Closing for real goes through closeDay. */
  seedClosed(day: string, at: Date = new Date(0)): void {
    this.days.set(day, { closed_at: at });
  }

  /** Adds the assistant_marks row of an entry and returns the step that takes it back (ADR-034/C-016). */
  markAssistant(id: string): () => void {
    this.assistantIds = new Set([...this.assistantIds, id]);
    return () => {
      const next = new Set(this.assistantIds);
      next.delete(id);
      this.assistantIds = next;
    };
  }

  async read(day: string, kind: EntryKind = "plan"): Promise<PlanDay> {
    const entries = sortEntries(this.rows.filter((r) => r.day === day && r.kind === kind).map((r) => r.entry)).map(
      (entry): StoredEntry => (this.assistantIds.has(entry.id) ? { ...entry, by_assistant: true } : entry),
    );
    const suggested: Record<string, boolean> = {};
    if (kind === "plan") {
      for (const entry of entries) {
        const edited = this.tracking.get(entry.id);
        if (edited !== undefined) suggested[entry.id] = edited;
      }
    }
    return {
      closed: this.days.get(day)?.closed_at != null,
      entries,
      ...(Object.keys(suggested).length > 0 ? { suggested } : {}),
    };
  }

  async closeDay(day: string, at: Date, resolveRanges: () => Promise<DayRange[]>): Promise<void> {
    if (this.days.get(day)?.closed_at != null) throw new DayClosedError();
    const hadDay = this.days.has(day);
    if (!hadDay) this.days.set(day, { closed_at: null });
    try {
      const resolved = await resolveRanges();
      if (this.days.get(day)?.closed_at != null) throw new DayClosedError();
      this.ranges.set(
        day,
        resolved.map((r) => ({ ...r })),
      );
      this.days.set(day, { closed_at: at });
    } catch (error) {
      if (!hadDay) this.days.delete(day);
      throw error;
    }
  }

  async closedAt(day: string): Promise<Date | null> {
    return this.days.get(day)?.closed_at ?? null;
  }

  async closedRanges(day: string): Promise<DayRange[]> {
    return (this.ranges.get(day) ?? []).map((r) => ({ ...r }));
  }

  async closedDays(from: string, before: string): Promise<string[]> {
    return [...this.days.entries()]
      .filter(([day, row]) => row.closed_at != null && day >= from && day < before)
      .map(([day]) => day)
      .sort();
  }

  async firstRecordedDay(): Promise<string | undefined> {
    return [...this.days.keys()].sort()[0];
  }

  async mutate<T>(day: string, at: Date, work: (tx: PlanTx) => Promise<T>, kind: EntryKind = "plan"): Promise<T> {
    if (this.days.get(day)?.closed_at != null) throw new DayClosedError();
    // Every write of this change records its own undo step. A throw runs them in reverse, so a write that another change
    // made while this one was waiting (a screen entry during an assistant message) stays.
    const undo: Array<() => void> = [];
    const hadDay = this.days.has(day);
    if (!hadDay) this.days.set(day, { closed_at: null });
    try {
      return await work(this.tx(day, kind, undo, at));
    } catch (error) {
      for (const step of undo.reverse()) step();
      if (!hadDay && this.days.get(day)?.closed_at == null && !this.rows.some((r) => r.day === day)) {
        this.days.delete(day);
      }
      throw error;
    }
  }

  private tx(day: string, kind: EntryKind, undo: Array<() => void>, at: Date): PlanTx {
    const own = (r: Row): boolean => r.day === day && r.kind === kind;
    const track = (id: string, value: boolean | undefined): void => {
      const previous = this.tracking.get(id);
      undo.push(() => {
        const restored = new Map(this.tracking);
        if (previous === undefined) restored.delete(id);
        else restored.set(id, previous);
        this.tracking = restored;
      });
      const next = new Map(this.tracking);
      if (value === undefined) next.delete(id);
      else next.set(id, value);
      this.tracking = next;
    };
    const tx: PlanTx = {
      add: async (entry: NewStoredEntry): Promise<StoredEntry> => {
        const same = this.rows.filter((r) => own(r) && r.entry.meal === entry.meal);
        const position = same.reduce((max, r) => Math.max(max, r.entry.position + 1), 0);
        const saved: StoredEntry = { ...entry, id: this.newId(), position };
        const row: Row = { day, kind, entry: saved, at };
        this.rows = [...this.rows, row];
        undo.push(() => {
          this.rows = this.rows.filter((r) => r !== row);
        });
        return saved;
      },
      addSuggested: async (entry: NewStoredEntry): Promise<StoredEntry> => {
        if (kind !== "plan") throw new Error("only a plan entry can be suggested");
        const saved = await tx.add(entry);
        track(saved.id, false);
        return saved;
      },
      find: async (id: string): Promise<StoredEntry | undefined> => this.rows.find((r) => own(r) && r.entry.id === id)?.entry,
      setAmount: async (id, amount): Promise<StoredEntry | undefined> => {
        const found = this.rows.find((r) => own(r) && r.entry.id === id);
        if (!found) return undefined;
        const changed: StoredEntry = { ...found.entry, grams: amount.grams, pieces: amount.pieces };
        const next: Row = { day, kind, entry: changed, at: found.at };
        this.rows = this.rows.map((r) => (r === found ? next : r));
        undo.push(() => {
          this.rows = this.rows.map((r) => (r === next ? found : r));
        });
        if (this.tracking.has(id)) track(id, true);
        return changed;
      },
      remove: async (id: string): Promise<boolean> => {
        const found = this.rows.find((r) => own(r) && r.entry.id === id);
        if (!found) return false;
        this.rows = this.rows.filter((r) => r !== found);
        undo.push(() => {
          this.rows = [...this.rows, found];
        });
        if (this.tracking.has(id)) track(id, undefined);
        return true;
      },
      list: async (meal: Meal, other: EntryKind = kind): Promise<StoredEntry[]> =>
        sortEntries(this.rows.filter((r) => r.day === day && r.kind === other && r.entry.meal === meal).map((r) => r.entry)),
      listCreated: async () => this.rows.filter(own).map((r) => ({ entry: r.entry, created_at: r.at })),
      suggestions: async (meal: Meal): Promise<Record<string, boolean>> => {
        const out: Record<string, boolean> = {};
        for (const r of this.rows) {
          if (r.day !== day || r.kind !== "plan" || r.entry.meal !== meal) continue;
          const edited = this.tracking.get(r.entry.id);
          if (edited !== undefined) out[r.entry.id] = edited;
        }
        return out;
      },
    };
    return tx;
  }
}
