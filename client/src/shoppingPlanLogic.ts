// Shopping plan screen state (REQ-018, REQ-020). Pure transitions with the api injected.
// The client computes nothing (ADR-027/C-008, ADR-029/C-002): totals, differences, dates and amounts
// are shown as the server returned them. Only the weekday and month names are looked up for display.

import type {
  EntryAmount,
  EntryResult,
  PairResult,
  ShoppingApi,
  ShoppingEditApi,
  ShoppingEntry,
  ShoppingPairApi,
  ShoppingPlan,
} from "./shoppingApi";

export interface ShoppingFailure {
  code: string | null;
  message: string | null;
  /** The reasons of shopping.entry_invalid or shopping.pair_invalid, in the order the server sent them. */
  reasons?: string[];
}

export interface PlanState {
  /** False until the plan was read once; starting is not offered before that. */
  known: boolean;
  plan: ShoppingPlan | null;
  /** True while the Owner is asked to confirm replacing the current plan (R-027). */
  confirming: boolean;
  error: ShoppingFailure | null;
}

export type PlanOutcome = { kind: "unauthorized" } | { kind: "state"; state: PlanState };

export const UNKNOWN_STATE: PlanState = { known: false, plan: null, confirming: false, error: null };

function shown(plan: ShoppingPlan | null): PlanOutcome {
  return { kind: "state", state: { known: true, plan, confirming: false, error: null } };
}

function notRead(failure: ShoppingFailure): PlanOutcome {
  return { kind: "state", state: { known: false, plan: null, confirming: false, error: failure } };
}

/** Reads the plan each time the screen opens. A missing plan is the empty state, not an error. */
export async function loadPlan(api: ShoppingApi): Promise<PlanOutcome> {
  const result = await api.getShoppingPlan();
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return shown(result.plan);
  if (result.kind === "no_plan") return shown(null);
  return notRead({ code: result.code, message: result.message });
}

/** Starts a plan. A refusal keeps the plan that was shown and names the error. */
async function runStart(api: ShoppingApi, state: PlanState): Promise<PlanOutcome> {
  const result = await api.startShoppingPlan();
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return shown(result.plan);
  return {
    kind: "state",
    state: { ...state, confirming: false, error: { code: result.code, message: result.message } },
  };
}

/** The start button: with a plan shown it asks first (R-027); with none it starts at once. */
export async function pressStart(api: ShoppingApi, state: PlanState): Promise<PlanOutcome> {
  if (!state.known) return { kind: "state", state };
  if (state.plan !== null) {
    return { kind: "state", state: { ...state, confirming: true, error: null } };
  }
  return runStart(api, state);
}

/** The Owner confirmed replacing the plan. Without a pending confirmation nothing is sent. */
export async function confirmStart(api: ShoppingApi, state: PlanState): Promise<PlanOutcome> {
  if (!state.known || !state.confirming) return { kind: "state", state };
  return runStart(api, state);
}

export function cancelStart(state: PlanState): PlanState {
  return { ...state, confirming: false };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-12" as "Sat 12 Dec". Text that is not a date is returned as it is. */
export function shortDate(iso: string): string {
  const parts = iso.split("-").map(Number);
  const [y, m, d] = parts;
  if (parts.length !== 3 || y === undefined || m === undefined || d === undefined) return iso;
  if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return iso;
  const day = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const month = MONTHS[m - 1];
  if (day === undefined || month === undefined) return iso;
  return `${day} ${d} ${month}`;
}

/** The period of a plan from its own dates, never from the device clock (ADR-029/C-002). */
export function periodText(plan: ShoppingPlan): string {
  return `${shortDate(plan.starts_on)} – ${shortDate(plan.ends_on)}`;
}

// Editing entries (REQ-018/AC-006 to AC-008, REQ-020/AC-008, AC-013). The plan can be changed at any time;
// nothing here reads the clock or plan.ended.

export type AmountUnit = "grams" | "pieces";

/** What the Owner typed for a product to add. Kept after a refusal, cleared after a save. */
export interface AddDraft {
  productId: string;
  amount: string;
}

export const EMPTY_ADD: AddDraft = { productId: "", amount: "" };

/** The amount being changed on one entry. */
export interface EditDraft {
  entryId: string;
  amount: string;
}

export function unitOf(entry: ShoppingEntry): AmountUnit {
  return entry.pieces !== null ? "pieces" : "grams";
}

/** Opens the amount as stored: pieces for an entry counted by the piece, else grams. */
export function startEdit(entry: ShoppingEntry): EditDraft {
  const stored = entry.pieces !== null ? entry.pieces : (entry.grams ?? entry.weight_grams);
  return { entryId: entry.id, amount: String(stored) };
}

export const REASON_TEXT: Record<string, string> = {
  subject_missing: "Choose a product.",
  product_not_found: "That product was not found.",
  product_not_selectable: "That product cannot be chosen: it was deleted or replaced.",
  product_already_on_plan: "This product is already on the plan; change its amount instead.",
  amount_missing: "Enter an amount.",
  amount_invalid: "The amount must be a whole number of 1 or more.",
  piece_without_weight: "This product has no piece weight, so it cannot be counted by the piece.",
  // shopping.pair_invalid (IF-001@2.1.0#pairShoppingEntries, unpairShoppingEntries)
  same_entry: "An entry cannot be its own alternative.",
  partner_not_found: "The other entry is no longer on the plan.",
  already_paired: "One of these entries is already paired. Unpair it first.",
  no_protein: "This product has no protein, so it can't be sized as an alternative.",
  not_paired: "This entry is not paired with another entry.",
};

const REASON_FALLBACK = "The entry was refused. Nothing was changed.";

const CODE_TEXT: Record<string, string> = {
  "shopping.entry_not_found": "That entry is no longer on the plan. Nothing was changed.",
  "shopping.plan_not_found": "There is no shopping plan yet. Nothing was changed.",
  "shopping.pair_invalid": "The pairing was refused. Nothing was changed.",
};

/** A readable message per reason, or for a known code; null when the error has neither. */
export function refusalTexts(error: ShoppingFailure): string[] | null {
  if (error.reasons !== undefined && error.reasons.length > 0) {
    return error.reasons.map((r) => REASON_TEXT[r] ?? REASON_FALLBACK);
  }
  const text = error.code === null ? undefined : CODE_TEXT[error.code];
  return text === undefined ? null : [text];
}

function amountFrom(unit: AmountUnit, text: string): { amount: EntryAmount } | { reason: string } {
  const typed = text.trim();
  if (typed === "") return { reason: "amount_missing" };
  const n = Number(typed);
  if (!Number.isFinite(n)) return { reason: "amount_invalid" };
  return { amount: unit === "grams" ? { grams: n } : { pieces: n } };
}

function refused(state: PlanState, reasons: string[]): PlanOutcome {
  const error: ShoppingFailure = { code: "shopping.entry_invalid", message: null, reasons };
  return { kind: "state", state: { ...state, confirming: false, error } };
}

function failureOf(result: Exclude<EntryResult, { kind: "ok" } | { kind: "unauthorized" }>): ShoppingFailure {
  switch (result.kind) {
    case "invalid":
      return { code: "shopping.entry_invalid", message: result.message, reasons: result.reasons };
    case "entry_not_found":
      return { code: "shopping.entry_not_found", message: result.message };
    case "no_plan":
      return { code: "shopping.plan_not_found", message: result.message };
    case "failed":
      return { code: result.code, message: result.message };
  }
}

/** The returned plan replaces the shown one. A refusal keeps the plan and names the error. */
function settle(state: PlanState, result: EntryResult): PlanOutcome {
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return shown(result.plan);
  return { kind: "state", state: { ...state, confirming: false, error: failureOf(result) } };
}

function editable(state: PlanState): boolean {
  return state.known && state.plan !== null;
}

/** Adds the chosen product with the typed amount (REQ-018/AC-006, REQ-020/AC-008, AC-010, AC-012). */
export async function addEntry(
  api: ShoppingEditApi,
  state: PlanState,
  draft: AddDraft,
  unit: AmountUnit,
): Promise<PlanOutcome> {
  if (!editable(state)) return { kind: "state", state };
  const reasons: string[] = [];
  if (draft.productId === "") reasons.push("subject_missing");
  const parsed = amountFrom(unit, draft.amount);
  if ("reason" in parsed) reasons.push(parsed.reason);
  if (reasons.length > 0 || "reason" in parsed) return refused(state, reasons);
  return settle(state, await api.addShoppingEntry({ product_id: draft.productId, ...parsed.amount }));
}

/** Changes the amount of an entry (REQ-018/AC-008). */
export async function changeEntry(
  api: ShoppingEditApi,
  state: PlanState,
  entryId: string,
  text: string,
  unit: AmountUnit,
): Promise<PlanOutcome> {
  if (!editable(state)) return { kind: "state", state };
  const parsed = amountFrom(unit, text);
  if ("reason" in parsed) return refused(state, [parsed.reason]);
  return settle(state, await api.changeShoppingEntry(entryId, parsed.amount));
}

/** Removes an entry at once, with no confirmation (REQ-018/AC-007). */
export async function removeEntry(api: ShoppingEditApi, state: PlanState, entryId: string): Promise<PlanOutcome> {
  if (!editable(state)) return { kind: "state", state };
  return settle(state, await api.removeShoppingEntry(entryId));
}

// Alternatives (REQ-018/AC-013, AC-014, AC-032, AC-035). The server sizes the partner and decides which of the
// two counts; the client sends the two entry ids and shows the plan it gets back (ADR-027/C-008).

/** True when the entry is in a pair. */
export function isPaired(entry: ShoppingEntry): boolean {
  return entry.alternative !== undefined && entry.alternative !== null;
}

/** The entries the Owner can pick as the alternative of one entry: not the entry itself, not an entry already in a pair. */
export function pairOptions(plan: ShoppingPlan, entryId: string): ShoppingEntry[] {
  return plan.entries.filter((e) => e.id !== entryId && !isPaired(e));
}

/** The returned plan replaces the shown one. A refusal keeps the plan and names the code and reasons. */
function settlePair(state: PlanState, result: PairResult): PlanOutcome {
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return shown(result.plan);
  const error: ShoppingFailure =
    result.kind === "pair_invalid"
      ? { code: "shopping.pair_invalid", message: result.message, reasons: result.reasons }
      : failureOf(result);
  return { kind: "state", state: { ...state, confirming: false, error } };
}

/** Pairs an entry with the chosen other entry. Without a chosen partner nothing is sent. */
export async function pairEntries(
  api: ShoppingPairApi,
  state: PlanState,
  entryId: string,
  partnerId: string,
): Promise<PlanOutcome> {
  if (!editable(state) || partnerId === "") return { kind: "state", state };
  return settlePair(state, await api.pairShoppingEntries(entryId, partnerId));
}

/** Unpairs an entry and its alternative. */
export async function unpairEntry(api: ShoppingPairApi, state: PlanState, entryId: string): Promise<PlanOutcome> {
  if (!editable(state)) return { kind: "state", state };
  return settlePair(state, await api.unpairShoppingEntries(entryId));
}
