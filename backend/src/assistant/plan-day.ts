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

/**
 * Why no plan fits, as IF-001@2.5.0 AssistantReply carries it (REQ-028/AC-021, AC-028, AC-032, AC-033; ADR-048/C-001,
 * C-002; ADR-049/C-001). Suggestion is composed by the server: non-empty for protein_minimum_not_reachable, null otherwise.
 */
export type NoFitReason =
  | { reason: "maximum_already_reached"; nutrient: "calories" | "protein" | "fat"; suggestion: null }
  | { reason: "protein_minimum_not_reachable"; nutrient: "protein"; suggestion: string }
  | NoPlanFound;

/** No maximum is reached, the protein minimum is reachable, and still no plan fits the ranges (ADR-049/C-001). */
export interface NoPlanFound {
  reason: "no_plan_found";
  nutrient: null;
  suggestion: null;
}

/** The reason for no plan fits that is known before any proposal is checked. */
export type KnownNoFitReason = Exclude<NoFitReason, NoPlanFound>;

/** The third reason: set by plan_today when a checked proposal fits no range (ADR-049/C-001), never by the model's text. */
export const NO_PLAN_FOUND: NoPlanFound = { reason: "no_plan_found", nutrient: null, suggestion: null };

/** The order the operator chose for several maximums reached at once: calories, then protein, then fat (ticket #527). */
const MAXIMUM_ORDER = ["calories", "protein", "fat"] as const;

/**
 * Why no plan can fit the day, or undefined when none of the two cases holds. A maximum already reached by the logged
 * totals comes first, the first of calories, protein, fat in that order; the protein minimum is the reason only when no
 * maximum is reached (operator decision on #527, R-035).
 */
export async function noFitReason(deps: PlanRouteDeps, day: string, state: PlanState): Promise<KnownNoFitReason | undefined> {
  const reached = await maximumsReached(deps, day, state);
  for (const nutrient of MAXIMUM_ORDER) {
    if (reached.includes(nutrient)) return { reason: "maximum_already_reached", nutrient, suggestion: null };
  }
  const nutrients = (await resultOf(deps, day, state.base)).nutrients;
  const calories = nutrients.find((n) => n.nutrient === "calories");
  const protein = nutrients.find((n) => n.nutrient === "protein");
  if (!calories || !protein || calories.maximum === null || protein.minimum === null) return undefined;
  // The most protein per calorie any selectable product offers; a product with protein and no calories has no limit.
  let best = 0;
  for (const { product } of await deps.products.listByState("selectable")) {
    if (product.protein <= 0) continue;
    if (product.calories <= 0) return undefined;
    best = Math.max(best, product.protein / product.calories);
  }
  const room = Math.max(0, calories.maximum - calories.total);
  const reachable = protein.total + room * best;
  if (reachable >= protein.minimum) return undefined;
  const suggestion =
    `Even all the ${room} kcal left under the calorie maximum would give at most ${Math.floor(reachable)} g protein, ` +
    `below the ${protein.minimum} g protein minimum. Add or buy a product with more protein per calorie, ` +
    "or change the protein minimum or the calorie maximum.";
  return { reason: "protein_minimum_not_reachable", nutrient: "protein", suggestion };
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
