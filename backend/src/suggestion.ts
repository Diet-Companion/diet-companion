import type { CompleteProvider } from "@diet-companion/label-reader";
import type { FastifyInstance, FastifyReply } from "fastify";
import { parseSuggestionAnswer, type AnswerItem, type AnswerMeal } from "./suggestion-answer.js";
import { requestSuggestion, type SuggestionRequestDeps } from "./suggestion-request.js";
import {
  DishPickRefused,
  MAX_AMOUNT,
  buildDaySheet,
  dishPickWork,
  nextDay,
  requireOwner,
  roundPickAmount,
  sendError,
  type PlanRouteDeps,
} from "./plan.js";
import { DayClosedError, MEALS, fillableMeals, replaceableEntries, type Meal, type PlanTx } from "./plan-store.js";
import type { PlanningNotesStore } from "./planning-notes-store.js";
import { isSelectable } from "./products.js";
import type { ShoppingPlanStore } from "./shopping-plan-store.js";
import { todayIn } from "./today.js";

/** Dependencies of suggestTomorrow (CMP-002, IF-001@2.2.0): the plan routes' dependencies and what the request reads. */
export interface SuggestionRouteDeps extends PlanRouteDeps {
  shopping: ShoppingPlanStore;
  notes: PlanningNotesStore;
  /** The complete() seam (ADR-030/C-011). Absent: the call answers suggestion.unavailable. */
  completer?: CompleteProvider;
  /** Receives log lines holding the run id and an outcome code only. */
  log?: (message: string) => void;
}

/** No usable item is left for any meal that can be filled; thrown inside the transaction so nothing is saved (ADR-031/C-005). */
class NoUsableItem extends Error {}

/**
 * Adds the entries of one answer item to a meal and gives how many it added. An item that fails a check adds nothing and
 * is never an error (ADR-031/C-002). A dish goes through the shared function of ADR-025/C-004; a dish it refuses is
 * dropped, and it refuses before it writes anything (ADR-031/C-004). `tx` adds tracked entries (ADR-032/C-002).
 */
async function addItem(deps: SuggestionRouteDeps, meal: Meal, item: AnswerItem, tx: PlanTx): Promise<number> {
  if (item.kind === "dish") {
    try {
      return (await dishPickWork(deps, item.dish_id, meal, tx)).length;
    } catch (error) {
      if (error instanceof DishPickRefused) return 0;
      throw error;
    }
  }
  if (!Number.isFinite(item.amount) || item.amount <= 0) return 0;
  const found = await deps.products.get(item.product_id);
  if (!found || !isSelectable(found.state)) return 0;
  if (item.unit === "pieces" && !((found.product.piece_weight ?? 0) > 0)) return 0;
  const amount = roundPickAmount(item.amount);
  if (amount > MAX_AMOUNT) return 0;
  await tx.add({
    meal,
    product_id: found.product.id,
    dish_id: null,
    grams: item.unit === "grams" ? amount : null,
    pieces: item.unit === "pieces" ? amount : null,
    from_dish_id: null,
  });
  return 1;
}

/**
 * Inside the day lock: reads the fillable meals again and fills each one (ADR-031/C-005, C-006). For a meal that gets
 * a usable item, the new tracked rows go in at the next positions and the meal's unedited suggested rows are deleted.
 * Owner entries and edited suggested entries are never touched. A meal with no usable item keeps what it holds.
 */
async function applyAnswer(deps: SuggestionRouteDeps, answer: AnswerMeal[], tx: PlanTx): Promise<number> {
  const tracked: PlanTx = { ...tx, add: tx.addSuggested };
  let added = 0;
  for (const meal of MEALS) {
    const entries = await tx.list(meal);
    const flags = await tx.suggestions(meal);
    if (!fillableMeals(entries, flags).includes(meal)) continue;
    let mealAdded = 0;
    for (const part of answer.filter((m) => m.meal === meal)) {
      for (const item of part.items) mealAdded += await addItem(deps, meal, item, tracked);
    }
    if (mealAdded > 0) {
      for (const old of replaceableEntries(entries, flags)) await tx.remove(old.id);
    }
    added += mealAdded;
  }
  return added;
}

export function registerSuggestionRoutes(app: FastifyInstance, deps: SuggestionRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());
  const requestDeps: SuggestionRequestDeps = {
    products: deps.products,
    dishes: deps.dishes,
    targets: deps.targets,
    plans: deps.plans,
    shopping: deps.shopping,
    notes: deps.notes,
    timeZone: deps.timeZone,
    clock,
    ...(deps.completer ? { completer: deps.completer } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  };

  // IF-001@2.2.0 suggestTomorrow (ADR-030, ADR-031). Order: owner, the day guard, the meals that can be filled, one
  // provider call, the answer checks, the apply in one transaction.
  app.post("/plan/suggestions/tomorrow", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const startedAt = clock();
    const today = todayIn(startedAt, deps.timeZone);
    const tomorrow = nextDay(today);
    const closed = (): FastifyReply => sendError(request, reply, 409, "day.closed", "The day is closed and never changes.");
    const unusable = (): FastifyReply =>
      sendError(request, reply, 502, "suggestion.unusable", "The suggestion could not be used. The plan is unchanged.");

    // The day guard (ADR-017/C-004), then the meals that can be filled: no entries, or an unedited suggested entry.
    const day = await deps.plans.read(tomorrow);
    if (day.closed) return closed();
    if (fillableMeals(day.entries, day.suggested).length === 0) {
      const plan = await buildDaySheet(deps, tomorrow, today);
      return reply.code(200).send({ plan, applied: false, nothing_bought_used: false });
    }

    // One call, with the run id and the 60 seconds counted from the start of this request (A-079).
    const runId = request.headers["x-run-id"];
    let nothingBoughtUsed = false;
    const result = await requestSuggestion(requestDeps, {
      startedAt,
      onPayload: (payload) => {
        nothingBoughtUsed = payload.bought.length === 0;
      },
      ...(typeof runId === "string" ? { runId } : {}),
    });
    if (!result.ok) {
      return result.code === "suggestion.unusable"
        ? unusable()
        : sendError(request, reply, 502, "suggestion.unavailable", "The suggestion is not available now. The plan is unchanged.");
    }
    const answer = parseSuggestionAnswer(result.text);
    if (!answer) return unusable();

    try {
      await deps.plans.mutate(tomorrow, clock(), async (tx) => {
        if ((await applyAnswer(deps, answer, tx)) === 0) throw new NoUsableItem();
      });
    } catch (error) {
      if (error instanceof DayClosedError) return closed();
      if (error instanceof NoUsableItem) return unusable();
      throw error;
    }
    const plan = await buildDaySheet(deps, tomorrow, today);
    return reply.code(200).send({ plan, applied: true, nothing_bought_used: nothingBoughtUsed });
  });
}
