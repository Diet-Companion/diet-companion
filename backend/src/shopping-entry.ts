/** Reasons of IF-001@2.1.0 ShoppingEntryInvalid, in the order the spec lists them. */
export type EntryReason =
  | "subject_missing"
  | "product_not_found"
  | "product_not_selectable"
  | "product_already_on_plan"
  | "amount_missing"
  | "amount_invalid"
  | "piece_without_weight";

/** The body as a plain object whose keys are all allowed, or undefined (answered as request.invalid). */
export function readFields(body: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const fields = body as Record<string, unknown>;
  return Object.keys(fields).every((key) => allowed.includes(key)) ? fields : undefined;
}

function isGiven(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isWholeAndPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * The amount rules of NewShoppingEntry and ShoppingEntryChange: exactly one of grams and pieces (amount_missing),
 * a whole number of 1 or more (amount_invalid), pieces only for a product with a piece weight (piece_without_weight).
 * `hasPieceWeight` is true when the product is not known, so the piece check is skipped.
 */
export function amountReasons(grams: unknown, pieces: unknown, hasPieceWeight: boolean): EntryReason[] {
  const givenGrams = isGiven(grams);
  const givenPieces = isGiven(pieces);
  if (givenGrams === givenPieces) return ["amount_missing"];
  if (!isWholeAndPositive(givenGrams ? grams : pieces)) return ["amount_invalid"];
  if (givenPieces && !hasPieceWeight) return ["piece_without_weight"];
  return [];
}

/** The amount of fields that passed amountReasons: one number, the other null. */
export function amountOf(fields: Record<string, unknown>): { grams: number | null; pieces: number | null } {
  return isGiven(fields.grams)
    ? { grams: fields.grams as number, pieces: null }
    : { grams: null, pieces: fields.pieces as number };
}
