// IF-001@2.0.0 log operations (REQ-014): getDayLog, addLogEntry, changeLogEntry, removeLogEntry,
// confirmMealAsPlanned, and addLogDishProducts (a dish prefills product entries, ADR-025); closeDay (REQ-011);
// listDays (REQ-016). Fetch and run id are injected.
// Types follow architecture/system/interfaces/IF-001/openapi-2.0.0.yaml; by_assistant follows openapi-2.3.0.yaml.

import type { FetchLike } from "./api";
import {
  isMeal,
  isRecord,
  messageOf,
  parseDayResult,
  parseEntry,
  parseMealTotals,
  refusal,
  refusedLines,
  type AmountInput,
  type DaySheetResult,
  type DishPickInput,
  type DishPickResult,
  type Meal,
  type MealTotals,
  type NewEntryInput,
  type PlanEntry,
  type PlanError,
  type RemoveResult,
} from "./planApi";

/** A log entry: the plan entry shape plus what the response gives for its weight and its product. */
export interface LogEntry extends PlanEntry {
  /** weight_grams of the response: grams, or pieces times the piece weight (REQ-014/AC-008). */
  weightGrams: number | null;
  /** The product's calories per 100 g as the response carries them, or null. */
  caloriesPer100: number | null;
  /** True only when the server sent by_assistant true: the assistant saved the entry (REQ-026/AC-003). Absent otherwise. */
  byAssistant?: boolean;
}

export interface LogMeal {
  meal: Meal;
  /** True when the plan of the day has entries for the meal (REQ-014/AC-013). */
  hasPlan: boolean;
  entries: LogEntry[];
  /** Meal totals as the server sent them (REQ-010/AC-013); present when the response has them. */
  totals?: MealTotals;
}

export interface LogDay {
  date: string;
  today: string;
  closed: boolean;
  editable: boolean;
  meals: LogMeal[];
  /** The log sheet's day result as the server sent it (REQ-010/AC-007); present when the response has it. */
  result?: DaySheetResult;
}

/** One day of the day list, as the server sent it (REQ-016/AC-004, AC-005). Never worked out from dates. */
export interface DayListItem {
  date: string;
  state: "open" | "closed";
  openPast: boolean;
  closedAt: string | null;
}

/** One page of listDays: the days newest first, and the before value of the next page (null at the end). */
export interface DayListPage {
  firstDayOfUse: string | null;
  items: DayListItem[];
  nextBefore: string | null;
}

type Problem =
  | { kind: "refused"; error: PlanError }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export type LogDayResult = { kind: "ok"; day: LogDay } | Exclude<Problem, { kind: "refused" }>;
export type LogDayListResult = { kind: "ok"; list: DayListPage } | Exclude<Problem, { kind: "refused" }>;
export type LogEntryResult = { kind: "ok"; entry: LogEntry } | Problem;
export type LogEntriesResult = { kind: "ok"; entries: LogEntry[] } | Problem;
/** closeDay: the closed day's log sheet, or a refusal (day.closed, close.day_out_of_range). */
export type LogCloseResult = { kind: "ok"; day: LogDay } | Problem;

/** addLogDishProducts: the added entries in dish line order, or a refusal with its refused lines. */
export type LogDishResult = DishPickResult<LogEntry>;

export interface LogApi {
  getDayLog(date: string): Promise<LogDayResult>;
  addLogEntry(date: string, input: NewEntryInput): Promise<LogEntryResult>;
  changeLogEntry(date: string, entryId: string, amount: AmountInput): Promise<LogEntryResult>;
  removeLogEntry(date: string, entryId: string): Promise<RemoveResult>;
  confirmMealAsPlanned(date: string, meal: Meal): Promise<LogEntriesResult>;
}

export interface LogDishApi {
  addLogDishProducts(date: string, input: DishPickInput): Promise<LogDishResult>;
}

export interface LogCloseApi {
  closeDay(date: string): Promise<LogCloseResult>;
}

/** listDays: GET /days?before=D&limit=N. The first page sends no before (REQ-016/AC-001). */
export interface LogListApi {
  listDays(before?: string, limit?: number): Promise<LogDayListResult>;
}

function parseLogEntry(raw: unknown): LogEntry | null {
  const base = parseEntry(raw);
  if (!base || !isRecord(raw)) return null;
  const product = isRecord(raw.product) ? raw.product : null;
  return {
    ...base,
    weightGrams: typeof raw.weight_grams === "number" ? raw.weight_grams : null,
    caloriesPer100: product !== null && typeof product.calories === "number" ? product.calories : null,
    ...(raw.by_assistant === true ? { byAssistant: true } : {}),
  };
}

function parseDay(raw: unknown): LogDay | null {
  if (!isRecord(raw) || typeof raw.date !== "string" || typeof raw.today !== "string") return null;
  if (typeof raw.closed !== "boolean" || typeof raw.editable !== "boolean" || !Array.isArray(raw.meals)) return null;
  const result = parseDayResult(raw.result);
  if (result === null) return null;
  const meals: LogMeal[] = [];
  for (const m of raw.meals) {
    if (!isRecord(m) || !isMeal(m.meal) || typeof m.has_plan !== "boolean" || !Array.isArray(m.entries)) return null;
    const entries = m.entries.map(parseLogEntry);
    if (entries.some((e) => e === null)) return null;
    const totals = parseMealTotals(m.totals);
    if (totals === null) return null;
    meals.push({ meal: m.meal, hasPlan: m.has_plan, entries: entries as LogEntry[], ...(totals ? { totals } : {}) });
  }
  return {
    date: raw.date,
    today: raw.today,
    closed: raw.closed,
    editable: raw.editable,
    meals,
    ...(result ? { result } : {}),
  };
}

function parseDayListItem(raw: unknown): DayListItem | null {
  if (!isRecord(raw) || typeof raw.date !== "string") return null;
  if (raw.state !== "open" && raw.state !== "closed") return null;
  if (typeof raw.open_past !== "boolean") return null;
  if (raw.closed_at !== null && typeof raw.closed_at !== "string") return null;
  return { date: raw.date, state: raw.state, openPast: raw.open_past, closedAt: raw.closed_at };
}

function parseDayList(raw: unknown): DayListPage | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  if (raw.next_before !== null && typeof raw.next_before !== "string") return null;
  const first = raw.first_day_of_use ?? null;
  if (first !== null && typeof first !== "string") return null;
  const items = raw.items.map(parseDayListItem);
  if (items.some((i) => i === null)) return null;
  return { firstDayOfUse: first, items: items as DayListItem[], nextBefore: raw.next_before };
}

function parseEntries(raw: unknown): LogEntry[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
  const entries = raw.entries.map(parseLogEntry);
  return entries.some((e) => e === null) ? null : (entries as LogEntry[]);
}

type Sent = { status: number; body: unknown } | null;

// What a reply that is not the expected success means.
function problem(r: Sent): Problem {
  if (!r) return { kind: "failed", message: null };
  if (r.status === 401) return { kind: "unauthorized" };
  const error = refusal(r.status, r.body);
  return error ? { kind: "refused", error } : { kind: "failed", message: messageOf(r.body) };
}

export function createLogApi(
  fetchFn: FetchLike,
  newRunId: () => string,
): LogApi & LogDishApi & LogCloseApi & LogListApi {
  async function send(method: string, path: string, body?: unknown): Promise<Sent> {
    try {
      const headers: Record<string, string> = { "X-Run-Id": newRunId() };
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await fetchFn(path, init);
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed };
    } catch {
      return null;
    }
  }

  async function entryResult(r: Sent, okStatus: number): Promise<LogEntryResult> {
    if (r && r.status === okStatus) {
      const entry = parseLogEntry(r.body);
      return entry ? { kind: "ok", entry } : { kind: "failed", message: null };
    }
    return problem(r);
  }

  const day = (date: string) => `/days/${encodeURIComponent(date)}/log`;
  const entryPath = (date: string, id: string) => `${day(date)}/entries/${encodeURIComponent(id)}`;

  return {
    async getDayLog(date) {
      const r = await send("GET", day(date));
      if (r && r.status === 200) {
        const parsed = parseDay(r.body);
        return parsed ? { kind: "ok", day: parsed } : { kind: "failed", message: null };
      }
      const p = problem(r);
      return p.kind === "refused" ? { kind: "failed", message: p.error.message } : p;
    },

    async listDays(before, limit) {
      const query: string[] = [];
      if (before !== undefined) query.push(`before=${encodeURIComponent(before)}`);
      if (limit !== undefined) query.push(`limit=${limit}`);
      const r = await send("GET", query.length > 0 ? `/days?${query.join("&")}` : "/days");
      if (r && r.status === 200) {
        const list = parseDayList(r.body);
        return list ? { kind: "ok", list } : { kind: "failed", message: null };
      }
      const p = problem(r);
      return p.kind === "refused" ? { kind: "failed", message: p.error.message } : p;
    },

    async addLogEntry(date, input) {
      return entryResult(await send("POST", `${day(date)}/entries`, input), 201);
    },

    async changeLogEntry(date, entryId, amount) {
      return entryResult(await send("PATCH", entryPath(date, entryId), amount), 200);
    },

    async removeLogEntry(date, entryId) {
      const r = await send("DELETE", entryPath(date, entryId));
      if (r && r.status === 204) return { kind: "ok" };
      return problem(r);
    },

    async confirmMealAsPlanned(date, meal) {
      const r = await send("POST", `${day(date)}/meals/${encodeURIComponent(meal)}/confirm`);
      if (r && r.status === 201) {
        const entries = parseEntries(r.body);
        return entries ? { kind: "ok", entries } : { kind: "failed", message: null };
      }
      return problem(r);
    },

    // Only {meal, dish_id} is sent (ADR-025/C-001); on 201 the added entries are read in the order sent.
    async addLogDishProducts(date, input) {
      const r = await send("POST", `${day(date)}/dish-products`, { meal: input.meal, dish_id: input.dish_id });
      if (r && r.status === 201) {
        const entries = parseEntries(r.body);
        return entries ? { kind: "ok", entries } : { kind: "failed", message: null };
      }
      const p = problem(r);
      if (p.kind !== "refused") return p;
      return { kind: "refused", error: p.error, lines: r ? refusedLines(r.body) : [] };
    },

    async closeDay(date) {
      const r = await send("POST", `/days/${encodeURIComponent(date)}/close`);
      if (r && r.status === 200) {
        const parsed = parseDay(r.body);
        return parsed ? { kind: "ok", day: parsed } : { kind: "failed", message: null };
      }
      return problem(r);
    },
  };
}
