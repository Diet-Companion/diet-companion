import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { closedAtIso } from "./day-close.js";
import { DayClosedError, MEALS, isMeal, type Meal, type StoredEntry } from "./plan-store.js";
import {
  CHANGE_KEYS,
  DishPickRefused,
  EntryMissing,
  EntryRefused,
  NEW_ENTRY_KEYS,
  addEntryWork,
  asObject,
  changeEntryWork,
  pickDishProducts,
  readDishPick,
  requireOwner,
  sendError,
  sendPickRefusal,
  toEntryResponse,
  type PlanRouteDeps,
} from "./plan.js";
import { isCalendarDate } from "./targets.js";
import { todayIn } from "./today.js";
import { buildSheetParts } from "./totals.js";

class PlanEmpty extends Error {}
class LogNotEmpty extends Error {}

/** A-035: the log takes any day up to and including today. Dates are YYYY-MM-DD, so strings compare in order. */
export function isLoggable(date: string, today: string): boolean {
  return date <= today;
}

/**
 * The log sheet of a day (IF-001@2.0.0 DaySheet of kind log). Used by getDayLog and by closeDay.
 * has_plan says which meals have a plan (REQ-014/AC-013). The meal totals and the result come from log entries only
 * (REQ-010/AC-007); a closed day uses its stored ranges (REQ-010/AC-014).
 * An entry the assistant saved carries by_assistant true (IF-001@2.3.0, ADR-034/C-016); every other entry has no field.
 */
export async function buildLogSheet(deps: PlanRouteDeps, date: string, today: string) {
  const log = await deps.plans.read(date, "log");
  const plan = await deps.plans.read(date);
  const parts = await buildSheetParts(deps, date, log.entries, log.closed);
  const meals = [];
  for (const meal of MEALS) {
    const entries = [];
    for (const entry of log.entries.filter((e) => e.meal === meal)) {
      const response = await toEntryResponse(deps, entry);
      entries.push(entry.by_assistant === true ? { ...response, by_assistant: true } : response);
    }
    meals.push({ meal, has_plan: plan.entries.some((e) => e.meal === meal), entries, totals: parts.meals[meal] });
  }
  return {
    kind: "log",
    date,
    today,
    closed: log.closed,
    closed_at: await closedAtIso(deps.plans, date),
    editable: !log.closed && isLoggable(date, today),
    meals,
    result: parts.result,
  };
}

/** The routes of the meal log (CMP-002, IF-001@2.0.0). Log rows are kind = 'log' of the plan store (ADR-017/C-001). */
export function registerLogRoutes(app: FastifyInstance, deps: PlanRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());
  const unauthorised = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 401, "auth.required", "No valid Owner session.");
  const badRequest = (request: FastifyRequest, reply: FastifyReply, message: string): FastifyReply =>
    sendError(request, reply, 400, "request.invalid", message);
  const outOfRange = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 422, "log.day_out_of_range", "A day after today cannot be logged.");
  const closed = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 409, "day.closed", "The day is closed and never changes.");
  const entryInvalid = (request: FastifyRequest, reply: FastifyReply, reasons: string[]): FastifyReply =>
    sendError(request, reply, 400, "entry.invalid", "The entry is not valid.", { reasons });
  const notFound = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 404, "entry.not_found", "No log entry has this id on this day.");
  const responses = async (entries: StoredEntry[]) => ({
    entries: await Promise.all(entries.map((entry) => toEntryResponse(deps, entry))),
  });

  // IF-001@2.0.0 getDayLog: any valid date; has_plan says which meals have a plan (REQ-014/AC-013); closed_at is null while open.
  app.get("/days/:date/log", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    return reply.code(200).send(await buildLogSheet(deps, date, todayIn(clock(), deps.timeZone)));
  });

  // IF-001@2.0.0 addLogEntry. Check order: date and body, window, day open, then the entry. No limit against the plan (REQ-014/AC-006).
  app.post("/days/:date/log/entries", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const body = asObject(request.body);
    if (!body || Object.keys(body).some((key) => !NEW_ENTRY_KEYS.includes(key)) || !isMeal(body.meal)) {
      return badRequest(request, reply, "The body needs a meal and only known fields.");
    }
    const meal = body.meal;
    if (!isLoggable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    try {
      const saved = await deps.plans.mutate(date, clock(), (tx) => addEntryWork(deps, body, meal, tx), "log");
      return reply.code(201).send(await toEntryResponse(deps, saved));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryRefused) return entryInvalid(request, reply, error.reasons);
      throw error;
    }
  });

  // IF-001@2.0.0 addLogDishProducts (ADR-025): a DishPick {meal, dish_id} only, no line overrides. It shares its handler with addPlanDishProducts.
  // Check order: session, date and body, window, day open, then the dish.
  app.post("/days/:date/log/dish-products", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const pick = readDishPick(asObject(request.body));
    if (!pick) return badRequest(request, reply, "The body needs a meal, a dish_id and nothing else.");
    if (!isLoggable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    try {
      const saved = await pickDishProducts(deps, date, clock(), pick.meal, pick.dishId, "log");
      return reply.code(201).send(await responses(saved));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof DishPickRefused) return sendPickRefusal(request, reply, error);
      throw error;
    }
  });

  // IF-001@2.0.0 changeLogEntry: only the amount changes; the plan is never touched (REQ-014/AC-002); a whole-dish entry is refused (amount_on_dish).
  app.patch("/days/:date/log/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const { date, entryId } = request.params as { date: string; entryId: string };
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const body = asObject(request.body);
    if (!body || Object.keys(body).length === 0 || Object.keys(body).some((key) => !CHANGE_KEYS.includes(key))) {
      return badRequest(request, reply, "The body must set grams or pieces.");
    }
    if (!isLoggable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    try {
      const changed = await deps.plans.mutate(date, clock(), (tx) => changeEntryWork(deps, body, entryId, tx), "log");
      return reply.code(200).send(await toEntryResponse(deps, changed));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryMissing) return notFound(request, reply);
      if (error instanceof EntryRefused) return entryInvalid(request, reply, error.reasons);
      throw error;
    }
  });

  // IF-001@2.0.0 removeLogEntry, also for a whole-dish entry saved before 2.0.0.
  app.delete("/days/:date/log/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const { date, entryId } = request.params as { date: string; entryId: string };
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    if (!isLoggable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    try {
      await deps.plans.mutate(
        date,
        clock(),
        async (tx) => {
          if (!(await tx.remove(entryId))) throw new EntryMissing();
        },
        "log",
      );
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryMissing) return notFound(request, reply);
      throw error;
    }
  });

  // IF-001@2.0.0 confirmMealAsPlanned: copies the plan rows of the meal into log rows in one transaction (ADR-017, REQ-014/AC-001).
  // A whole-dish plan row saved before 2.0.0 is copied unchanged (REQ-014/AC-025); from_dish_id is no longer written (ADR-026).
  app.post("/days/:date/log/meals/:meal/confirm", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const { date, meal } = request.params as { date: string; meal: string };
    if (!isCalendarDate(date) || !isMeal(meal)) return badRequest(request, reply, "The date or the meal is not valid.");
    if (!isLoggable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    const target: Meal = meal;
    try {
      const copies = await deps.plans.mutate(
        date,
        clock(),
        async (tx) => {
          const planned = await tx.list(target, "plan");
          if (planned.length === 0) throw new PlanEmpty();
          if ((await tx.list(target, "log")).length > 0) throw new LogNotEmpty();
          const saved: StoredEntry[] = [];
          for (const row of planned) {
            saved.push(
              await tx.add({
                meal: target,
                product_id: row.product_id,
                dish_id: row.dish_id,
                grams: row.grams,
                pieces: row.pieces,
                from_dish_id: null,
              }),
            );
          }
          return saved;
        },
        "log",
      );
      return reply.code(201).send(await responses(copies));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof PlanEmpty) return sendError(request, reply, 409, "plan.meal_empty", "The plan has no entry for this meal.");
      if (error instanceof LogNotEmpty) return sendError(request, reply, 409, "log.meal_not_empty", "The log of this meal already has entries.");
      throw error;
    }
  });
}
