import { describe, expect, it } from "vitest";
import type { ShareSet } from "./balance-store.js";
import { suggestShoppingEntries, weekWindow, type HistoryRow, type SuggestionInput, type SuggestionProduct } from "./shopping-suggestion.js";

const plain = (proteinPer100g: number): SuggestionProduct => ({ selectable: true, proteinPer100g, pieceWeightGrams: null });
const piece = (weight: number): SuggestionProduct => ({ selectable: true, proteinPer100g: 0, pieceWeightGrams: weight });
const gone = (proteinPer100g: number): SuggestionProduct => ({ selectable: false, proteinPer100g, pieceWeightGrams: null });
const shares = (dinner: number, afternoon = 0): ShareSet => ({
  breakfast: 0,
  brunch: 0,
  lunch: 0,
  afternoon_snack: afternoon,
  dinner,
});

// Four weeks of the same log: each row is the 4-week total, so the average is the weekly grams.
const four = (meal: HistoryRow["meal"], productId: string, weekly: number): HistoryRow => ({ meal, productId, grams: weekly * 4 });

const base: SuggestionInput = { rows: [], products: new Map(), weeksWithLog: 4, dailyProteinMidpoint: null, proteinShares: null };
const run = (over: Partial<SuggestionInput>) => suggestShoppingEntries({ ...base, ...over });

describe("weekWindow", () => {
  // cites: REQ-018/AC-027, REQ-018/AC-028, ADR-028/C-002
  it("on Saturday 2026-12-12 the week is 12-12 to 12-18 and the window 11-14 to 12-11", () => {
    expect(weekWindow("2026-12-12")).toEqual({
      startsOn: "2026-12-12",
      endsOn: "2026-12-18",
      historyFrom: "2026-11-14",
      historyTo: "2026-12-11",
    });
  });

  // cites: ADR-028/C-002, A-062
  it("on a Wednesday the week starts on the most recent Saturday", () => {
    const w = weekWindow("2026-12-16");
    expect(w.startsOn).toBe("2026-12-12");
    expect(w.endsOn).toBe("2026-12-18");
  });

  // cites: ADR-028/C-002, A-062
  it("on a Friday the week started 6 days earlier", () => {
    expect(weekWindow("2026-12-18").startsOn).toBe("2026-12-12");
  });
});

describe("suggestShoppingEntries", () => {
  // cites: REQ-018/AC-021, R-016
  it("scales dinner so its protein is the midpoint of the weekly target", () => {
    const result = run({
      rows: [four("dinner", "A", 700), four("dinner", "B", 1000)],
      products: new Map([["A", plain(20)], ["B", plain(7)]]),
      dailyProteinMidpoint: 120,
      proteinShares: shares(30),
    });
    expect(result).toEqual([
      { productId: "A", grams: 840, pieces: null },
      { productId: "B", grams: 1200, pieces: null },
    ]);
  });

  // cites: REQ-018/AC-022, R-016
  it("keeps the average grams of a meal whose history has no protein", () => {
    const result = run({
      rows: [four("afternoon_snack", "Z", 1400)],
      products: new Map([["Z", plain(0)]]),
      dailyProteinMidpoint: 120,
      proteinShares: shares(30, 20),
    });
    expect(result).toEqual([{ productId: "Z", grams: 1400, pieces: null }]);
  });

  // cites: REQ-018/AC-031, R-021
  it("does not scale a meal whose protein share is 0%", () => {
    const result = run({
      rows: [four("afternoon_snack", "Y", 500)],
      products: new Map([["Y", plain(5)]]),
      dailyProteinMidpoint: 120,
      proteinShares: shares(30, 0),
    });
    expect(result).toEqual([{ productId: "Y", grams: 500, pieces: null }]);
  });

  // cites: REQ-018/AC-023, R-019
  it("sums a product used at two meals into one entry", () => {
    const result = run({
      rows: [four("brunch", "Y", 300), four("afternoon_snack", "Y", 200)],
      products: new Map([["Y", plain(0)]]),
    });
    expect(result).toEqual([{ productId: "Y", grams: 500, pieces: null }]);
  });

  // cites: REQ-018/AC-034, R-019
  it("makes one entry for a product at one meal and no 0 g entry for other meals", () => {
    const result = run({ rows: [four("brunch", "Y", 300)], products: new Map([["Y", plain(0)]]) });
    expect(result).toEqual([{ productId: "Y", grams: 300, pieces: null }]);
  });

  // cites: REQ-018/AC-024, R-020
  it("does not scale when no balance is saved", () => {
    const result = run({
      rows: [four("dinner", "A", 700)],
      products: new Map([["A", plain(20)]]),
      dailyProteinMidpoint: 120,
      proteinShares: null,
    });
    expect(result).toEqual([{ productId: "A", grams: 700, pieces: null }]);
  });

  // cites: ADR-028/C-005, A-068
  it("does not scale when no protein range is in force", () => {
    const result = run({
      rows: [four("dinner", "A", 700)],
      products: new Map([["A", plain(20)]]),
      dailyProteinMidpoint: null,
      proteinShares: shares(30),
    });
    expect(result).toEqual([{ productId: "A", grams: 700, pieces: null }]);
  });

  // cites: REQ-018/AC-025, R-022
  it("leaves a soft-deleted product out of the list and out of the factor", () => {
    const result = run({
      rows: [four("dinner", "A", 700), four("dinner", "P", 600)],
      products: new Map([["A", plain(20)], ["P", gone(10)]]),
      dailyProteinMidpoint: 120,
      proteinShares: shares(30),
    });
    expect(result).toEqual([{ productId: "A", grams: 1260, pieces: null }]);
  });

  // cites: REQ-018/AC-026, R-022
  it("leaves out a replaced product and its unlogged new version", () => {
    const result = run({
      rows: [four("dinner", "P", 600)],
      products: new Map([["P", gone(10)], ["P2", plain(10)]]),
      dailyProteinMidpoint: 120,
      proteinShares: shares(30),
    });
    expect(result).toEqual([]);
  });

  // cites: REQ-018/AC-027, R-018
  it("divides by the weeks that have log entries, not by 4", () => {
    const result = run({
      rows: [{ meal: "dinner", productId: "A", grams: 800 }],
      products: new Map([["A", plain(20)]]),
      weeksWithLog: 2,
    });
    expect(result).toEqual([{ productId: "A", grams: 400, pieces: null }]);
  });

  // cites: REQ-018/AC-003, R-016
  it("uses the weeks that exist when fewer than 4 have a log", () => {
    const result = run({
      rows: [{ meal: "lunch", productId: "A", grams: 600 }],
      products: new Map([["A", plain(0)]]),
      weeksWithLog: 2,
    });
    expect(result).toEqual([{ productId: "A", grams: 300, pieces: null }]);
  });

  // cites: REQ-018/AC-004, R-016
  it("gives an empty list with no history", () => {
    const result = run({ weeksWithLog: 0, dailyProteinMidpoint: 120, proteinShares: shares(30) });
    expect(result).toEqual([]);
  });

  // cites: REQ-018/AC-002, R-016
  it("contains both products logged in every week", () => {
    const result = run({
      rows: [four("lunch", "A", 100), four("dinner", "B", 200)],
      products: new Map([["A", plain(0)], ["B", plain(0)]]),
    });
    expect(result.map((e) => e.productId).sort()).toEqual(["A", "B"]);
  });

  // cites: REQ-018/AC-029, R-023
  it("rounds 337.5 g up to 338 g", () => {
    const result = run({
      rows: [{ meal: "lunch", productId: "A", grams: 337.5 }],
      products: new Map([["A", plain(0)]]),
      weeksWithLog: 1,
    });
    expect(result).toEqual([{ productId: "A", grams: 338, pieces: null }]);
  });

  // cites: REQ-018/AC-030, R-003, R-023
  it("rounds 320 g of a 50 g piece product up to 7 pieces, 350 g", () => {
    const result = run({
      rows: [{ meal: "lunch", productId: "E", grams: 320 }],
      products: new Map([["E", piece(50)]]),
      weeksWithLog: 1,
    });
    expect(result).toEqual([{ productId: "E", grams: 350, pieces: 7 }]);
  });

  // cites: REQ-018/AC-036, R-003, R-023
  it("keeps 300 g of a 50 g piece product at 6 pieces, 300 g", () => {
    const result = run({
      rows: [{ meal: "lunch", productId: "E", grams: 300 }],
      products: new Map([["E", piece(50)]]),
      weeksWithLog: 1,
    });
    expect(result).toEqual([{ productId: "E", grams: 300, pieces: 6 }]);
  });

  // cites: REQ-018/AC-037, R-007, R-016
  it("lists a dish's products at their average weekly amounts, with no dish entry", () => {
    // An omelette once a week for 4 weeks: 4 x (2 eggs, 120 g; 50 g cheese), expanded by the caller.
    const result = run({
      rows: [
        { meal: "breakfast", productId: "eggs", grams: 480 },
        { meal: "breakfast", productId: "cheese", grams: 200 },
      ],
      products: new Map([["eggs", plain(13)], ["cheese", plain(25)]]),
    });
    expect(result).toEqual([
      { productId: "eggs", grams: 120, pieces: null },
      { productId: "cheese", grams: 50, pieces: null },
    ]);
  });
});
