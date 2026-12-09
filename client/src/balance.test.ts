import { describe, expect, it } from "vitest";
import type { BalanceApi, BalanceBody, DailyBalance, SetBalanceResult } from "./balanceApi";
import { loadBalance, saveBalance, setShare, typedSum } from "./balance";
import type { Nutrient } from "./targetsApi";

const TWENTY = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };
const MEAL_IDS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"] as const;

function fakeApi(balance: DailyBalance, answer: SetBalanceResult) {
  const sent: { nutrient: Nutrient; body: BalanceBody }[] = [];
  const api: BalanceApi = {
    getDailyBalance: async () => ({ kind: "ok", balance }),
    setDailyBalance: async (nutrient, body) => {
      sent.push({ nutrient, body });
      return answer;
    },
  };
  return { api, sent };
}

const NONE: DailyBalance = { calories: null, protein: null, fat: null };

describe("daily balance logic", () => {
  // cites: REQ-018/AC-011
  it("fills the fields with a saved protein balance of 20 percent per meal", async () => {
    const { api } = fakeApi({ ...NONE, protein: TWENTY }, { kind: "ok", shares: TWENTY });
    const loaded = await loadBalance(api);
    expect(loaded.kind).toBe("ok");
    if (loaded.kind !== "ok") return;
    expect(loaded.state.fields.protein).toEqual({
      breakfast: "20",
      brunch: "20",
      lunch: "20",
      afternoon_snack: "20",
      dinner: "20",
    });
    expect(typedSum(loaded.state.fields.protein)).toBe(100);
  });

  // cites: REQ-018/AC-011
  it("leaves a nutrient with no saved balance empty", async () => {
    const { api } = fakeApi({ ...NONE, protein: TWENTY }, { kind: "ok", shares: TWENTY });
    const loaded = await loadBalance(api);
    if (loaded.kind !== "ok") throw new Error("load failed");
    for (const meal of Object.values(loaded.state.fields.calories)) expect(meal).toBe("");
    for (const meal of Object.values(loaded.state.fields.fat)) expect(meal).toBe("");
  });

  // cites: REQ-018/AC-011
  it("saves protein with 20 five times and sends those five shares only", async () => {
    const { api, sent } = fakeApi(NONE, { kind: "ok", shares: TWENTY });
    const loaded = await loadBalance(api);
    if (loaded.kind !== "ok") throw new Error("load failed");
    let state = loaded.state;
    for (const m of MEAL_IDS) state = setShare(state, "protein", m, "20");
    expect(typedSum(state.fields.protein)).toBe(100);
    const result = await saveBalance(api, state, "protein");
    expect(sent).toEqual([{ nutrient: "protein", body: { shares: TWENTY } }]);
    expect(result.kind).toBe("state");
    if (result.kind !== "state") return;
    expect(result.state.saved.protein).toBe(true);
    expect(result.state.errors.protein).toBeNull();
  });

  // cites: REQ-018/AC-011
  it("shows balance.sum_not_100 with its sum and keeps the typed values", async () => {
    const { api } = fakeApi(NONE, { kind: "sum_not_100", code: "balance.sum_not_100", sum: 110 });
    const loaded = await loadBalance(api);
    if (loaded.kind !== "ok") throw new Error("load failed");
    let state = loaded.state;
    for (const m of MEAL_IDS) state = setShare(state, "protein", m, m === "dinner" ? "30" : "20");
    const result = await saveBalance(api, state, "protein");
    if (result.kind !== "state") throw new Error("unexpected");
    expect(result.state.errors.protein).toEqual({ code: "balance.sum_not_100", sum: 110, meals: [] });
    expect(result.state.fields.protein.dinner).toBe("30");
    expect(result.state.fields.protein.breakfast).toBe("20");
    expect(result.state.saved.protein).toBe(false);
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("sends an empty field as null so the server refuses it", async () => {
    const { api, sent } = fakeApi(NONE, { kind: "shares_missing", code: "balance.shares_missing", missing: ["lunch"] });
    const loaded = await loadBalance(api);
    if (loaded.kind !== "ok") throw new Error("load failed");
    let state = loaded.state;
    for (const m of ["breakfast", "brunch", "afternoon_snack", "dinner"] as const) {
      state = setShare(state, "fat", m, "25");
    }
    const result = await saveBalance(api, state, "fat");
    expect(sent[0]?.body.shares.lunch).toBeNull();
    if (result.kind !== "state") throw new Error("unexpected");
    expect(result.state.errors.fat?.meals).toEqual(["lunch"]);
  });
});
