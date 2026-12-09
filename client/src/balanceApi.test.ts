import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createBalanceApi } from "./balanceApi";

function fake(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { api: createBalanceApi(fn, () => "run-1"), calls };
}

const TWENTY = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };

describe("balance api", () => {
  // cites: IF-001@2.1.0#getDailyBalance, REQ-018/AC-011
  it("reads the saved balance with a null for a nutrient with none", async () => {
    const { api, calls } = fake(200, { calories: null, protein: TWENTY, fat: null });
    const result = await api.getDailyBalance();
    expect(calls[0]?.url).toBe("/shopping/balance");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(result).toEqual({ kind: "ok", balance: { calories: null, protein: TWENTY, fat: null } });
  });

  // cites: IF-001@2.1.0#getDailyBalance
  it("answers unauthorized on 401 when reading", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.getDailyBalance()).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.1.0#setDailyBalance, REQ-018/AC-011
  it("puts the five shares of one nutrient", async () => {
    const { api, calls } = fake(200, TWENTY);
    const result = await api.setDailyBalance("protein", { shares: TWENTY });
    expect(calls[0]?.url).toBe("/shopping/balance/protein");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ shares: TWENTY });
    expect(result).toEqual({ kind: "ok", shares: TWENTY });
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("maps balance.sum_not_100 with its sum", async () => {
    const { api } = fake(400, { code: "balance.sum_not_100", message: "x", sum: 90 });
    expect(await api.setDailyBalance("protein", { shares: TWENTY })).toEqual({
      kind: "sum_not_100",
      code: "balance.sum_not_100",
      sum: 90,
    });
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("maps balance.share_invalid with the meals concerned", async () => {
    const { api } = fake(400, { code: "balance.share_invalid", message: "x", invalid: ["lunch", "dinner"] });
    expect(await api.setDailyBalance("fat", { shares: TWENTY })).toEqual({
      kind: "share_invalid",
      code: "balance.share_invalid",
      invalid: ["lunch", "dinner"],
    });
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("maps balance.shares_missing with the meals missing", async () => {
    const { api } = fake(422, { code: "balance.shares_missing", message: "x", missing: ["brunch"] });
    expect(await api.setDailyBalance("fat", { shares: { ...TWENTY, brunch: null } })).toEqual({
      kind: "shares_missing",
      code: "balance.shares_missing",
      missing: ["brunch"],
    });
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("maps balance.nutrient_unknown", async () => {
    const { api } = fake(404, { code: "balance.nutrient_unknown", message: "x" });
    expect(await api.setDailyBalance("protein", { shares: TWENTY })).toEqual({
      kind: "nutrient_unknown",
      code: "balance.nutrient_unknown",
    });
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("answers unauthorized on 401 when saving", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.setDailyBalance("protein", { shares: TWENTY })).toEqual({ kind: "unauthorized" });
  });
});
