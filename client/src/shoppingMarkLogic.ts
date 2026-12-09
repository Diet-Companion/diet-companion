// Marking entries (REQ-020/AC-003 to AC-006). Pure transitions with the api injected.
// The returned plan replaces the shown one; status and ended are never worked out here (ADR-029/C-002).

import type { EntryResult, MarkStatus, ShoppingMarkApi } from "./shoppingApi";
import type { PlanOutcome, PlanState, ShoppingFailure } from "./shoppingPlanLogic";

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
  if (result.kind === "ok") {
    return { kind: "state", state: { known: true, plan: result.plan, confirming: false, error: null } };
  }
  return { kind: "state", state: { ...state, confirming: false, error: failureOf(result) } };
}

function markable(state: PlanState): boolean {
  return state.known && state.plan !== null;
}

/** Marks one entry bought or cancelled. Only the returned plan decides what every row shows. */
export async function markEntry(
  api: ShoppingMarkApi,
  state: PlanState,
  entryId: string,
  status: MarkStatus,
): Promise<PlanOutcome> {
  if (!markable(state)) return { kind: "state", state };
  return settle(state, await api.markShoppingEntry(entryId, status));
}

/** Undoes the stored mark of one entry. */
export async function unmarkEntry(api: ShoppingMarkApi, state: PlanState, entryId: string): Promise<PlanOutcome> {
  if (!markable(state)) return { kind: "state", state };
  return settle(state, await api.unmarkShoppingEntry(entryId));
}
