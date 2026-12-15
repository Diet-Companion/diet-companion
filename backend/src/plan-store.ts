/** The five meals of a day, in day order (IF-001@1.5.0 Meal). */
export const MEALS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"] as const;
export type Meal = (typeof MEALS)[number];

export function isMeal(value: unknown): value is Meal {
  return typeof value === "string" && (MEALS as readonly string[]).includes(value);
}

/** Plan rows and log rows share one table, told apart by kind (ADR-017/C-001). */
export type EntryKind = "plan" | "log";

/** One entry as saved (ADR-017/C-001). Exactly one of product_id and dish_id; a product row has one amount. */
export interface StoredEntry {
  id: string;
  meal: Meal;
  /** Order within the meal; a removal leaves a gap and the others keep their order. */
  position: number;
  product_id: string | null;
  dish_id: string | null;
  grams: number | null;
  pieces: number | null;
  from_dish_id: string | null;
  /** True when an assistant_marks row names the entry (ADR-034/C-016). Set by day reads only; absent for every other entry. */
  by_assistant?: boolean;
}

/** An entry to add. The store generates the id and takes the next position in the day and meal (ADR-017/C-002). */
export type NewStoredEntry = Omit<StoredEntry, "id" | "position" | "by_assistant">;

/** The day is closed, so nothing about it changes (R-013, ADR-019/C-002, IF-001 day.closed). */
export class DayClosedError extends Error {}

/** Orders entries by meal in day order, then by position. */
export function sortEntries(entries: readonly StoredEntry[]): StoredEntry[] {
  return [...entries].sort((a, b) => MEALS.indexOf(a.meal) - MEALS.indexOf(b.meal) || a.position - b.position);
}

/** The edited flag of each suggested plan entry, by entry id. An entry with no tracking row is not in it. */
export type SuggestedFlags = Readonly<Record<string, boolean>>;

export interface SuggestionMark {
  suggested: boolean;
  edited: boolean;
  /** A later suggestion may replace the entry: its tracking row exists and edited is false. */
  replaceable: boolean;
}

/**
 * The one function that decides what a suggested-entry row means (ADR-032/C-004). `edited` is the row's flag, or
 * undefined when the entry has no row. The apply and the suggested and edited fields of Entry both use it.
 */
export function suggestionMark(edited: boolean | undefined): SuggestionMark {
  return { suggested: edited !== undefined, edited: edited === true, replaceable: edited === false };
}

/** The entries of one meal that a later suggestion may replace (ADR-031/C-006). */
export function replaceableEntries(entries: readonly StoredEntry[], flags: SuggestedFlags | undefined): StoredEntry[] {
  return entries.filter((entry) => suggestionMark(flags?.[entry.id]).replaceable);
}

/** The meals a suggestion can fill: no entries, or at least one unedited suggested entry (ADR-031/C-005). */
export function fillableMeals(entries: readonly StoredEntry[], flags: SuggestedFlags | undefined): Meal[] {
  return MEALS.filter((meal) => {
    const own = entries.filter((entry) => entry.meal === meal);
    return own.length === 0 || replaceableEntries(own, flags).length > 0;
  });
}

/** What a change may do while the day row is locked. It acts on the rows of one day and one kind only. */
export interface PlanTx {
  /** Adds an entry with a new id at the next position of its meal. */
  add(entry: NewStoredEntry): Promise<StoredEntry>;
  /** Adds a plan entry and its suggested_entries row (edited false) in the same transaction (ADR-032/C-002). Plan changes only. */
  addSuggested(entry: NewStoredEntry): Promise<StoredEntry>;
  /** An entry of this day by id, or undefined. */
  find(id: string): Promise<StoredEntry | undefined>;
  /**
   * Sets the amount of a product entry (A-038). When the entry has a suggested_entries row, edited becomes true in the
   * same transaction, also for the same amount (ADR-032/C-003). Undefined when not found.
   */
  setAmount(id: string, amount: { grams: number | null; pieces: number | null }): Promise<StoredEntry | undefined>;
  /** Deletes the row (A-039), and its suggested_entries row. False when not found. */
  remove(id: string): Promise<boolean>;
  /** The entries of this day and meal in position order, of the kind of this change unless another kind is named. */
  list(meal: Meal, kind?: EntryKind): Promise<StoredEntry[]>;
  /**
   * Every entry of this day and of the kind of this change, in no set order, with the time it was saved (day_entries.created_at).
   * Read by the assistant to find the entry saved last. The time is never put in a response.
   */
  listCreated(): Promise<Array<{ entry: StoredEntry; created_at: Date }>>;
  /** The edited flags of the suggested plan entries of this day and meal. */
  suggestions(meal: Meal): Promise<Record<string, boolean>>;
}

/** One day of the plan or log as read: whether the day is closed, and its entries in meal and position order. */
export interface PlanDay {
  closed: boolean;
  entries: StoredEntry[];
  /** Plan reads only: the edited flag of each suggested entry. Absent when the day has no suggested entry. */
  suggested?: Record<string, boolean>;
}

/** Storage seam for the day plan and log. Only CMP-002 reaches the database (ADR-003/C-002). */
export interface PlanStore {
  /** The entries of any day, of one kind (plan by default). A day with no row is open and empty. Reads work on a closed day (ADR-019/C-002). */
  read(day: string, kind?: EntryKind): Promise<PlanDay>;
  /**
   * Runs `work` in one transaction (ADR-017/C-004). The day row is inserted if missing, then locked, and
   * DayClosedError is thrown before `work` runs when closed_at is set (ADR-019/C-001, C-002). Anything thrown by
   * `work` rolls everything back, including a day row made by this call, so a refused change saves nothing.
   * `at` is the creation time of the rows; the caller takes it from its clock. `kind` is the kind of rows the
   * change acts on (plan by default).
   */
  mutate<T>(day: string, at: Date, work: (tx: PlanTx) => Promise<T>, kind?: EntryKind): Promise<T>;
}
