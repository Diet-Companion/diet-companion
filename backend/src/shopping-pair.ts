import type { ShoppingAmount } from "./shopping-plan-store.js";
import { roundTotal } from "./totals.js";

/** Reasons of IF-001@2.1.0 PairInvalid, in the order the spec lists them. */
export type PairReason = "same_entry" | "partner_not_found" | "already_paired" | "no_protein" | "not_paired";

/** The weight in grams of an amount: grams, or pieces times the piece weight of the product. */
export function weightOf(amount: ShoppingAmount, pieceWeight: number | undefined): number {
  return amount.grams ?? (amount.pieces ?? 0) * (pieceWeight ?? 0);
}

export interface PartnerSizing {
  /** Weight in grams of the entry that keeps its amount. */
  entryWeight: number;
  entryProtein: number;
  partnerProtein: number;
  partnerPieceWeight: number | undefined;
  /** True when the partner is stored in pieces. */
  partnerInPieces: boolean;
}

/**
 * The amount of the partner so both give the same protein (R-017, A-010, ADR-027/C-005). The grams are rounded once
 * with the ADR-021/C-001 function (A-066); a partner stored in pieces then goes up to whole pieces, as a suggested amount
 * does. The result is at least 1, as every stored amount is.
 */
export function sizePartner(input: PartnerSizing): ShoppingAmount {
  const unrounded = (input.entryWeight * input.entryProtein) / input.partnerProtein;
  const grams = Math.max(1, roundTotal(unrounded));
  const pieceWeight = input.partnerPieceWeight;
  if (input.partnerInPieces && pieceWeight !== undefined && pieceWeight > 0) {
    return { grams: null, pieces: Math.max(1, Math.ceil(Number((grams / pieceWeight).toFixed(6)))) };
  }
  return { grams, pieces: null };
}
