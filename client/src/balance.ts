// Pure logic of the daily balance input (REQ-018/AC-011): state, the typed sum and one save.
// The server decides what a valid balance is (ADR-027/C-007); the client only shows the answer.

import { MEALS, MEAL_LABELS, type BalanceApi, type DailyBalance, type Meal, type ShareInput, type ShareSet } from "./balanceApi";
import type { Nutrient } from "./targetsApi";

export type BalanceErrorCode =
  | "balance.share_invalid"
  | "balance.sum_not_100"
  | "balance.shares_missing"
  | "balance.nutrient_unknown"
  | "balance.failed";

export interface BalanceError {
  code: BalanceErrorCode;
  sum: number | null;
  meals: Meal[];
}

export type ShareFields = Record<Meal, string>;

export interface BalanceState {
  fields: Record<Nutrient, ShareFields>;
  errors: Record<Nutrient, BalanceError | null>;
  saved: Record<Nutrient, boolean>;
}

function fieldsFrom(shares: ShareSet | null): ShareFields {
  if (shares === null) {
    return { breakfast: "", brunch: "", lunch: "", afternoon_snack: "", dinner: "" };
  }
  return {
    breakfast: String(shares.breakfast),
    brunch: String(shares.brunch),
    lunch: String(shares.lunch),
    afternoon_snack: String(shares.afternoon_snack),
    dinner: String(shares.dinner),
  };
}
/** Saved shares fill the fields; a nutrient with none saved stays empty. */
export function stateFromBalance(balance: DailyBalance): BalanceState {
  return {
    fields: {
      calories: fieldsFrom(balance.calories),
      protein: fieldsFrom(balance.protein),
      fat: fieldsFrom(balance.fat),
    },
    errors: { calories: null, protein: null, fat: null },
    saved: { calories: false, protein: false, fat: false },
  };
}

export function setShare(state: BalanceState, nutrient: Nutrient, meal: Meal, value: string): BalanceState {
  return {
    ...state,
    fields: { ...state.fields, [nutrient]: { ...state.fields[nutrient], [meal]: value } },
    saved: { ...state.saved, [nutrient]: false },
  };
}

/** The running sum of what is typed. A field that is empty or not a whole number counts as 0. */
export function typedSum(fields: ShareFields): number {
  let sum = 0;
  for (const meal of MEALS) {
    const text = fields[meal].trim();
    if (/^\d+$/.test(text)) sum += Number(text);
  }
  return sum;
}

/** All five shares as typed. An empty or unreadable field is sent as null; the server refuses it. */
export function toInput(fields: ShareFields): ShareInput {
  const read = (text: string): number | null => {
    const t = text.trim();
    if (t === "") return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  return {
    breakfast: read(fields.breakfast),
    brunch: read(fields.brunch),
    lunch: read(fields.lunch),
    afternoon_snack: read(fields.afternoon_snack),
    dinner: read(fields.dinner),
  };
}
export function errorText(error: BalanceError): string {
  const names = error.meals.map((m) => MEAL_LABELS[m]).join(", ");
  switch (error.code) {
    case "balance.share_invalid":
      return `Each share must be a whole number from 0 to 100. Check: ${names}. Nothing was saved.`;
    case "balance.sum_not_100":
      return `The shares add up to ${error.sum ?? 0}, not 100. Nothing was saved.`;
    case "balance.shares_missing":
      return `Enter a share for every meal. Missing: ${names}. Nothing was saved.`;
    case "balance.nutrient_unknown":
      return "Only calories, protein and fat have a balance. Nothing was saved.";
    default:
      return "The balance could not be saved. Try again.";
  }
}

export type LoadResult = { kind: "ok"; state: BalanceState } | { kind: "unauthorized" } | { kind: "failed" };

export async function loadBalance(api: BalanceApi): Promise<LoadResult> {
  const result = await api.getDailyBalance();
  if (result.kind === "ok") return { kind: "ok", state: stateFromBalance(result.balance) };
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  return { kind: "failed" };
}

export type SaveResult = { kind: "unauthorized" } | { kind: "state"; state: BalanceState };

function withError(state: BalanceState, nutrient: Nutrient, error: BalanceError): BalanceState {
  return {
    ...state,
    errors: { ...state.errors, [nutrient]: error },
    saved: { ...state.saved, [nutrient]: false },
  };
}
/** Sends the five shares of one nutrient only. A refusal keeps every typed value. */
export async function saveBalance(api: BalanceApi, state: BalanceState, nutrient: Nutrient): Promise<SaveResult> {
  const result = await api.setDailyBalance(nutrient, { shares: toInput(state.fields[nutrient]) });
  switch (result.kind) {
    case "unauthorized":
      return { kind: "unauthorized" };
    case "ok":
      return {
        kind: "state",
        state: {
          fields: { ...state.fields, [nutrient]: fieldsFrom(result.shares) },
          errors: { ...state.errors, [nutrient]: null },
          saved: { ...state.saved, [nutrient]: true },
        },
      };
    case "share_invalid":
      return { kind: "state", state: withError(state, nutrient, { code: result.code, sum: null, meals: result.invalid }) };
    case "sum_not_100":
      return { kind: "state", state: withError(state, nutrient, { code: result.code, sum: result.sum, meals: [] }) };
    case "shares_missing":
      return { kind: "state", state: withError(state, nutrient, { code: result.code, sum: null, meals: result.missing }) };
    case "nutrient_unknown":
      return { kind: "state", state: withError(state, nutrient, { code: result.code, sum: null, meals: [] }) };
    default:
      return { kind: "state", state: withError(state, nutrient, { code: "balance.failed", sum: null, meals: [] }) };
  }
}
