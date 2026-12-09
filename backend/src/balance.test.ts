import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryBalanceStore, type BalanceNutrient, type ShareSet } from "./balance-store.js";

const EVEN: ShareSet = { breakfast: 20, brunch: 20, lunch: 20, afternoon_snack: 20, dinner: 20 };

function setup(owner = true) {
  const balance = new InMemoryBalanceStore();
  const saves: BalanceNutrient[] = [];
  const original = balance.save.bind(balance);
  balance.save = async (nutrient, shares) => {
    saves.push(nutrient);
    return original(nutrient, shares);
  };
  const app = buildApp({ balanceStore: balance, isOwner: owner ? () => true : undefined });
  return { app, balance, saves };
}

type App = ReturnType<typeof setup>["app"];

const put = (app: App, nutrient: string, shares: unknown) =>
  app.inject({ method: "PUT", url: `/shopping/balance/${nutrient}`, payload: { shares } as object });
const get = (app: App) => app.inject({ method: "GET", url: "/shopping/balance" });

describe("daily balance", () => {
  // cites: REQ-018/AC-011
  it("saves protein 20% for each of the 5 meals and reads those shares back", async () => {
    const { app } = setup();
    expect((await get(app)).json()).toEqual({ calories: null, protein: null, fat: null });
    const res = await put(app, "protein", EVEN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(EVEN);
    expect((await get(app)).json()).toEqual({ calories: null, protein: EVEN, fat: null });
  });

  // cites: REQ-018/AC-011
  it("refuses a share that is not a whole number from 0 to 100 with balance.share_invalid and saves nothing", async () => {
    const { app, saves } = setup();
    const res = await put(app, "protein", { ...EVEN, breakfast: 12.5, dinner: 101, lunch: "20" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("balance.share_invalid");
    expect(res.json().invalid).toEqual(["breakfast", "lunch", "dinner"]);
    const negative = await put(app, "protein", { ...EVEN, brunch: -5, lunch: 25 });
    expect(negative.statusCode).toBe(400);
    expect(negative.json().invalid).toEqual(["brunch"]);
    expect(saves).toEqual([]);
    expect((await get(app)).json().protein).toBeNull();
  });

  // cites: REQ-018/AC-011, A-007
  it("refuses shares that do not sum to 100 with balance.sum_not_100 and saves nothing", async () => {
    const { app, saves } = setup();
    const res = await put(app, "protein", { ...EVEN, dinner: 10 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("balance.sum_not_100");
    expect(res.json().sum).toBe(90);
    expect(saves).toEqual([]);
    expect((await get(app)).json().protein).toBeNull();
  });

  // cites: REQ-018/AC-011
  it("refuses a missing or null share with balance.shares_missing and saves nothing", async () => {
    const { app, saves } = setup();
    const missing = await put(app, "fat", { breakfast: 25, brunch: 25, lunch: 25, afternoon_snack: 25 });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().code).toBe("balance.shares_missing");
    expect(missing.json().missing).toEqual(["dinner"]);
    const nulled = await put(app, "fat", { ...EVEN, breakfast: null });
    expect(nulled.statusCode).toBe(422);
    expect(nulled.json().missing).toEqual(["breakfast"]);
    const none = await app.inject({ method: "PUT", url: "/shopping/balance/fat", payload: {} });
    expect(none.statusCode).toBe(422);
    expect(none.json().missing).toHaveLength(5);
    expect(saves).toEqual([]);
    expect((await get(app)).json().fat).toBeNull();
  });

  // cites: REQ-018/AC-011
  it("refuses a nutrient other than calories, protein and fat with balance.nutrient_unknown and saves nothing", async () => {
    const { app, saves } = setup();
    const res = await put(app, "salt", EVEN);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("balance.nutrient_unknown");
    expect(saves).toEqual([]);
  });

  // cites: REQ-018/AC-011
  it("keeps the previous balance when a later save is refused", async () => {
    const { app } = setup();
    await put(app, "protein", EVEN);
    const res = await put(app, "protein", { ...EVEN, dinner: 50 });
    expect(res.statusCode).toBe(400);
    expect((await get(app)).json().protein).toEqual(EVEN);
  });

  // cites: REQ-018/AC-011
  it("replaces the first balance with a second save of the same nutrient", async () => {
    const { app } = setup();
    const second: ShareSet = { breakfast: 30, brunch: 10, lunch: 30, afternoon_snack: 0, dinner: 30 };
    await put(app, "protein", EVEN);
    const res = await put(app, "protein", second);
    expect(res.statusCode).toBe(200);
    expect((await get(app)).json().protein).toEqual(second);
  });

  // cites: REQ-018/AC-011
  it("keeps calories, protein and fat independent", async () => {
    const { app } = setup();
    const calories: ShareSet = { breakfast: 25, brunch: 5, lunch: 35, afternoon_snack: 5, dinner: 30 };
    const fat: ShareSet = { breakfast: 10, brunch: 10, lunch: 40, afternoon_snack: 0, dinner: 40 };
    await put(app, "calories", calories);
    await put(app, "protein", EVEN);
    await put(app, "fat", fat);
    expect((await get(app)).json()).toEqual({ calories, protein: EVEN, fat });
    await put(app, "protein", { ...EVEN, breakfast: 40, dinner: 0 });
    const after = (await get(app)).json();
    expect(after.calories).toEqual(calories);
    expect(after.fat).toEqual(fat);
  });

  // cites: IF-001@2.1.0#setDailyBalance
  it("refuses both operations without an Owner session", async () => {
    const { app, saves } = setup(false);
    expect((await put(app, "protein", EVEN)).statusCode).toBe(401);
    expect((await get(app)).statusCode).toBe(401);
    expect(saves).toEqual([]);
  });
});
