// IF-001@2.1.0 daily balance operations (REQ-018/AC-011): getDailyBalance and setDailyBalance.
// Fetch and run id are injected. Types follow architecture/system/interfaces/IF-001/openapi-2.1.0.yaml.

import type { FetchLike } from "./api";
import type { Nutrient } from "./targetsApi";

export const MEALS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"] as const;
export type Meal = (typeof MEALS)[number];

export const MEAL_LABELS: Record<Meal, string> = {
  breakfast: "Breakfast",
  brunch: "Brunch",
  lunch: "Lunch",
  afternoon_snack: "Afternoon snack",
  dinner: "Dinner",
};

/** The share of each meal, in percent of the daily target of one nutrient. */
export type ShareSet = Record<Meal, number>;

/** The shares as sent. A null is a missing share; the server answers balance.shares_missing. */
export type ShareInput = Record<Meal, number | null>;

export interface DailyBalance {
  calories: ShareSet | null;
  protein: ShareSet | null;
  fat: ShareSet | null;
}

/** The body of setDailyBalance. */
export interface BalanceBody {
  shares: ShareInput;
}
export type GetBalanceResult =
  | { kind: "ok"; balance: DailyBalance }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export type SetBalanceResult =
  | { kind: "ok"; shares: ShareSet }
  | { kind: "share_invalid"; code: "balance.share_invalid"; invalid: Meal[] }
  | { kind: "sum_not_100"; code: "balance.sum_not_100"; sum: number }
  | { kind: "shares_missing"; code: "balance.shares_missing"; missing: Meal[] }
  | { kind: "nutrient_unknown"; code: "balance.nutrient_unknown" }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export interface BalanceApi {
  getDailyBalance(): Promise<GetBalanceResult>;
  setDailyBalance(nutrient: Nutrient, body: BalanceBody): Promise<SetBalanceResult>;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function messageOf(body: unknown): string | null {
  if (isRecord(body) && typeof body.message === "string" && body.message !== "") return body.message;
  return null;
}

function mealsOf(x: unknown): Meal[] {
  if (!Array.isArray(x)) return [];
  return MEALS.filter((m) => x.includes(m));
}
// null is a nutrient with no saved balance; undefined is a body that is not a share set.
function parseShareSet(raw: unknown): ShareSet | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { breakfast, brunch, lunch, afternoon_snack, dinner } = raw;
  if (
    typeof breakfast !== "number" ||
    typeof brunch !== "number" ||
    typeof lunch !== "number" ||
    typeof afternoon_snack !== "number" ||
    typeof dinner !== "number"
  ) {
    return undefined;
  }
  return { breakfast, brunch, lunch, afternoon_snack, dinner };
}

function parseBalance(raw: unknown): DailyBalance | null {
  if (!isRecord(raw)) return null;
  const calories = parseShareSet(raw.calories);
  const protein = parseShareSet(raw.protein);
  const fat = parseShareSet(raw.fat);
  if (calories === undefined || protein === undefined || fat === undefined) return null;
  return { calories, protein, fat };
}

async function getResult(res: Response): Promise<GetBalanceResult> {
  if (res.status === 401) return { kind: "unauthorized" };
  const body = await readBody(res);
  if (res.status === 200) {
    const balance = parseBalance(body);
    if (balance) return { kind: "ok", balance };
  }
  return { kind: "failed", message: messageOf(body) };
}
async function setResult(res: Response): Promise<SetBalanceResult> {
  if (res.status === 401) return { kind: "unauthorized" };
  const body = await readBody(res);
  if (res.status === 200) {
    const shares = parseShareSet(body);
    return shares ? { kind: "ok", shares } : { kind: "failed", message: null };
  }
  if (res.status === 400 && isRecord(body)) {
    if (body.code === "balance.share_invalid") {
      return { kind: "share_invalid", code: "balance.share_invalid", invalid: mealsOf(body.invalid) };
    }
    if (body.code === "balance.sum_not_100" && typeof body.sum === "number") {
      return { kind: "sum_not_100", code: "balance.sum_not_100", sum: body.sum };
    }
  }
  if (res.status === 404 && isRecord(body) && body.code === "balance.nutrient_unknown") {
    return { kind: "nutrient_unknown", code: "balance.nutrient_unknown" };
  }
  if (res.status === 422 && isRecord(body) && body.code === "balance.shares_missing") {
    return { kind: "shares_missing", code: "balance.shares_missing", missing: mealsOf(body.missing) };
  }
  return { kind: "failed", message: messageOf(body) };
}

export function createBalanceApi(fetchFn: FetchLike, newRunId: () => string): BalanceApi {
  return {
    async getDailyBalance() {
      try {
        const res = await fetchFn("/shopping/balance", { method: "GET", headers: { "X-Run-Id": newRunId() } });
        return await getResult(res);
      } catch {
        return { kind: "failed", message: null };
      }
    },

    async setDailyBalance(nutrient, body) {
      try {
        const res = await fetchFn(`/shopping/balance/${encodeURIComponent(nutrient)}`, {
          method: "PUT",
          headers: { "X-Run-Id": newRunId(), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return await setResult(res);
      } catch {
        return { kind: "failed", message: null };
      }
    },
  };
}
