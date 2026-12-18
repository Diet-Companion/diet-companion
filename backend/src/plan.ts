import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { closedAtIso, type DayCloser } from "./day-close.js";
import { isDishSelectable, type DishStore } from "./dish-store.js";
import { toDishResponse, type DishResponse } from "./dishes.js";
import {
  DayClosedError,
  MEALS,
  isMeal,
  suggestionMark,
  type EntryKind,
  type Meal,
  type PlanStore,
  type PlanTx,
  type StoredEntry,
} from "./plan-store.js";
import { isSelectable, toProductResponse, type ProductResponse, type ProductStore } from "./products.js";
import type { TargetStore } from "./target-store.js";
import { isCalendarDate } from "./targets.js";
import { todayIn } from "./today.js";
import { buildSheetParts } from "./totals.js";

/** Dependencies of the day plan and log routes (CMP-002, IF-001@2.0.0). */
export interface PlanRouteDeps {
  plans: PlanStore;
  products: ProductStore;
  dishes: DishStore;
  /** The saved ranges: an open day's result uses the ranges in force (ADR-015/C-003). */
  targets: TargetStore;
  /** Reads the ranges stored at closing: a closed day's result uses only those (ADR-015/C-004). Absent: no day is ever closed. */
  closer?: DayCloser;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** The clock seam: today and the creation time come from here (ADR-016/C-001). */
  clock?: () => Date;
  /** The Owner's IANA zone (ADR-016/C-002). */
  timeZone: string;
}

/** IF-001@2.2.0 Entry: no from_dish_id; dish is set only for an entry saved as a whole dish before 2.0.0. */
export interface EntryResponse {
  id: string;
  meal: string;
  position: number;
  product: ProductResponse | null;
  dish: DishResponse | null;
  grams: number | null;
  pieces: number | null;
  weight_grams: number;
  /** True only for a plan entry with a suggested_entries row (ADR-032/C-004). */
  suggested: boolean;
  /** True only when that row's edited flag is true. */
  edited: boolean;
}

/** The largest amount the integer columns of day_entries hold (migration 007). */
const MAX_AMOUNT = 2147483647;
/** IF-001@2.0.0 NewEntry: a dish_id is not accepted (ADR-026/C-001). */
const NEW_ENTRY_KEYS: readonly string[] = ["meal", "product_id", "grams", "pieces"];
const CHANGE_KEYS: readonly string[] = ["grams", "pieces"];
const DISH_PICK_KEYS: readonly string[] = ["meal", "dish_id"];

/** The next calendar day of a YYYY-MM-DD date. */
export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** R-013, REQ-013/AC-004: only today and the next day can be planned. */
export function isPlannable(date: string, today: string): boolean {
  return date === today || date === nextDay(today);
}

/** The entry was refused by the entry checks; thrown inside the transaction so nothing is saved. */
class EntryRefused extends Error {
  constructor(readonly reasons: string[]) {
    super("entry refused");
  }
}

class EntryMissing extends Error {}

/** A dish pick was refused for the dish or for some lines; thrown inside the transaction so nothing is saved. */
class DishPickRefused extends Error {
  constructor(
    readonly reasons: string[],
    readonly lines: { index: number; reason: string }[],
  ) {
    super("dish pick refused");
  }
}

type Amount = { grams: number | null; pieces: number | null };

/** Exactly one of grams and pieces, a whole number of 1 or more (R-007, REQ-013/AC-005, AC-006). */
function readAmount(body: Record<string, unknown>): Amount | "amount_missing" | "amount_invalid" {
  const hasGrams = body.grams !== undefined;
  const hasPieces = body.pieces !== undefined;
  if (hasGrams === hasPieces) return "amount_missing";
  const value = hasGrams ? body.grams : body.pieces;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_AMOUNT) {
    return "amount_invalid";
  }
  return { grams: hasGrams ? value : null, pieces: hasPieces ? value : null };
}

function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): FastifyReply {
  const runId = request.headers["x-run-id"];
  return reply.code(status).send({
    code,
    message,
    ...(typeof runId === "string" ? { run_id: runId } : {}),
    ...extra,
  });
}

async function requireOwner(deps: PlanRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

/** `edited` is the flag of the entry's suggested_entries row, or undefined when it has none (ADR-032/C-004). */
async function toEntryResponse(deps: PlanRouteDeps, entry: StoredEntry, edited?: boolean): Promise<EntryResponse> {
  let product: ProductResponse | null = null;
  let dish: DishResponse | null = null;
  let weight = 0;
  if (entry.product_id !== null) {
    const found = await deps.products.get(entry.product_id);
    if (!found) throw new Error("a plan entry names a product that does not exist");
    product = toProductResponse(found.product, found.state);
    weight = entry.grams ?? (entry.pieces ?? 0) * (found.product.piece_weight ?? 0);
  } else if (entry.dish_id !== null) {
    // An entry saved as a whole dish before IF-001@2.0.0 (A-054): read-only.
    const found = await deps.dishes.get(entry.dish_id);
    if (!found) throw new Error("a plan entry names a dish that does not exist");
    dish = await toDishResponse(deps.products, found);
    weight = dish.total_weight_grams;
  }
  const mark = suggestionMark(edited);
  return {
    id: entry.id,
    meal: entry.meal,
    position: entry.position,
    product,
    dish,
    grams: entry.grams,
    pieces: entry.pieces,
    weight_grams: weight,
    suggested: mark.suggested,
    edited: mark.edited,
  };
}

function asObject(body: unknown): Record<string, unknown> | undefined {
  if (body === undefined || body === null) return {};
  return typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

/** The entry checks and the insert of addPlanEntry and addLogEntry, inside the day-row lock (R-007). Products only (ADR-026/C-001). */
async function addEntryWork(
  deps: PlanRouteDeps,
  body: Record<string, unknown>,
  meal: Meal,
  tx: PlanTx,
): Promise<StoredEntry> {
  if (body.product_id === undefined) throw new EntryRefused(["subject_missing"]);
  const reasons: string[] = [];
  const amount = readAmount(body);
  if (typeof amount === "string") reasons.push(amount);
  const found = typeof body.product_id === "string" ? await deps.products.get(body.product_id) : undefined;
  if (!found) reasons.push("product_not_found");
  else {
    if (!isSelectable(found.state)) reasons.push("product_not_selectable");
    if (typeof amount !== "string" && amount.pieces !== null && !((found.product.piece_weight ?? 0) > 0)) {
      reasons.push("piece_without_weight");
    }
  }
  if (reasons.length > 0 || !found || typeof amount === "string") throw new EntryRefused(reasons);
  return tx.add({
    meal,
    product_id: found.product.id,
    dish_id: null,
    grams: amount.grams,
    pieces: amount.pieces,
    from_dish_id: null,
  });
}

/** The checks and the update of changePlanEntry and changeLogEntry: only the amount changes (A-038). */
async function changeEntryWork(
  deps: PlanRouteDeps,
  body: Record<string, unknown>,
  entryId: string,
  tx: PlanTx,
): Promise<StoredEntry> {
  const current = await tx.find(entryId);
  if (!current) throw new EntryMissing();
  // An entry saved as a whole dish before IF-001@2.0.0 has no amount to change (REQ-013/AC-019, REQ-014/AC-024).
  if (current.product_id === null) throw new EntryRefused(["amount_on_dish"]);
  const amount = readAmount(body);
  if (typeof amount === "string") throw new EntryRefused([amount]);
  if (amount.pieces !== null) {
    const found = await deps.products.get(current.product_id);
    if (!((found?.product.piece_weight ?? 0) > 0)) throw new EntryRefused(["piece_without_weight"]);
  }
  const saved = await tx.setAmount(entryId, amount);
  if (!saved) throw new EntryMissing();
  return saved;
}

/** The body of a dish pick: a meal and a dish id and nothing else; undefined means request.invalid. */
function readDishPick(body: Record<string, unknown> | undefined): { meal: Meal; dishId: string } | undefined {
  if (!body || Object.keys(body).some((key) => !DISH_PICK_KEYS.includes(key))) return undefined;
  if (!isMeal(body.meal) || typeof body.dish_id !== "string") return undefined;
  return { meal: body.meal, dishId: body.dish_id };
}

/** A fractional line amount: the nearest whole number, halves up, and never below 1 (A-061). */
function roundPickAmount(value: number): number {
  return Math.max(1, Math.round(value));
}

/**
 * The shared handler of addPlanDishProducts and addLogDishProducts (ADR-025/C-004): the dish checks and the inserts,
 * inside the day-row lock. It only reads the dish and the products and never writes to them (ADR-025/C-003).
 * One product entry per dish line, after the entries the meal has, in line order, with the exact product id of the
 * line (R-009; no selectable check) and its unit, never converted (A-057, A-060).
 * suggestTomorrow calls it too (ADR-031/C-004); it refuses before it adds anything.
 */
async function dishPickWork(
  deps: Pick<PlanRouteDeps, "dishes" | "products">,
  dishId: string,
  meal: Meal,
  tx: PlanTx,
): Promise<StoredEntry[]> {
  const found = await deps.dishes.get(dishId);
  if (!found) throw new DishPickRefused(["dish_not_found"], []);
  if (!isDishSelectable(found.state)) throw new DishPickRefused(["dish_not_selectable"], []);
  const lines = [...found.dish.lines].sort((a, b) => a.position - b.position);
  const refused: { index: number; reason: string }[] = [];
  for (const line of lines) {
    if (line.pieces === null) continue;
    const product = await deps.products.get(line.product_id);
    if (!((product?.product.piece_weight ?? 0) > 0)) refused.push({ index: line.position, reason: "piece_without_weight" });
  }
  if (refused.length > 0) throw new DishPickRefused([], refused);
  const saved: StoredEntry[] = [];
  for (const line of lines) {
    saved.push(
      await tx.add({
        meal,
        product_id: line.product_id,
        dish_id: null,
        grams: line.grams === null ? null : roundPickAmount(line.grams),
        pieces: line.pieces === null ? null : roundPickAmount(line.pieces),
        from_dish_id: null,
      }),
    );
  }
  return saved;
}

/** Runs the shared pick in one transaction; `kind` is fixed by the operation: plan or log (ADR-025/C-004, ADR-017/C-004). */
function pickDishProducts(
  deps: PlanRouteDeps,
  date: string,
  at: Date,
  meal: Meal,
  dishId: string,
  kind: EntryKind,
): Promise<StoredEntry[]> {
  return deps.plans.mutate(date, at, (tx) => dishPickWork(deps, dishId, meal, tx), kind);
}

function sendPickRefusal(request: FastifyRequest, reply: FastifyReply, error: DishPickRefused): FastifyReply {
  return sendError(request, reply, 400, "entry.invalid", "The entry is not valid.", {
    reasons: error.reasons,
    lines: error.lines,
  });
}

/**
 * The DaySheet of a day's plan (IF-001@2.2.0 DaySheet): the plan entries by meal, the meal totals and the result against
 * the ranges. getDayPlan and suggestTomorrow answer with it. `today` is the Owner-zone date of the request.
 */
async function buildDaySheet(deps: PlanRouteDeps, date: string, today: string) {
  const day = await deps.plans.read(date);
  const parts = await buildSheetParts(deps, date, day.entries, day.closed);
  const meals = [];
  for (const meal of MEALS) {
    const entries = [];
    for (const entry of day.entries.filter((e) => e.meal === meal)) {
      const response = await toEntryResponse(deps, entry, day.suggested?.[entry.id]);
      // An entry the assistant saved carries by_assistant true (IF-001@2.3.0, REQ-028/AC-016); every other has no field.
      entries.push(entry.by_assistant === true ? { ...response, by_assistant: true } : response);
    }
    meals.push({ meal, has_plan: entries.length > 0, entries, totals: parts.meals[meal] });
  }
  return {
    kind: "plan" as const,
    date,
    today,
    closed: day.closed,
    closed_at: await closedAtIso(deps.plans, date),
    editable: !day.closed && isPlannable(date, today),
    meals,
    result: parts.result,
  };
}

export function registerPlanRoutes(app: FastifyInstance, deps: PlanRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());
  const unauthorised = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 401, "auth.required", "No valid Owner session.");
  const badRequest = (request: FastifyRequest, reply: FastifyReply, message: string): FastifyReply =>
    sendError(request, reply, 400, "request.invalid", message);
  const outOfRange = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 422, "plan.day_out_of_range", "Only today and the next day can be planned.");
  const closed = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 409, "day.closed", "The day is closed and never changes.");
  const entryInvalid = (request: FastifyRequest, reply: FastifyReply, reasons: string[]): FastifyReply =>
    sendError(request, reply, 400, "entry.invalid", "The entry is not valid.", { reasons });
  const notFound = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 404, "entry.not_found", "No plan entry has this id on this day.");

  // IF-001@2.0.0 getDayPlan: any valid date; reading a closed day works (ADR-019/C-002); closed_at is null while open.
  // The result and the meal totals come from plan entries only; a closed day uses its stored ranges (REQ-010/AC-014).
  app.get("/days/:date/plan", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const today = todayIn(clock(), deps.timeZone);
    return reply.code(200).send(await buildDaySheet(deps, date, today));
  });

  // IF-001@2.0.0 addPlanEntry. Check order: date and body, day window, day open, then the entry. A body with dish_id is request.invalid.
  app.post("/days/:date/plan/entries", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const body = asObject(request.body);
    if (!body || Object.keys(body).some((key) => !NEW_ENTRY_KEYS.includes(key)) || !isMeal(body.meal)) {
      return badRequest(request, reply, "The body needs a meal and only known fields.");
    }
    const meal = body.meal;
    if (!isPlannable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);

    try {
      const saved = await deps.plans.mutate(date, clock(), (tx) => addEntryWork(deps, body, meal, tx));
      return reply.code(201).send(await toEntryResponse(deps, saved));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryRefused) return entryInvalid(request, reply, error.reasons);
      throw error;
    }
  });

  // IF-001@2.0.0 addPlanDishProducts (ADR-025): one product entry per dish line, all or none. Check order: date and body, window, day open, dish.
  app.post("/days/:date/plan/dish-products", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const date = (request.params as { date: string }).date;
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const pick = readDishPick(asObject(request.body));
    if (!pick) return badRequest(request, reply, "The body needs a meal, a dish_id and nothing else.");
    if (!isPlannable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);
    try {
      const saved = await pickDishProducts(deps, date, clock(), pick.meal, pick.dishId, "plan");
      return reply.code(201).send({ entries: await Promise.all(saved.map((entry) => toEntryResponse(deps, entry))) });
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof DishPickRefused) return sendPickRefusal(request, reply, error);
      throw error;
    }
  });

  // IF-001@2.0.0 changePlanEntry: only the amount changes (A-038); a whole-dish entry saved before 2.0.0 is refused (amount_on_dish).
  // A suggested entry comes back with edited true (ADR-032/C-003).
  app.patch("/days/:date/plan/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const { date, entryId } = request.params as { date: string; entryId: string };
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    const body = asObject(request.body);
    if (!body || Object.keys(body).length === 0 || Object.keys(body).some((key) => !CHANGE_KEYS.includes(key))) {
      return badRequest(request, reply, "The body must set grams or pieces.");
    }
    if (!isPlannable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);

    try {
      const changed = await deps.plans.mutate(date, clock(), (tx) => changeEntryWork(deps, body, entryId, tx));
      const flags = (await deps.plans.read(date)).suggested;
      return reply.code(200).send(await toEntryResponse(deps, changed, flags?.[changed.id]));
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryMissing) return notFound(request, reply);
      if (error instanceof EntryRefused) return entryInvalid(request, reply, error.reasons);
      throw error;
    }
  });

  // IF-001@2.0.0 removePlanEntry: deletes the row (A-039), also a whole-dish entry saved before 2.0.0; the others keep their order.
  app.delete("/days/:date/plan/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const { date, entryId } = request.params as { date: string; entryId: string };
    if (!isCalendarDate(date)) return badRequest(request, reply, "The date is not a valid calendar date.");
    if (!isPlannable(date, todayIn(clock(), deps.timeZone))) return outOfRange(request, reply);

    try {
      await deps.plans.mutate(date, clock(), async (tx) => {
        if (!(await tx.remove(entryId))) throw new EntryMissing();
      });
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof DayClosedError) return closed(request, reply);
      if (error instanceof EntryMissing) return notFound(request, reply);
      throw error;
    }
  });
}

// Shared with the log routes (log.ts) and the suggestion route (suggestion.ts), which use the same entry checks and error forms.
export {
  CHANGE_KEYS,
  DishPickRefused,
  EntryMissing,
  EntryRefused,
  MAX_AMOUNT,
  NEW_ENTRY_KEYS,
  addEntryWork,
  asObject,
  buildDaySheet,
  changeEntryWork,
  dishPickWork,
  pickDishProducts,
  readAmount,
  readDishPick,
  requireOwner,
  roundPickAmount,
  sendError,
  sendPickRefusal,
  toEntryResponse,
};
export type { Amount };
