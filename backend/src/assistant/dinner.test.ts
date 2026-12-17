import { describe, expect, it } from "vitest";
import type { NutrientResult } from "../totals.js";
import { closerProposal, proposalDistance, type DinnerProposal } from "./dinner.js";

// Made up ranges: calories 1800 to 2200, protein 90 to 130, fat 50 to 80 (unless a test leaves one out).
const RANGES = { calories: [1800, 2200], protein: [90, 130], fat: [50, 80] } as const;

function nutrient(name: keyof typeof RANGES, total: number, ranged = true): NutrientResult {
  const [minimum, maximum] = RANGES[name];
  return {
    nutrient: name,
    unit: name === "calories" ? "kcal" : "g",
    total,
    minimum: ranged ? minimum : null,
    maximum: ranged ? maximum : null,
    status: !ranged ? "no_range" : total < minimum ? "yellow" : total > maximum ? "red" : "green",
    signed_number: null,
  };
}

const proposal = (id: string, nutrients: NutrientResult[]): DinnerProposal => ({
  items: [{ product_id: id, grams: 100, pieces: null }],
  nutrients,
});

describe("how far a proposal is from the ranges", () => {
  // cites: REQ-030/AC-007
  it("is 0 inside every range", () => {
    expect(proposalDistance([nutrient("calories", 2000), nutrient("protein", 90), nutrient("fat", 80)])).toBe(0);
  });

  // cites: REQ-030/AC-007
  it("sums the distance over the crossed limit for each nutrient outside its range", () => {
    // protein 45 under the minimum 90 is 0.5; fat 8 over the maximum 80 is 0.1.
    const sum = proposalDistance([nutrient("calories", 2000), nutrient("protein", 45), nutrient("fat", 88)]);
    expect(sum).toBeCloseTo(0.6, 10);
  });

  // cites: REQ-030/AC-007
  it("does not count a nutrient with no range", () => {
    expect(proposalDistance([nutrient("calories", 2000), nutrient("protein", 100), nutrient("fat", 500, false)])).toBe(0);
  });

  // cites: REQ-030/AC-007
  it("uses the distance itself when the crossed limit is 0", () => {
    const zero: NutrientResult = { ...nutrient("fat", 7), minimum: 0, maximum: 0, status: "red" };
    expect(proposalDistance([zero])).toBe(7);
  });
});

describe("the closest proposal", () => {
  // cites: REQ-030/AC-007
  it("keeps the first one when nothing was kept", () => {
    const first = proposal("a", [nutrient("protein", 60)]);
    expect(closerProposal(undefined, first)).toBe(first);
  });

  // cites: REQ-030/AC-007
  it("keeps the smaller sum, also when it came earlier", () => {
    const near = proposal("near", [nutrient("protein", 78)]);
    const far = proposal("far", [nutrient("protein", 60)]);
    expect(closerProposal(near, far)).toBe(near);
    expect(closerProposal(far, near)).toBe(near);
  });

  // cites: REQ-030/AC-007
  it("keeps the earlier one on a tie", () => {
    const earlier = proposal("earlier", [nutrient("protein", 78)]);
    const later = proposal("later", [nutrient("protein", 78)]);
    expect(closerProposal(earlier, later)).toBe(earlier);
  });

  // cites: REQ-030/AC-007, REQ-030/AC-008
  it("prefers a proposal inside every range to any other", () => {
    const outside = proposal("outside", [nutrient("protein", 89)]);
    const inside = proposal("inside", [nutrient("protein", 100)]);
    expect(closerProposal(outside, inside)).toBe(inside);
  });

  // cites: REQ-030/AC-007
  it("compares by the ranged nutrients only", () => {
    const withRange = proposal("a", [nutrient("protein", 80), nutrient("fat", 0, false)]);
    const other = proposal("b", [nutrient("protein", 85), nutrient("fat", 900, false)]);
    expect(closerProposal(withRange, other)).toBe(other);
  });
});
