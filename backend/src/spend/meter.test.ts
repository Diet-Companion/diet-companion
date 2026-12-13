import { createFakeLabelProvider } from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { BackendSpendMeter, costMicroUsd, type PriceTable } from "./meter.js";
import { InMemorySpendStore, type SpendRow } from "./spend-store.js";

const MODEL = "test-model";
const PRICES: PriceTable = {
  [MODEL]: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 },
};
const BERLIN = "Europe/Berlin";
const DOLLARS_95 = 95_000_000;

let n = 0;
function row(costMicroUsd: number, at: string): SpendRow {
  return {
    id: `row-${++n}`,
    recordedAt: new Date(at),
    costMicroUsd,
    model: MODEL,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
}

function build(store: InMemorySpendStore, now: string, prices: PriceTable = PRICES): BackendSpendMeter {
  return new BackendSpendMeter({ store, prices, model: MODEL, clock: () => new Date(now), newId: () => `id-${++n}` });
}

describe("BackendSpendMeter month window", () => {
  // cites: REQ-029/AC-044
  it("passes at 2027-01-01 00:00 Europe/Berlin although December holds $95.00", async () => {
    const store = new InMemorySpendStore(BERLIN);
    await store.add(row(DOLLARS_95, "2026-12-15T10:00:00Z"));
    expect(await build(store, "2026-12-31T22:59:59Z").allow()).toBe(false);
    const meter = build(store, "2026-12-31T23:00:00Z");
    expect(await meter.allow()).toBe(true);
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: REQ-029/AC-045
  it("passes at 2026-12-31 23:30 UTC, already January in Europe/Berlin, with December at $95.00", async () => {
    const store = new InMemorySpendStore(BERLIN);
    await store.add(row(DOLLARS_95, "2026-12-20T09:00:00Z"));
    const meter = build(store, "2026-12-31T23:30:00Z");
    expect(await meter.allow()).toBe(true);
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-03-31 23:30 UTC in April for Europe/Berlin", async () => {
    const store = new InMemorySpendStore(BERLIN);
    await store.add(row(7_000_000, "2026-03-31T23:30:00Z"));
    expect(await build(store, "2026-04-10T12:00:00Z").monthTotalMicroUsd()).toBe(7_000_000);
    expect(await build(store, "2026-03-20T12:00:00Z").monthTotalMicroUsd()).toBe(0);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-10-31 23:30 UTC in November for Europe/Berlin", async () => {
    const store = new InMemorySpendStore(BERLIN);
    await store.add(row(7_000_000, "2026-10-31T23:30:00Z"));
    expect(await build(store, "2026-11-05T12:00:00Z").monthTotalMicroUsd()).toBe(7_000_000);
    expect(await build(store, "2026-10-20T12:00:00Z").monthTotalMicroUsd()).toBe(0);
  });
});

describe("BackendSpendMeter stop", () => {
  // cites: ADR-035/C-022
  it("refuses at exactly $95.00 and passes just below it", async () => {
    const at = new InMemorySpendStore(BERLIN);
    await at.add(row(DOLLARS_95, "2026-12-10T10:00:00Z"));
    expect(await build(at, "2026-12-15T10:00:00Z").allow()).toBe(false);
    const below = new InMemorySpendStore(BERLIN);
    await below.add(row(DOLLARS_95 - 1, "2026-12-10T10:00:00Z"));
    expect(await build(below, "2026-12-15T10:00:00Z").allow()).toBe(true);
  });

  // cites: ADR-035/C-022
  it("has the $95.00 stop and $80.00 warn figures by default", () => {
    const meter = build(new InMemorySpendStore(BERLIN), "2026-12-15T10:00:00Z");
    expect(meter.stopMicroUsd).toBe(95_000_000);
    expect(meter.warnMicroUsd).toBe(80_000_000);
  });
});

describe("BackendSpendMeter warning state", () => {
  // cites: ADR-035/C-024
  it("is not warned until markWarned, and a later month leaves an earlier month warned", async () => {
    const meter = build(new InMemorySpendStore(BERLIN), "2026-12-15T10:00:00Z");
    expect(await meter.warnedFor("2026-12")).toBe(false);
    await meter.markWarned("2026-12");
    expect(await meter.warnedFor("2026-12")).toBe(true);
    expect(await meter.warnedFor("2027-01")).toBe(false);
    await meter.markWarned("2027-01");
    expect(await meter.warnedFor("2026-12")).toBe(true);
    expect(await meter.warnedFor("2027-01")).toBe(true);
    expect(await meter.warnedFor("2027-02")).toBe(false);
  });
});

describe("BackendSpendMeter record", () => {
  // cites: ADR-035/C-023
  it("prices the four kinds of token in integer micro-dollars", () => {
    const cost = costMicroUsd(PRICES[MODEL]!, {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadInputTokens: 10_000,
      cacheCreationInputTokens: 400,
    });
    expect(cost).toBe(10_500);
  });

  // cites: REQ-029/AC-049
  it("adds one row for a label call through the fake, and the month total grows by its cost", async () => {
    const store = new InMemorySpendStore(BERLIN);
    const prices: PriceTable = { [MODEL]: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const meter = build(store, "2026-12-15T10:00:00Z", prices);
    const provider = createFakeLabelProvider({ name: "Test oats" }, { meter, usage: { inputTokens: 2000 } });
    expect(await meter.monthTotalMicroUsd()).toBe(0);
    await provider.readLabel(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.costMicroUsd).toBe(2000);
    expect(await meter.monthTotalMicroUsd()).toBe(2000);
  });

  // cites: ADR-035/C-025
  it("refuses to be built for a model missing from the price table", () => {
    expect(() => build(new InMemorySpendStore(BERLIN), "2026-12-15T10:00:00Z", {})).toThrow();
  });
});
