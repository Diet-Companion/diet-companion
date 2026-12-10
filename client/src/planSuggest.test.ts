import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { MEALS, createPlanApi, type DaySheet, type PlanEntry, type SuggestResult } from "./planApi";
import { suggestTomorrow, type PlanDeps, type PlanState } from "./planScreenLogic";

const TODAY = "2026-03-10";
const TOMORROW = "2026-03-11";

function entry(id: string, extra: Partial<PlanEntry> = {}): PlanEntry {
  return { id, meal: "lunch", product: { id: "p1", name: "rice", deleted: false, replaced: false }, dish: null, grams: 100, pieces: null, ...extra };
}

function sheet(date: string, entries: PlanEntry[] = [], closed = false): DaySheet {
  return { date, today: TODAY, closed, editable: !closed, meals: MEALS.map((meal) => ({ meal, entries: entries.filter((e) => e.meal === meal) })) };
}

function state(extra: Partial<PlanState> = {}): PlanState {
  return { today: TODAY, days: [sheet(TODAY), sheet(TOMORROW, [entry("old")])], forms: {}, edits: {}, error: null, ...extra };
}

function fakeDeps(answers: SuggestResult[], after?: DaySheet) {
  const calls = { suggest: 0, get: [] as string[] };
  const deps: PlanDeps = {
    plan: {
      async getDayPlan(date) {
        calls.get.push(date);
        return { kind: "ok", sheet: date === TOMORROW && after ? after : sheet(date) };
      },
      async addPlanEntry() {
        return { kind: "failed", message: null };
      },
      async changePlanEntry() {
        return { kind: "failed", message: null };
      },
      async removePlanEntry() {
        return { kind: "failed", message: null };
      },
      async suggestTomorrow() {
        const answer = answers[Math.min(calls.suggest, answers.length - 1)];
        calls.suggest += 1;
        return answer ?? { kind: "failed", message: null };
      },
    },
    targets: { getTargetRanges: async () => ({ kind: "unauthorized" }) },
    products: { listProducts: async () => ({ kind: "unauthorized" }) },
    dishes: { listDishes: async () => ({ kind: "unauthorized" }) },
  };
  return { deps, calls };
}

function ok(plan: DaySheet, applied = true, used = false): SuggestResult {
  return { kind: "ok", suggestion: { plan, applied, nothing_bought_used: used } };
}

function after(next: Awaited<ReturnType<typeof suggestTomorrow>>): PlanState {
  if (next.kind !== "state") throw new Error("expected a state");
  return next.state;
}

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === null ? null : JSON.stringify(body), { status });
  };
  return { api: createPlanApi(fn, () => "run-1"), calls };
}

const WIRE_PLAN = {
  kind: "plan",
  date: TOMORROW,
  today: TODAY,
  closed: false,
  editable: true,
  meals: [
    {
      meal: "lunch",
      entries: [{ id: "s1", meal: "lunch", product: { id: "p1", name: "rice", deleted: false, replaced_by: null }, dish: null, grams: 90, pieces: null, suggested: true, edited: false }],
    },
  ],
};

describe("suggestTomorrow api", () => {
  // cites: IF-001@2.2.0#suggestTomorrow, REQ-024/AC-001
  it("suggestTomorrow api parses each answer kind, sends the run id header and no body", async () => {
    const good = fakeFetch(200, { plan: WIRE_PLAN, applied: true, nothing_bought_used: true });
    const result = await good.api.suggestTomorrow();
    expect(good.calls[0]?.url).toBe("/plan/suggestions/tomorrow");
    expect(good.calls[0]?.init?.method).toBe("POST");
    expect(good.calls[0]?.init?.headers).toEqual({ "X-Run-Id": "run-1" });
    expect(good.calls[0]?.init?.body).toBeUndefined();
    expect(result.kind === "ok" && result.suggestion.applied).toBe(true);
    expect(result.kind === "ok" && result.suggestion.nothing_bought_used).toBe(true);
    expect(result.kind === "ok" && result.suggestion.plan.meals[0]?.entries[0]?.suggested).toBe(true);
    expect(await fakeFetch(409, { code: "day.closed", message: "x" }).api.suggestTomorrow()).toEqual({ kind: "day_closed" });
    expect(await fakeFetch(502, { code: "suggestion.unavailable", message: "x" }).api.suggestTomorrow()).toEqual({ kind: "unavailable" });
    expect(await fakeFetch(502, { code: "suggestion.unusable", message: "x" }).api.suggestTomorrow()).toEqual({ kind: "unusable" });
    expect(await fakeFetch(401, { code: "auth.required" }).api.suggestTomorrow()).toEqual({ kind: "unauthorized" });
    expect((await fakeFetch(500, null).api.suggestTomorrow()).kind).toBe("failed");
    expect((await fakeFetch(200, { applied: true }).api.suggestTomorrow()).kind).toBe("failed");
  });

  // cites: IF-001@2.2.0#Entry
  it("entries default suggested and edited to false", async () => {
    const plain = { ...WIRE_PLAN, meals: [{ meal: "lunch", entries: [{ id: "e9", meal: "lunch", product: null, dish: null, grams: 5, pieces: null }] }] };
    const result = await fakeFetch(200, plain).api.getDayPlan(TOMORROW);
    const parsed = result.kind === "ok" ? result.sheet.meals[0]?.entries[0] : undefined;
    expect(parsed?.suggested).toBe(false);
    expect(parsed?.edited).toBe(false);
  });
});

describe("suggestTomorrow step", () => {
  // cites: REQ-024/AC-001, REQ-024/AC-012
  it("applied proposal is shown with the comparison from the response", async () => {
    const result = { ranges_source: "in_force" as const, nutrients: [{ nutrient: "calories" as const, unit: "kcal" as const, total: 2500, minimum: 1800, maximum: 2200, status: "red" as const, signed_number: "+300" }] };
    const proposal = { ...sheet(TOMORROW, [entry("s1", { suggested: true })]), result };
    const { deps, calls } = fakeDeps([ok(proposal)], proposal);
    const next = after(await suggestTomorrow(deps, state()));
    expect(calls.suggest).toBe(1);
    expect(calls.get).toContain(TOMORROW);
    expect(next.days[1]?.meals.find((m) => m.meal === "lunch")?.entries[0]?.id).toBe("s1");
    expect(next.days[1]?.result?.nutrients[0]?.status).toBe("red");
    expect(next.suggest?.error).toBeNull();
  });

  // cites: REQ-024/AC-001
  it("applied false changes nothing and shows no error", async () => {
    const start = state();
    const { deps, calls } = fakeDeps([ok(sheet(TOMORROW, [entry("other")]), false)]);
    const next = after(await suggestTomorrow(deps, start));
    expect(calls.suggest).toBe(1);
    expect(calls.get).toEqual([]);
    expect(next.days).toEqual(start.days);
    expect(next.suggest?.error).toBeNull();
    expect(next.error).toBeNull();
  });

  // cites: REQ-024/AC-009, REQ-024/AC-010, REQ-024/AC-011
  it("notice shows only when nothing bought was used and clears on the next request", async () => {
    const plan = sheet(TOMORROW, [entry("s1", { suggested: true })]);
    const { deps } = fakeDeps([ok(plan, true, true), ok(plan, true, false)], plan);
    const first = after(await suggestTomorrow(deps, state()));
    expect(first.suggest?.notice).toBe(true);
    const second = after(await suggestTomorrow(deps, first));
    expect(second.suggest?.notice).toBe(false);
  });

  // cites: REQ-024/AC-007, REQ-024/AC-013, REQ-024/AC-014
  it("each error code is shown with its code and the plan is unchanged", async () => {
    const start = state();
    const cases: [SuggestResult, string][] = [
      [{ kind: "unavailable" }, "suggestion.unavailable"],
      [{ kind: "unusable" }, "suggestion.unusable"],
      [{ kind: "day_closed" }, "day.closed"],
      [{ kind: "failed", message: null }, "failed"],
    ];
    for (const [answer, code] of cases) {
      const { deps } = fakeDeps([answer]);
      const next = after(await suggestTomorrow(deps, start));
      expect(next.suggest?.error?.code).toBe(code);
      expect(next.suggest?.error?.text).toContain("failed");
      expect(next.suggest?.notice).toBe(false);
      expect(next.days).toEqual(start.days);
    }
    const { deps } = fakeDeps([{ kind: "unauthorized" }]);
    expect((await suggestTomorrow(deps, start)).kind).toBe("unauthorized");
  });

  // cites: REQ-024/AC-017
  it("four presses make four calls and show no limit message", async () => {
    const plan = sheet(TOMORROW, [entry("s1", { suggested: true })]);
    const { deps, calls } = fakeDeps([ok(plan)], plan);
    let current = state();
    for (let i = 0; i < 4; i++) current = after(await suggestTomorrow(deps, current));
    expect(calls.suggest).toBe(4);
    expect(current.suggest?.error).toBeNull();
    expect(current.error).toBeNull();
  });
});
