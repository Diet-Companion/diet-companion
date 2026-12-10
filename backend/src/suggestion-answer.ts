import { isMeal, type Meal } from "./plan-store.js";

/** One item of the answer, as parsed: the shape is checked, the content is not (ADR-031/C-001, C-002). */
export type AnswerItem =
  | { kind: "product"; product_id: string; unit: "grams" | "pieces"; amount: number }
  | { kind: "dish"; dish_id: string };

export interface AnswerMeal {
  meal: Meal;
  items: AnswerItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The object has exactly these keys, no more and no fewer. */
function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function readItem(value: unknown): AnswerItem | undefined {
  if (!isRecord(value)) return undefined;
  if (hasKeys(value, ["dish_id"])) {
    return typeof value.dish_id === "string" ? { kind: "dish", dish_id: value.dish_id } : undefined;
  }
  const unit = hasKeys(value, ["product_id", "grams"]) ? "grams" : hasKeys(value, ["product_id", "pieces"]) ? "pieces" : undefined;
  if (unit === undefined) return undefined;
  const productId = value.product_id;
  const amount = value[unit];
  if (typeof productId !== "string" || typeof amount !== "number") return undefined;
  return { kind: "product", product_id: productId, unit, amount };
}

/**
 * Parses the reply text of the provider (ADR-031/C-001): one JSON object {meals:[{meal, items:[...]}]} with no unknown
 * field and no wrong type. Undefined when the text is not that, which the caller maps to suggestion.unusable.
 * It checks no item content: unknown ids, amounts and piece weights are the caller's to drop (ADR-031/C-002).
 */
export function parseSuggestionAnswer(text: string): AnswerMeal[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || !hasKeys(value, ["meals"]) || !Array.isArray(value.meals)) return undefined;
  const meals: AnswerMeal[] = [];
  for (const part of value.meals as unknown[]) {
    if (!isRecord(part) || !hasKeys(part, ["meal", "items"]) || !isMeal(part.meal) || !Array.isArray(part.items)) {
      return undefined;
    }
    const items: AnswerItem[] = [];
    for (const raw of part.items as unknown[]) {
      const item = readItem(raw);
      if (item === undefined) return undefined;
      items.push(item);
    }
    meals.push({ meal: part.meal, items });
  }
  return meals;
}
