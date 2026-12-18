import type { PlanRouteDeps } from "../plan.js";
import { MEALS, type Meal, type PlanTx, type StoredEntry } from "../plan-store.js";
import { buildSheetParts, type DayResult } from "../totals.js";

/** The proposed plans one message may check; after that plan_today refuses and the model answers (REQ-028). */
export const MAX_PLAN_PROPOSALS = 5;

/** What a day already holds, as planning sees it. */
export interface PlanState {
  /** The meals with no logged entry and no planned entry, in day order: the meals that are planned (REQ-028/AC-017). */
  open: Meal[];
  /**
   * The entries every total starts from: all logged entries, and the planned entries of the meals that have no logged
   * entry (a logged meal stands for itself, so its plan is not counted twice).
   */
  base: StoredEntry[];
  /** The logged entries alone: R-035 looks at these. */
  logged: StoredEntry[];
}

/** The state of a day from its logged and its planned entries. */
export function planState(logged: readonly StoredEntry[], planned: readonly StoredEntry[]): PlanState {
  const loggedMeals = new Set(logged.map((entry) => entry.meal));
  const taken = new Set<Meal>([...loggedMeals, ...planned.map((entry) => entry.meal)]);
  return {
    open: MEALS.filter((meal) => !taken.has(meal)),
    base: [...logged, ...planned.filter((entry) => !loggedMeals.has(entry.meal))],
    logged: [...logged],
  };
}

/**
 * The nutrients whose range maximum the logged totals of the day reach or exceed (R-035, R-012 rounding): a total below
 * the maximum, for example 129 g against 130 g, does not count. Only the three nutrients that have a range can be listed.
 */
export async function maximumsReached(deps: PlanRouteDeps, day: string, state: PlanState): Promise<string[]> {
  const logged = await resultOf(deps, day, state.logged);
  return logged.nutrients.filter((n) => n.maximum !== null && n.total >= n.maximum).map((n) => n.nutrient);
}

/** The committed state of a day, with whether the day is closed. Only for reads that no write of the message precedes. */
export async function readPlanState(deps: PlanRouteDeps, day: string): Promise<PlanState & { closed: boolean }> {
  const log = await deps.plans.read(day, "log");
  const plan = await deps.plans.read(day, "plan");
  return { ...planState(log.entries, plan.entries), closed: log.closed };
}

/** The state of the day as the message's open plan transaction sees it (the day row is locked). */
export async function readPlanStateIn(tx: PlanTx): Promise<PlanState> {
  const logged: StoredEntry[] = [];
  const planned: StoredEntry[] = [];
  for (const meal of MEALS) {
    logged.push(...(await tx.list(meal, "log")));
    planned.push(...(await tx.list(meal, "plan")));
  }
  return planState(logged, planned);
}

/** The day result of some entries of an open day, through the one totals function (ADR-044/C-002, R-012). */
export async function resultOf(deps: PlanRouteDeps, day: string, entries: readonly StoredEntry[]): Promise<DayResult> {
  return (await buildSheetParts(deps, day, entries, false)).result;
}
