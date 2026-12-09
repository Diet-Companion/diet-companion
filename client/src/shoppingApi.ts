// IF-001@2.1.0 shopping plan operations (REQ-018, REQ-019, REQ-020): getShoppingPlan, startShoppingPlan,
// addShoppingEntry, changeShoppingEntry, removeShoppingEntry, pairShoppingEntries, unpairShoppingEntries,
// markShoppingEntry, unmarkShoppingEntry and getShoppingList.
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

/** The other entry of a pair of alternatives (REQ-018/AC-032, R-024). */
export interface ShoppingAlternative {
  entry_id: string;
  product_id: string;
  name: string;
  shop: string;
}

/** The mark the Owner sets (REQ-020/AC-003, AC-004). */
export type MarkStatus = "bought" | "cancelled";

/** The status of an entry as the server returned it (R-028, ADR-029). */
export type EntryStatus = "unmarked" | MarkStatus;

export interface ShoppingEntry {
  id: string;
  product: ShoppingProduct;
  grams: number | null;
  /** Set when the amount is given in pieces. */
  pieces: number | null;
  /** Grams, or pieces times the piece weight, computed by the server (REQ-018/AC-005, AC-030). */
  weight_grams: number;
  /** The stored mark, or null. Absent means unknown, so no undo is offered. */
  mark?: MarkStatus | null;
  /** The status as returned; never derived on the client (ADR-029/C-002). */
  status?: EntryStatus;
  /** The partner of a pair, or null. Absent is read as null. */
  alternative?: ShoppingAlternative | null;
  /** False for the entry of a pair that does not count towards the targets (REQ-018/AC-014). Absent is read as true. */
  counts_towards_targets?: boolean;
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

/** The amount of an entry: exactly one of grams and pieces, as the Owner typed it. */
export interface EntryAmount {
  grams?: number;
  pieces?: number;
}

export interface NewEntryRequest extends EntryAmount {
  product_id: string;
}

/** The answer to an entry call. invalid is the 400 shopping.entry_invalid with its reasons. */
export type EntryResult =
  | { kind: "ok"; plan: ShoppingPlan }
  | { kind: "unauthorized" }
  | { kind: "invalid"; reasons: string[]; message: string | null }
  | { kind: "entry_not_found"; message: string | null }
  | { kind: "no_plan"; message: string | null }
  | { kind: "failed"; code: string | null; message: string | null };

/** The answer to a pair or unpair call. pair_invalid is the 400 shopping.pair_invalid with its reasons. */
export type PairResult =
  | { kind: "ok"; plan: ShoppingPlan }
  | { kind: "unauthorized" }
  | { kind: "pair_invalid"; reasons: string[]; message: string | null }
  | { kind: "entry_not_found"; message: string | null }
  | { kind: "no_plan"; message: string | null }
  | { kind: "failed"; code: string | null; message: string | null };

/** A product the Owner can choose for the plan (REQ-020/AC-013). */
export interface ShoppingChoice {
  id: string;
  name: string;
  shop: string;
  /** True when the product has a piece weight, so its amount is given in pieces. */
  by_piece: boolean;
}

export type ChoicesResult =
  | { kind: "ok"; products: ShoppingChoice[] }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export interface ShoppingEditApi {
  addShoppingEntry(request: NewEntryRequest): Promise<EntryResult>;
  changeShoppingEntry(id: string, amount: EntryAmount): Promise<EntryResult>;
  removeShoppingEntry(id: string): Promise<EntryResult>;
  /** The selectable products only: a soft-deleted or replaced product is left out. */
  listSelectableProducts(): Promise<ChoicesResult>;
}

/** Pairing two entries as alternatives (REQ-018/AC-032). Each call returns the full plan. */
export interface ShoppingPairApi {
  pairShoppingEntries(entryId: string, alternativeEntryId: string): Promise<PairResult>;
  unpairShoppingEntries(entryId: string): Promise<PairResult>;
}

/** Marking entries (REQ-020/AC-003 to AC-006). Each call returns the full plan, which replaces the shown one. */
export interface ShoppingMarkApi {
  markShoppingEntry(entryId: string, status: MarkStatus): Promise<EntryResult>;
  unmarkShoppingEntry(entryId: string): Promise<EntryResult>;
}

/** One shop group of the list, in the position the server gave it. */
export interface ShoppingListGroup {
  shop: string;
  position: number;
  items: ShoppingEntry[];
}

/** The shopping list: groups and items in their final order (REQ-019, ADR-027/C-006). */
export interface ShoppingList {
  plan_id: string;
  starts_on: string;
  ends_on: string;
  ended: boolean;
  groups: ShoppingListGroup[];
}

/** no_plan is the 404 shopping.plan_not_found. */
export type ListResult =
  | { kind: "ok"; list: ShoppingList }
  | { kind: "unauthorized" }
  | { kind: "no_plan" }
  | { kind: "failed"; code: string | null; message: string | null };

export interface ShoppingListApi {
  getShoppingList(): Promise<ListResult>;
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

/** The alternative of an entry. Missing or malformed is read as no alternative. */
function parseAlternative(raw: unknown): ShoppingAlternative | null {
  if (!isRecord(raw)) return null;
  const { entry_id: entryId, product_id: productId, name, shop } = raw;
  if (typeof entryId !== "string" || typeof productId !== "string") return null;
  if (typeof name !== "string" || typeof shop !== "string") return null;
  return { entry_id: entryId, product_id: productId, name, shop };
}

function markOf(x: unknown): MarkStatus | null {
  return x === "bought" || x === "cancelled" ? x : null;
}

function statusOf(x: unknown): EntryStatus | undefined {
  return x === "unmarked" || x === "bought" || x === "cancelled" ? x : undefined;
}

function parseEntry(raw: unknown): ShoppingEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.weight_grams !== "number") return null;
  const product = parseProduct(raw.product);
  if (!product) return null;
  const status = statusOf(raw.status);
  return {
    id: raw.id,
    product,
    grams: amountOf(raw.grams),
    pieces: amountOf(raw.pieces),
    weight_grams: raw.weight_grams,
    alternative: parseAlternative(raw.alternative),
    counts_towards_targets: raw.counts_towards_targets !== false,
    // mark and status are kept exactly as returned; absent stays absent.
    ...("mark" in raw ? { mark: markOf(raw.mark) } : {}),
    ...(status !== undefined ? { status } : {}),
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

function parseGroup(raw: unknown): ShoppingListGroup | null {
  if (!isRecord(raw) || typeof raw.shop !== "string" || typeof raw.position !== "number") return null;
  const items = parseList(raw.items, parseEntry);
  return items ? { shop: raw.shop, position: raw.position, items } : null;
}

/** The list as returned: groups and items keep the order the server gave (ADR-027/C-006). */
function parseShoppingList(raw: unknown): ShoppingList | null {
  if (!isRecord(raw)) return null;
  const { plan_id: planId, starts_on: startsOn, ends_on: endsOn, ended } = raw;
  if (typeof planId !== "string" || typeof startsOn !== "string" || typeof endsOn !== "string") return null;
  if (typeof ended !== "boolean") return null;
  const groups = parseList(raw.groups, parseGroup);
  return groups ? { plan_id: planId, starts_on: startsOn, ends_on: endsOn, ended, groups } : null;
}

/** A selectable product of listProducts. A deleted or not selectable one is left out (REQ-020/AC-013, R-006). */
function parseChoice(raw: unknown): ShoppingChoice | null {
  if (!isRecord(raw)) return null;
  const { id, name, shop } = raw;
  if (typeof id !== "string" || typeof name !== "string" || typeof shop !== "string") return null;
  if (raw.deleted === true || raw.selectable === false) return null;
  return { id, name, shop, by_piece: raw.counted_by_piece === true || typeof raw.piece_weight === "number" };
}

type Reply = { status: number; body: unknown } | null;

const ENTRIES = "/shopping/plan/entries";

function codeOf(body: unknown): string | null {
  return isRecord(body) && typeof body.code === "string" ? body.code : null;
}

/** Reads the answer of an entry call: the full plan on success, a named refusal otherwise. */
function entryReply(r: Reply, okStatus: number): EntryResult {
  if (!r) return { kind: "failed", code: null, message: null };
  if (r.status === 401) return { kind: "unauthorized" };
  if (r.status === okStatus) {
    const plan = parsePlan(r.body);
    return plan ? { kind: "ok", plan } : { kind: "failed", code: null, message: null };
  }
  const code = codeOf(r.body);
  const message = messageOf(r.body);
  if (r.status === 400 && code === "shopping.entry_invalid") {
    const raw = isRecord(r.body) ? r.body.reasons : null;
    const reasons = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    return { kind: "invalid", reasons, message };
  }
  if (r.status === 404 && code === "shopping.entry_not_found") return { kind: "entry_not_found", message };
  if (r.status === 404 && code === "shopping.plan_not_found") return { kind: "no_plan", message };
  return { kind: "failed", code, message };
}

/** Reads the answer of a pair or unpair call: the full plan, the 400 shopping.pair_invalid with reasons, or a 404. */
function pairReply(r: Reply): PairResult {
  if (r && r.status === 400 && codeOf(r.body) === "shopping.pair_invalid") {
    const raw = isRecord(r.body) ? r.body.reasons : null;
    const reasons = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    return { kind: "pair_invalid", reasons, message: messageOf(r.body) };
  }
  const base = entryReply(r, 200);
  if (base.kind === "invalid") return { kind: "failed", code: "shopping.entry_invalid", message: base.message };
  return base;
}

export function createShoppingApi(
  fetchFn: FetchLike,
  newRunId: () => string,
): ShoppingApi & ShoppingEditApi & ShoppingPairApi & ShoppingMarkApi & ShoppingListApi {
  async function send(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    payload?: unknown,
  ): Promise<Reply> {
    try {
      const headers: Record<string, string> = { "X-Run-Id": newRunId() };
      const init: RequestInit = { method, headers };
      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(payload);
      }
      const res = await fetchFn(path, init);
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
    return { kind: "failed", code: codeOf(body), message: messageOf(body) };
  }

  function read(r: Reply, okStatus: number): StartPlanResult {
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
      const r = await send("GET", "/shopping/plan");
      if (r && r.status === 404 && isRecord(r.body) && r.body.code === "shopping.plan_not_found") {
        return { kind: "no_plan" };
      }
      return read(r, 200);
    },

    // No body is sent: the server builds the suggestion (ADR-028), the client only shows it.
    async startShoppingPlan() {
      return read(await send("POST", "/shopping/plan"), 201);
    },

    async addShoppingEntry(request) {
      return entryReply(await send("POST", ENTRIES, request), 201);
    },

    async changeShoppingEntry(id, amount) {
      return entryReply(await send("PATCH", `${ENTRIES}/${encodeURIComponent(id)}`, amount), 200);
    },

    async removeShoppingEntry(id) {
      return entryReply(await send("DELETE", `${ENTRIES}/${encodeURIComponent(id)}`), 200);
    },

    // The server sizes the partner (ADR-027/C-008); the client sends only the two entry ids.
    async pairShoppingEntries(entryId, alternativeEntryId) {
      const path = `${ENTRIES}/${encodeURIComponent(entryId)}/alternative`;
      return pairReply(await send("PUT", path, { alternative_entry_id: alternativeEntryId }));
    },

    async unpairShoppingEntries(entryId) {
      return pairReply(await send("DELETE", `${ENTRIES}/${encodeURIComponent(entryId)}/alternative`));
    },

    // The server derives the status (ADR-029); the client sends the mark and shows the returned plan.
    async markShoppingEntry(entryId, status) {
      const path = `${ENTRIES}/${encodeURIComponent(entryId)}/mark`;
      return entryReply(await send("PUT", path, { status }), 200);
    },

    async unmarkShoppingEntry(entryId) {
      return entryReply(await send("DELETE", `${ENTRIES}/${encodeURIComponent(entryId)}/mark`), 200);
    },

    async getShoppingList() {
      const r = await send("GET", "/shopping/list");
      if (!r) return { kind: "failed", code: null, message: null };
      if (r.status === 401) return { kind: "unauthorized" };
      if (r.status === 404 && codeOf(r.body) === "shopping.plan_not_found") return { kind: "no_plan" };
      if (r.status === 200) {
        const list = parseShoppingList(r.body);
        return list ? { kind: "ok", list } : { kind: "failed", code: null, message: null };
      }
      return { kind: "failed", code: codeOf(r.body), message: messageOf(r.body) };
    },

    async listSelectableProducts() {
      const r = await send("GET", "/products");
      if (!r) return { kind: "failed", message: null };
      if (r.status === 401) return { kind: "unauthorized" };
      if (r.status !== 200 || !Array.isArray(r.body)) return { kind: "failed", message: messageOf(r.body) };
      const products: ShoppingChoice[] = [];
      for (const raw of r.body) {
        const choice = parseChoice(raw);
        if (choice) products.push(choice);
      }
      return { kind: "ok", products };
    },
  };
}
