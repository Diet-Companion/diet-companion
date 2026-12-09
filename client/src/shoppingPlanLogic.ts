// Shopping plan screen state (REQ-018). Pure transitions with the api injected.
// The client computes nothing (ADR-027/C-008, ADR-029/C-002): totals, differences, dates and amounts
// are shown as the server returned them. Only the weekday and month names are looked up for display.

import type { ShoppingApi, ShoppingPlan } from "./shoppingApi";

export interface ShoppingFailure {
  code: string | null;
  message: string | null;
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
