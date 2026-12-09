// Shopping list screen state (REQ-019). The list is shown exactly as returned: no sorting, no grouping
// (ADR-027/C-006).

import type { ShoppingList, ShoppingListApi } from "./shoppingApi";

export type ListState =
  | { kind: "ok"; list: ShoppingList }
  | { kind: "no_plan" }
  | { kind: "error"; code: string | null };

export type ListOutcome = { kind: "unauthorized" } | { kind: "state"; state: ListState };

/** Reads the list each time the screen opens. A missing plan is its own state, not an error. */
export async function loadList(api: ShoppingListApi): Promise<ListOutcome> {
  const result = await api.getShoppingList();
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return { kind: "state", state: { kind: "ok", list: result.list } };
  if (result.kind === "no_plan") return { kind: "state", state: { kind: "no_plan" } };
  return { kind: "state", state: { kind: "error", code: result.code } };
}
