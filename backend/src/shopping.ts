import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { BalanceStore } from "./balance-store.js";
import type { DishStore } from "./dish-store.js";
import { MEALS, type PlanStore } from "./plan-store.js";
import { isSelectable, toProductResponse, type ProductRecord, type ProductResponse, type ProductStore } from "./products.js";
import { readHistory } from "./shopping-history.js";
import { amountOf, amountReasons, readFields, type EntryReason } from "./shopping-entry.js";
import { buildShoppingList, type ShopOrderRow } from "./shopping-list.js";
import { sizePartner, weightOf, type PairReason } from "./shopping-pair.js";
import type {
  NewShoppingEntry,
  ShoppingAmount,
  ShoppingPlanStore,
  StoredShoppingEntry,
  StoredShoppingPlan,
} from "./shopping-plan-store.js";
import { suggestShoppingEntries, weekWindow } from "./shopping-suggestion.js";
import { TARGET_NUTRIENTS, type TargetNutrient, type TargetStore } from "./target-store.js";
import { rangesInForce } from "./targets.js";
import { todayIn } from "./today.js";
import { compareToRange, sumValues, type NutrientResult, type Values } from "./totals.js";

/** Dependencies of the weekly shopping plan routes (CMP-002, IF-001@2.1.0). */
export interface ShoppingRouteDeps {
  shopping: ShoppingPlanStore;
  plans: PlanStore;
  products: ProductStore;
  dishes: DishStore;
  targets: TargetStore;
  balance: BalanceStore;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** The clock seam: today comes from here and the zone (ADR-016/C-001). */
  clock?: () => Date;
  /** The Owner's IANA zone (ADR-016/C-002). */
  timeZone: string;
  /** The shops in the order they were added, oldest first (shop_order, ADR-027/C-006). Absent: no shop is known as new. */
  shopOrder?: () => Promise<ShopOrderRow[]>;
}

/** Weekly targets are 7 times the daily targets (R-015, A-001). */
const DAYS_IN_WEEK = 7;
const UNITS: Record<TargetNutrient, "kcal" | "g"> = { calories: "kcal", protein: "g", fat: "g" };

/** IF-001@2.1.0 AlternativeRef: the other entry of a pair, with its exact product's name and shop (REQ-018/AC-032). */
interface AlternativeRef {
  entry_id: string;
  product_id: string;
  name: string;
  shop: string;
}

/** IF-001@2.1.0 ShoppingEntry. `mark` is the stored mark; `status` is derived on every read (ADR-029/C-002). */
interface ShoppingEntryResponse {
  id: string;
  position: number;
  product: ProductResponse;
  grams: number | null;
  pieces: number | null;
  weight_grams: number;
  mark: "bought" | "cancelled" | null;
  status: "unmarked" | "bought" | "cancelled";
  alternative: AlternativeRef | null;
  counts_towards_targets: boolean;
}

interface MealTarget {
  meal: (typeof MEALS)[number];
  nutrient: TargetNutrient;
  share: number;
  minimum: number;
  maximum: number;
  unit: "kcal" | "g";
}

export interface ShoppingPlanResponse {
  id: string;
  starts_on: string;
  ends_on: string;
  today: string;
  ended: boolean;
  entries: ShoppingEntryResponse[];
  totals: NutrientResult[];
  meal_targets: MealTarget[];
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
  return reply.code(status).send({ code, message, ...(typeof runId === "string" ? { run_id: runId } : {}), ...extra });
}

async function requireOwner(deps: ShoppingRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

/**
 * The amount of the partner of `entry` when `entry` has `amount`, so both give the same protein (R-017, A-010).
 * Undefined when a product is missing or has 0 protein, which a pair never has.
 */
async function partnerSize(
  deps: ShoppingRouteDeps,
  entry: StoredShoppingEntry,
  amount: ShoppingAmount,
  partner: StoredShoppingEntry,
): Promise<ShoppingAmount | undefined> {
  const mine = await deps.products.get(entry.product_id);
  const theirs = await deps.products.get(partner.product_id);
  if (!mine || !theirs || mine.product.protein === 0 || theirs.product.protein === 0) return undefined;
  return sizePartner({
    entryWeight: weightOf(amount, mine.product.piece_weight),
    entryProtein: mine.product.protein,
    partnerProtein: theirs.product.protein,
    partnerPieceWeight: theirs.product.piece_weight,
    partnerInPieces: partner.pieces !== null,
  });
}

/**
 * IF-001@2.1.0 ShoppingPlan from the stored plan. Each product is read from its exact row on every call (ADR-027/C-004).
 * The totals are per-100 g value times weight, compared by the one function of ADR-021/C-001 against 7 times the daily
 * range in force today (R-015, A-065). Of a pair, only the entry with the lower position counts (A-064, REQ-018/AC-014).
 * The status of an entry is its stored mark, else cancelled once today is after ends_on, else unmarked (ADR-029/C-002).
 */
export async function toShoppingPlanResponse(
  deps: ShoppingRouteDeps,
  plan: StoredShoppingPlan,
  today: string,
): Promise<ShoppingPlanResponse> {
  const ranges = await rangesInForce(deps.targets, today);
  const balance = await deps.balance.read();
  const ended = today > plan.ends_on;
  const sorted = [...plan.entries].sort((a, b) => a.position - b.position);
  const byId = new Map(sorted.map((stored) => [stored.id, stored]));
  const records = new Map<string, ProductRecord>();
  for (const stored of sorted) {
    const found = await deps.products.get(stored.product_id);
    if (!found) throw new Error("a shopping plan entry names a product that does not exist");
    records.set(stored.id, found);
  }
  const entries: ShoppingEntryResponse[] = [];
  const valued: Values[] = [];
  for (const stored of sorted) {
    const found = records.get(stored.id);
    if (!found) continue;
    const partner = stored.alternative_entry_id === null ? undefined : byId.get(stored.alternative_entry_id);
    const partnerRecord = partner ? records.get(partner.id) : undefined;
    const counts = !(partner && stored.position > partner.position);
    const weight = stored.grams ?? (stored.pieces ?? 0) * (found.product.piece_weight ?? 0);
    const { calories, protein, fat } = found.product;
    if (counts) valued.push({ calories: (calories * weight) / 100, protein: (protein * weight) / 100, fat: (fat * weight) / 100 });
    entries.push({
      id: stored.id,
      position: stored.position,
      product: toProductResponse(found.product, found.state),
      grams: stored.grams,
      pieces: stored.pieces,
      weight_grams: weight,
      mark: stored.mark,
      status: stored.mark ?? (ended ? "cancelled" : "unmarked"),
      alternative:
        partner && partnerRecord
          ? {
              entry_id: partner.id,
              product_id: partner.product_id,
              name: partnerRecord.product.name,
              shop: partnerRecord.product.shop,
            }
          : null,
      counts_towards_targets: counts,
    });
  }
  const sum = sumValues(valued);
  const totals = TARGET_NUTRIENTS.map((nutrient) => {
    const daily = ranges[nutrient];
    const weekly = daily ? { minimum: daily.minimum * DAYS_IN_WEEK, maximum: daily.maximum * DAYS_IN_WEEK } : undefined;
    return compareToRange(nutrient, sum[nutrient], weekly);
  });
  // REQ-018/AC-015: 7 times each daily bound times the saved share, only for a nutrient with a saved balance and a range.
  const mealTargets: MealTarget[] = [];
  for (const nutrient of TARGET_NUTRIENTS) {
    const shares = balance[nutrient];
    const daily = ranges[nutrient];
    if (!shares || !daily) continue;
    for (const meal of MEALS) {
      mealTargets.push({
        meal,
        nutrient,
        share: shares[meal],
        minimum: (DAYS_IN_WEEK * daily.minimum * shares[meal]) / 100,
        maximum: (DAYS_IN_WEEK * daily.maximum * shares[meal]) / 100,
        unit: UNITS[nutrient],
      });
    }
  }
  return {
    id: plan.id,
    starts_on: plan.starts_on,
    ends_on: plan.ends_on,
    today,
    ended,
    entries,
    totals,
    meal_targets: mealTargets,
  };
}

export function registerShoppingPlanRoutes(app: FastifyInstance, deps: ShoppingRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());
  const unauthorised = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 401, "auth.required", "No valid Owner session.");
  const noPlan = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 404, "shopping.plan_not_found", "No weekly shopping plan exists yet.");
  const noEntry = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 404, "shopping.entry_not_found", "No entry of the current plan has this id.");
  const badBody = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 400, "request.invalid", "The body is empty or has a field that is not allowed.");
  const refused = (request: FastifyRequest, reply: FastifyReply, reasons: EntryReason[]): FastifyReply =>
    sendError(request, reply, 400, "shopping.entry_invalid", "The entry was refused.", { reasons });
  const pairRefused = (request: FastifyRequest, reply: FastifyReply, reasons: PairReason[]): FastifyReply =>
    sendError(request, reply, 400, "shopping.pair_invalid", "The pair was refused.", { reasons });
  // Every write answers with the full plan, as getShoppingPlan does (IF-001@2.1.0).
  const answer = async (reply: FastifyReply, status: number, plan: StoredShoppingPlan): Promise<FastifyReply> =>
    reply.code(status).send(await toShoppingPlanResponse(deps, plan, todayIn(clock(), deps.timeZone)));

  // IF-001@2.1.0 getShoppingPlan: 404 shopping.plan_not_found until a plan is started. An ended plan is still returned (R-030).
  app.get("/shopping/plan", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const plan = await deps.shopping.read();
    if (!plan) return noPlan(request, reply);
    return answer(reply, 200, plan);
  });

  // IF-001@2.1.0 getShoppingList (REQ-019, R-025, R-026, ADR-027/C-006): the plan's entries grouped by shop. It only
  // reads: the plan answer is built the same way as getShoppingPlan, so each entry carries its derived status.
  app.get("/shopping/list", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const plan = await deps.shopping.read();
    if (!plan) return noPlan(request, reply);
    const answered = await toShoppingPlanResponse(deps, plan, todayIn(clock(), deps.timeZone));
    const shopOrder = deps.shopOrder ? await deps.shopOrder() : [];
    return reply.code(200).send(buildShoppingList(answered, shopOrder));
  });

  // IF-001@2.1.0 startShoppingPlan (ADR-027/C-002, ADR-028/C-001): the suggestion is computed inside the replacing
  // transaction, so a failure keeps the earlier plan. Day plans are never read and the balance is only read.
  app.post("/shopping/plan", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const now = clock();
    const today = todayIn(now, deps.timeZone);
    const window = weekWindow(today);
    const saved = await deps.shopping.replace(
      { starts_on: window.startsOn, ends_on: window.endsOn },
      async (): Promise<NewShoppingEntry[]> => {
        const history = await readHistory(deps, window);
        const protein = (await rangesInForce(deps.targets, today)).protein;
        const suggested = suggestShoppingEntries({
          rows: history.rows,
          products: history.products,
          weeksWithLog: history.weeksWithLog,
          dailyProteinMidpoint: protein ? (protein.minimum + protein.maximum) / 2 : null,
          proteinShares: (await deps.balance.read()).protein,
        });
        return suggested.map((entry) => ({
          product_id: entry.productId,
          grams: entry.pieces === null ? entry.grams : null,
          pieces: entry.pieces,
        }));
      },
      now,
    );
    return answer(reply, 201, saved);
  });

  // IF-001@2.1.0 addShoppingEntry. The plan can be changed on any day, also after its week ends (REQ-020/AC-008).
  // Order: body shape, no plan, then every refusal reason together. Nothing is saved on a refusal.
  app.post("/shopping/plan/entries", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const fields = readFields(request.body, ["product_id", "grams", "pieces"]);
    if (!fields) return badBody(request, reply);
    const plan = await deps.shopping.read();
    if (!plan) return noPlan(request, reply);
    const reasons: EntryReason[] = [];
    const productId = fields.product_id;
    let hasPieceWeight = true;
    if (typeof productId !== "string" || productId.trim() === "") {
      reasons.push("subject_missing");
    } else {
      const found = await deps.products.get(productId);
      if (!found) {
        reasons.push("product_not_found");
      } else {
        hasPieceWeight = found.product.piece_weight !== undefined;
        // REQ-020/AC-013, R-006: a soft-deleted or replaced product cannot be chosen.
        if (!isSelectable(found.state)) reasons.push("product_not_selectable");
        else if (plan.entries.some((entry) => entry.product_id === productId)) reasons.push("product_already_on_plan");
      }
    }
    reasons.push(...amountReasons(fields.grams, fields.pieces, hasPieceWeight));
    if (reasons.length > 0) return refused(request, reply, reasons);
    const saved = await deps.shopping.addEntry({ product_id: productId as string, ...amountOf(fields) });
    if (!saved) return noPlan(request, reply);
    return answer(reply, 201, saved);
  });

  // IF-001@2.1.0 changeShoppingEntry: a new amount. The mark stays. An entry in a pair resizes its partner in the same
  // transaction so both give the same protein (R-017, REQ-018/AC-013, ADR-027/C-005).
  app.patch("/shopping/plan/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const fields = readFields(request.body, ["grams", "pieces"]);
    if (!fields || Object.keys(fields).length === 0) return badBody(request, reply);
    const entryId = (request.params as { entryId: string }).entryId;
    const plan = await deps.shopping.read();
    const entry = plan?.entries.find((stored) => stored.id === entryId);
    if (!plan || !entry) return noEntry(request, reply);
    const found = await deps.products.get(entry.product_id);
    const reasons = amountReasons(fields.grams, fields.pieces, found ? found.product.piece_weight !== undefined : true);
    if (reasons.length > 0) return refused(request, reply, reasons);
    const amount = amountOf(fields);
    const partner =
      entry.alternative_entry_id === null ? undefined : plan.entries.find((stored) => stored.id === entry.alternative_entry_id);
    const partnerAmount = partner ? await partnerSize(deps, entry, amount, partner) : undefined;
    const saved = await deps.shopping.changeEntry(
      entryId,
      amount,
      partner && partnerAmount ? { entryId: partner.id, amount: partnerAmount } : undefined,
    );
    if (!saved) return noEntry(request, reply);
    return answer(reply, 200, saved);
  });

  // IF-001@2.1.0 removeShoppingEntry (REQ-018/AC-007, AC-035): the partner stays with its amount and no pointer names
  // the removed entry afterwards; the store clears it in the same transaction.
  app.delete("/shopping/plan/entries/:entryId", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const saved = await deps.shopping.removeEntry((request.params as { entryId: string }).entryId);
    if (!saved) return noEntry(request, reply);
    return answer(reply, 200, saved);
  });

  // IF-001@2.1.0 markShoppingEntry (REQ-020/AC-003 to AC-005, R-028, ADR-029/C-001). Sets the mark of this entry only,
  // also when it has an alternative; a second mark replaces the first. Any status but bought or cancelled is refused,
  // and the mark can be set after the plan's last day too. Order: body shape, then unknown entry.
  app.put("/shopping/plan/entries/:entryId/mark", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const status = readFields(request.body, ["status"])?.status;
    if (status !== "bought" && status !== "cancelled") return badBody(request, reply);
    const saved = await deps.shopping.setMark((request.params as { entryId: string }).entryId, status);
    if (!saved) return noEntry(request, reply);
    return answer(reply, 200, saved);
  });

  // IF-001@2.1.0 unmarkShoppingEntry (REQ-020/AC-006): the stored mark becomes none. An entry with no mark is unchanged.
  app.delete("/shopping/plan/entries/:entryId/mark", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const saved = await deps.shopping.setMark((request.params as { entryId: string }).entryId, null);
    if (!saved) return noEntry(request, reply);
    return answer(reply, 200, saved);
  });

  // IF-001@2.1.0 pairShoppingEntries (ADR-027/C-005, REQ-018/AC-013, AC-032). This entry keeps its amount; the partner is
  // sized so both give the same protein. Order: body shape, unknown entry, then every refusal reason together.
  app.put("/shopping/plan/entries/:entryId/alternative", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const fields = readFields(request.body, ["alternative_entry_id"]);
    const partnerId = fields?.alternative_entry_id;
    if (!fields || typeof partnerId !== "string" || partnerId === "") return badBody(request, reply);
    const entryId = (request.params as { entryId: string }).entryId;
    const plan = await deps.shopping.read();
    const entry = plan?.entries.find((stored) => stored.id === entryId);
    if (!plan || !entry) return noEntry(request, reply);
    if (partnerId === entryId) return pairRefused(request, reply, ["same_entry"]);
    const partner = plan.entries.find((stored) => stored.id === partnerId);
    const reasons: PairReason[] = [];
    if (!partner) reasons.push("partner_not_found");
    if (entry.alternative_entry_id !== null || (partner && partner.alternative_entry_id !== null)) reasons.push("already_paired");
    const mine = (await deps.products.get(entry.product_id))?.product;
    const theirs = partner ? (await deps.products.get(partner.product_id))?.product : undefined;
    // A-010: a product with 0 protein per 100 g cannot be paired.
    if (mine?.protein === 0 || theirs?.protein === 0) reasons.push("no_protein");
    if (reasons.length > 0) return pairRefused(request, reply, reasons);
    const amount = partner ? await partnerSize(deps, entry, { grams: entry.grams, pieces: entry.pieces }, partner) : undefined;
    if (!partner || !amount) return noEntry(request, reply);
    const saved = await deps.shopping.pairEntries(entryId, partnerId, amount);
    if (!saved) return pairRefused(request, reply, ["already_paired"]);
    return answer(reply, 200, saved);
  });

  // IF-001@2.1.0 unpairShoppingEntries: both keep their amounts and both count. An entry in no pair: not_paired.
  app.delete("/shopping/plan/entries/:entryId/alternative", async (request, reply) => {
    if (!(await requireOwner(deps, request))) return unauthorised(request, reply);
    const entryId = (request.params as { entryId: string }).entryId;
    const entry = (await deps.shopping.read())?.entries.find((stored) => stored.id === entryId);
    if (!entry) return noEntry(request, reply);
    if (entry.alternative_entry_id === null) return pairRefused(request, reply, ["not_paired"]);
    const saved = await deps.shopping.unpairEntries(entryId);
    if (!saved) return pairRefused(request, reply, ["not_paired"]);
    return answer(reply, 200, saved);
  });
}
