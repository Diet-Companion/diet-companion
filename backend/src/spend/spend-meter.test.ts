import {
  createFakeCompleter,
  createFakeConversation,
  createFakeLabelProvider,
  createFakeLookupProvider,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { parsePriceTable } from "./prices.js";
import { SpendMeter } from "./spend-meter.js";
import { InMemorySpendStore } from "./spend-store.js";

// One input token costs one micro-dollar, so 1,000,000 input tokens cost $1.00.
const PRICES = parsePriceTable(
  JSON.stringify({ "test-model": { input: 1000000, output: 0, cache_read: 0, cache_write: 0 } }),
)!;
const DOLLAR = 1_000_000;
const NONE = {
  model: "test-model",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};
const ONE_DOLLAR = { inputTokens: 1_000_000 };
const EMPTY_REQUEST = { system: "Made-up", tools: [], messages: [] };

function setup(nowIso: string) {
  const store = new InMemorySpendStore("Europe/Berlin");
  let now = new Date(nowIso);
  let n = 0;
  const meter = new SpendMeter({ store, prices: PRICES, clock: () => now, newId: () => `row-${++n}` });
  return { store, meter, setNow: (iso: string) => void (now = new Date(iso)) };
}

async function seed(store: InMemorySpendStore, iso: string, costMicroUsd: number): Promise<void> {
  await store.add({ id: `seed-${store.rows.length}`, recordedAt: new Date(iso), costMicroUsd, usage: NONE });
}

describe("the month window", () => {
  // cites: REQ-029/AC-044
  it("passes and starts the new month at $0.00 at 00:00:00 on 2027-01-01 Europe/Berlin", async () => {
    const { store, meter, setNow } = setup("2026-12-31T22:59:59Z");
    await seed(store, "2026-12-15T10:00:00Z", 95 * DOLLAR);
    await meter.markWarned("2026-12");
    expect(await meter.allow()).toBe(false);
    setNow("2026-12-31T23:00:00Z");
    expect(await meter.allow()).toBe(true);
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: REQ-029/AC-045
  it("passes and counts $0.00 at 2026-12-31 23:30 UTC, which is 2027-01-01 00:30 in Europe/Berlin", async () => {
    const { store, meter } = setup("2026-12-31T23:30:00Z");
    await seed(store, "2026-12-15T10:00:00Z", 95 * DOLLAR);
    expect(await meter.allow()).toBe(true);
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-03-31 23:30 UTC in April, after the daylight saving change", async () => {
    const { store, meter, setNow } = setup("2026-04-15T10:00:00Z");
    await seed(store, "2026-03-31T23:30:00Z", 5 * DOLLAR);
    expect(await meter.monthTotalMicroUsd()).toBe(5 * DOLLAR);
    setNow("2026-03-15T10:00:00Z");
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: ADR-035/C-023
  it("counts a row at 2026-10-31 23:30 UTC in November, after the daylight saving change", async () => {
    const { store, meter, setNow } = setup("2026-11-15T10:00:00Z");
    await seed(store, "2026-10-31T23:30:00Z", 7 * DOLLAR);
    expect(await meter.monthTotalMicroUsd()).toBe(7 * DOLLAR);
    setNow("2026-10-15T10:00:00Z");
    expect(await meter.monthTotalMicroUsd()).toBe(0);
  });

  // cites: REQ-029/AC-044
  it("stops at exactly $95.00, passes just below it, and takes the figure from the options", async () => {
    const { store, meter } = setup("2026-12-10T11:00:00Z");
    await seed(store, "2026-12-02T10:00:00Z", 95 * DOLLAR - 1);
    expect(await meter.allow()).toBe(true);
    await seed(store, "2026-12-02T11:00:00Z", 1);
    expect(await meter.allow()).toBe(false);
    const higher = new SpendMeter({
      store,
      prices: PRICES,
      clock: () => new Date("2026-12-10T11:00:00Z"),
      newId: () => "x",
      stopMicroUsd: 96 * DOLLAR,
    });
    expect(await higher.allow()).toBe(true);
    expect(meter.warnMicroUsd).toBe(80 * DOLLAR);
  });
});

describe("the warning state", () => {
  // cites: ADR-035/C-024
  it("warnedFor is false before markWarned and true after it", async () => {
    const { meter } = setup("2026-12-10T11:00:00Z");
    expect(await meter.warnedFor("2026-12")).toBe(false);
    await meter.markWarned("2026-12");
    expect(await meter.warnedFor("2026-12")).toBe(true);
    expect(await meter.warnedFor("2027-01")).toBe(false);
  });

  // cites: ADR-035/C-024
  it("a later warned month leaves an earlier month warned", async () => {
    const { meter } = setup("2026-12-10T11:00:00Z");
    await meter.markWarned("2027-01");
    expect(await meter.warnedFor("2026-12")).toBe(true);
    expect(await meter.warnedFor("2027-01")).toBe(true);
    expect(await meter.warnedFor("2027-02")).toBe(false);
  });
});

describe("every provider records its spend through the meter", () => {
  // cites: REQ-029/AC-049
  it("a label call at a set cost adds one row and the month total grows by that cost", async () => {
    const { store, meter } = setup("2026-12-10T11:00:00Z");
    await seed(store, "2026-12-05T10:00:00Z", 79_500_000);
    const label = createFakeLabelProvider([{}], { meter, usage: ONE_DOLLAR, model: "test-model" });
    await label.readLabel(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), "run-1");
    expect(store.rows).toHaveLength(2);
    expect(store.rows[1]?.costMicroUsd).toBe(DOLLAR);
    expect(await meter.monthTotalMicroUsd()).toBe(80_500_000);
    expect(await meter.warnedFor("2026-12")).toBe(false);
  });

  // cites: ADR-035/C-021
  it("the lookup, complete and converse fakes each add one row with the set cost", async () => {
    const { store, meter } = setup("2026-12-10T11:00:00Z");
    const model = "test-model";
    const lookup = createFakeLookupProvider({ "made-up item": { calories: 1 } }, { meter, usage: { inputTokens: 4_000_000 }, model });
    const complete = createFakeCompleter([{ text: "{}" }], { meter, usage: { inputTokens: 3_000_000 }, model });
    const converse = createFakeConversation(
      [{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: { inputTokens: 2_000_000 } }],
      { meter, model },
    );
    await lookup.lookupProduct("made-up item", "run-1");
    await complete.complete("Made-up", "Made-up", "run-1", 1000);
    await converse.converse(EMPTY_REQUEST, "run-1", 1000);
    expect(store.rows.map((r) => r.costMicroUsd)).toEqual([4 * DOLLAR, 3 * DOLLAR, 2 * DOLLAR]);
  });

  // cites: ADR-035/C-021
  it("a failed call that got no reply adds no row", async () => {
    const { store, meter } = setup("2026-12-10T11:00:00Z");
    const spend = { meter, usage: ONE_DOLLAR, model: "test-model" };
    const failure = new Error("made-up failure");
    await createFakeLabelProvider([failure], spend).readLabel(new Uint8Array(0)).catch(() => undefined);
    await createFakeLookupProvider({ "made-up item": failure }, spend).lookupProduct("made-up item").catch(() => undefined);
    await createFakeCompleter([{ code: "provider.timeout" }], spend).complete("Made-up", "Made-up", "run-1", 1000);
    const converse = createFakeConversation([{ code: "provider.unreachable" }], { meter, model: "test-model" });
    await converse.converse(EMPTY_REQUEST, "run-1", 1000);
    expect(store.rows).toHaveLength(0);
  });

  // cites: ADR-035/C-021
  it("the converse fake plays no turn and throws when the meter refuses", async () => {
    const { store, meter } = setup("2026-12-10T11:00:00Z");
    await seed(store, "2026-12-02T10:00:00Z", 95 * DOLLAR);
    const converse = createFakeConversation([{ content: [], stopReason: "end_turn" }], { meter, model: "test-model" });
    await expect(converse.converse(EMPTY_REQUEST, "run-1", 1000)).rejects.toMatchObject({
      code: "provider.budget_stopped",
    });
    expect(converse.calls).toHaveLength(0);
    expect(store.rows).toHaveLength(1);
  });
});
