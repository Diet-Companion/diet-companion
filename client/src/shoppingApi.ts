// IF-001@2.1.0 shopping plan operations (REQ-018): getShoppingPlan and startShoppingPlan.
// Fetch and run id are injected. Types follow architecture/system/interfaces/IF-001/openapi-2.1.0.yaml.
// The client computes nothing (ADR-027/C-008): every number and date is kept as the server sent it.

import type { FetchLike } from "./api";
import { isMeal, isRecord, messageOf, type Meal, type NutrientResult } from "./planApi";

/** The product of an entry: what the plan screen shows of it. */
export interface ShoppingProduct {
  id: string;
  name: string;
  shop: string;
  type: string | null;
}

export interface ShoppingEntry {
  id: string;
  product: ShoppingProduct;
  grams: number | null;
  /** Set when the amount is given in pieces. */
  pieces: number | null;
  /** Grams, or pieces times the piece weight, computed by the server (REQ-018/AC-005, AC-030). */
  weight_grams: number;
}

export interface MealTarget {
  meal: Meal;
  nutrient: NutrientResult["nutrient"];
  share: number;
  minimum: number;
  maximum: number;
  unit: "kcal" | "g";
}

export interface ShoppingPlan {
  id: string;
  starts_on: string;
  ends_on: string;
  today: string;
  ended: boolean;
  entries: ShoppingEntry[];
  totals: NutrientResult[];
  meal_targets: MealTarget[];
}

export type StartPlanResult =
  | { kind: "ok"; plan: ShoppingPlan }
  | { kind: "unauthorized" }
  | { kind: "failed"; code: string | null; message: string | null };

/** no_plan is the 404 shopping.plan_not_found: no weekly plan exists yet. */
export type GetPlanResult = StartPlanResult | { kind: "no_plan" };

export interface ShoppingApi {
  getShoppingPlan(): Promise<GetPlanResult>;
  startShoppingPlan(): Promise<StartPlanResult>;
}

const NUTRIENTS: readonly string[] = ["calories", "protein", "fat"];
const STATUSES: readonly string[] = ["green", "yellow", "red", "no_range"];

function parseProduct(raw: unknown): ShoppingProduct | null {
  if (!isRecord(raw)) return null;
  const { id, name, shop, type } = raw;
  if (typeof id !== "string" || typeof name !== "string" || typeof shop !== "string") return null;
  return { id, name, shop, type: typeof type === "string" && type !== "" ? type : null };
}

function amountOf(x: unknown): number | null {
  return typeof x === "number" ? x : null;
}

function parseEntry(raw: unknown): ShoppingEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.weight_grams !== "number") return null;
  const product = parseProduct(raw.product);
  if (!product) return null;
  return {
    id: raw.id,
    product,
    grams: amountOf(raw.grams),
    pieces: amountOf(raw.pieces),
    weight_grams: raw.weight_grams,
  };
}

function boundOf(x: unknown): number | null | undefined {
  if (x === null) return null;
  return typeof x === "number" ? x : undefined;
}

function parseNutrient(raw: unknown): NutrientResult | null {
  if (!isRecord(raw)) return null;
  const { nutrient, unit, total, status, signed_number: signed } = raw;
  if (typeof nutrient !== "string" || !NUTRIENTS.includes(nutrient)) return null;
  if (unit !== "kcal" && unit !== "g") return null;
  if (typeof total !== "number" || typeof status !== "string" || !STATUSES.includes(status)) return null;
  const minimum = boundOf(raw.minimum);
  const maximum = boundOf(raw.maximum);
  if (minimum === undefined || maximum === undefined) return null;
  if (signed !== null && typeof signed !== "string") return null;
  return {
    nutrient: nutrient as NutrientResult["nutrient"],
    unit,
    total,
    minimum,
    maximum,
    status: status as NutrientResult["status"],
    signed_number: signed,
  };
}

function parseMealTarget(raw: unknown): MealTarget | null {
  if (!isRecord(raw) || !isMeal(raw.meal)) return null;
  const { nutrient, share, minimum, maximum, unit } = raw;
  if (typeof nutrient !== "string" || !NUTRIENTS.includes(nutrient)) return null;
  if (typeof share !== "number" || typeof minimum !== "number" || typeof maximum !== "number") return null;
  if (unit !== "kcal" && unit !== "g") return null;
  return { meal: raw.meal, nutrient: nutrient as MealTarget["nutrient"], share, minimum, maximum, unit };
}

function parseList<T>(raw: unknown, parse: (x: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  const out: T[] = [];
  for (const item of raw) {
    const parsed = parse(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

function parsePlan(raw: unknown): ShoppingPlan | null {
  if (!isRecord(raw)) return null;
  const { id, starts_on: startsOn, ends_on: endsOn, today, ended } = raw;
  if (typeof id !== "string" || typeof startsOn !== "string" || typeof endsOn !== "string") return null;
  if (typeof today !== "string" || typeof ended !== "boolean") return null;
  const entries = parseList(raw.entries, parseEntry);
  const totals = parseList(raw.totals, parseNutrient);
  const mealTargets = parseList(raw.meal_targets, parseMealTarget);
  if (!entries || !totals || !mealTargets) return null;
  return {
    id,
    starts_on: startsOn,
    ends_on: endsOn,
    today,
    ended,
    entries,
    totals,
    meal_targets: mealTargets,
  };
}

export function createShoppingApi(fetchFn: FetchLike, newRunId: () => string): ShoppingApi {
  async function send(method: "GET" | "POST"): Promise<{ status: number; body: unknown } | null> {
    try {
      const res = await fetchFn("/shopping/plan", { method, headers: { "X-Run-Id": newRunId() } });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch {
      return null;
    }
  }

  function failed(body: unknown): StartPlanResult {
    const code = isRecord(body) && typeof body.code === "string" ? body.code : null;
    return { kind: "failed", code, message: messageOf(body) };
  }

  function read(r: { status: number; body: unknown } | null, okStatus: number): StartPlanResult {
    if (!r) return { kind: "failed", code: null, message: null };
    if (r.status === 401) return { kind: "unauthorized" };
    if (r.status === okStatus) {
      const plan = parsePlan(r.body);
      return plan ? { kind: "ok", plan } : { kind: "failed", code: null, message: null };
    }
    return failed(r.body);
  }

  return {
    async getShoppingPlan() {
      const r = await send("GET");
      if (r && r.status === 404 && isRecord(r.body) && r.body.code === "shopping.plan_not_found") {
        return { kind: "no_plan" };
      }
      return read(r, 200);
    },

    // No body is sent: the server builds the suggestion (ADR-028), the client only shows it.
    async startShoppingPlan() {
      return read(await send("POST"), 201);
    },
  };
}
