// API tests for the spend stop and the $80 warning (S-QA-004): REQ-029/AC-020 to AC-024 and AC-051 to AC-053, through
// IF-001@2.3.0. The month's spend is seeded through the spend option of the support code (no API sets it), the model
// fakes charge a made-up amount per call, and the clock is the now seam: 2026-12-10 12:00 in Europe/Berlin.
// Not observable through the API (getModelSpend is not built), so not tested here: the stored spend figures ($81.00,
// $96.00) and the 'warned' flag. How the warning and the stop look on screen is covered by the client tests.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { newProduct, PNG_BYTES, startApi, type Api, type ApiOptions } from "./support/api.js";

// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
const TOMORROW = "2026-12-11";
const END_DATE = "2027-01-01";
const TEXT = "Lunch: 180 g chicken breast";

// One scripted answered turn per model call; the support code adds the per-call charge.
const ANSWER = { content: [{ type: "text" as const, text: "Noted." }], stopReason: "end_turn" };
const ANSWERS = [ANSWER, ANSWER, ANSWER];

let api: Api | undefined;

afterEach(async () => {
  await api?.close();
  api = undefined;
});

async function start(options: ApiOptions): Promise<Api> {
  api = await startApi({ now: () => NOW, ...options });
  await api.login();
  return api;
}

async function createProduct(a: Api, overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await a.request("POST", "/products", newProduct(overrides));
  expect(res.statusCode).toBe(201);
  return res.json();
}

function send(a: Api): ReturnType<Api["request"]> {
  return a.request("POST", "/assistant/messages", { text: TEXT });
}

/** The entries of a day's log or plan, over all meals. */
async function entriesOf(a: Api, date: string, kind: "log" | "plan"): Promise<any[]> {
  const res = await a.request("GET", `/days/${date}/${kind}`);
  expect(res.statusCode).toBe(200);
  return (res.json().meals as any[]).flatMap((m) => m.entries as any[]);
}

describe("the spend stop and the $80 warning", () => {
  // cites: REQ-029/AC-020, R-034, IF-001@2.3.0#sendAssistantMessage
  it("stops an assistant message at $95.00: limit_reached with the end date 2027-01-01, no model call, nothing saved", async () => {
    const a = await start({ converse: ANSWERS, spend: { startDollars: 95 } });
    const res = await send(a);
    expect(res.statusCode).toBe(429);
    expect(res.json().outcome).toBe("limit_reached");
    expect(res.json().end_date).toBe(END_DATE);
    expect(a.converseCalls).toHaveLength(0);
    expect(await entriesOf(a, TODAY, "log")).toHaveLength(0);
    expect(await entriesOf(a, TODAY, "plan")).toHaveLength(0);
  });

  // cites: REQ-029/AC-021, R-034, IF-001@2.3.0#suggestTomorrow
  it("stops Suggest tomorrow at $95.00 with suggestion.unavailable and no model call", async () => {
    const a = await start({ complete: [], spend: { startDollars: 95 } });
    await createProduct(a);
    const res = await a.request("POST", "/plan/suggestions/tomorrow");
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("suggestion.unavailable");
    expect(a.completeCalls).toHaveLength(0);
    expect(await entriesOf(a, TOMORROW, "plan")).toHaveLength(0);
  });

  // cites: REQ-029/AC-022, R-034, IF-001@2.3.0#addProductFromLabelPhoto
  it("stops label reading at $95.00 with recognition.unavailable, no model call and no product saved", async () => {
    const name = `Label oats ${randomUUID().slice(0, 8)}`;
    const a = await start({
      label: { name, shop: "Shop A", calories: 100, protein: 1, fat: 1, brand: null },
      spend: { startDollars: 95 },
    });
    const res = await a.labelPhoto(PNG_BYTES);
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("recognition.unavailable");
    expect(a.labelCalls).toBe(0);
    const listed = await a.request("GET", "/products");
    expect((listed.json() as Array<{ name: string }>).filter((p) => p.name === name)).toHaveLength(0);
  });

  // cites: REQ-029/AC-023, R-034, IF-001@2.3.0#addProductByLookup
  it("stops lookup at $95.00 with lookup.unavailable, no model call and no product saved", async () => {
    const name = `pear ${randomUUID().slice(0, 8)}`;
    const a = await start({ lookup: { [name]: { calories: 57, protein: 0.4, fat: 0.2 } }, spend: { startDollars: 95 } });
    const res = await a.request("POST", "/products/lookup", { name });
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("lookup.unavailable");
    expect(a.lookupCalls).toBe(0);
    const listed = await a.request("GET", "/products");
    expect((listed.json() as Array<{ name: string }>).filter((p) => p.name === name)).toHaveLength(0);
  });

  // cites: REQ-029/AC-024, R-034, IF-001@2.3.0#addLogEntry, IF-001@2.3.0#changeLogEntry, IF-001@2.3.0#createProduct
  it("saves a log entry change through its route with the month at $95.00", async () => {
    const a = await start({ spend: { startDollars: 95 } });
    const product = await createProduct(a);
    const added = await a.request("POST", `/days/${TODAY}/log/entries`, { meal: "lunch", product_id: product.id, grams: 100 });
    expect(added.statusCode).toBe(201);
    const entryId = added.json().id as string;
    const changed = await a.request("PATCH", `/days/${TODAY}/log/entries/${entryId}`, { grams: 80 });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().grams).toBe(80);
    const saved = (await entriesOf(a, TODAY, "log")).filter((e) => e.id === entryId);
    expect(saved).toHaveLength(1);
    expect(saved[0].grams).toBe(80);
  });

  // cites: REQ-029/AC-051, R-034, IF-001@2.3.0#sendAssistantMessage
  it("warns on the answered reply of a $2.00 call that takes $79.00 to $81.00", async () => {
    const a = await start({ converse: ANSWERS, spend: { startDollars: 79, callDollars: 2 } });
    const res = await send(a);
    expect(res.statusCode).toBe(200);
    expect(res.json().spend_warning).toBe(true);
    expect(a.converseCalls).toHaveLength(1);
  });

  // cites: REQ-029/AC-052, R-034, IF-001@2.3.0#sendAssistantMessage
  it("warns on the answered reply of a $17.00 call that takes $79.00 past $80 and $95", async () => {
    const a = await start({ converse: ANSWERS, spend: { startDollars: 79, callDollars: 17 } });
    const res = await send(a);
    expect(res.statusCode).toBe(200);
    expect(res.json().spend_warning).toBe(true);
    expect(a.converseCalls).toHaveLength(1);
  });

  // cites: REQ-029/AC-053, R-034, IF-001@2.3.0#sendAssistantMessage
  it("stops the next message after the $17.00 call: limit_reached with the end date 2027-01-01 and no further call", async () => {
    const a = await start({ converse: ANSWERS, spend: { startDollars: 79, callDollars: 17 } });
    // Named setup step big-call: an assistant message through the route (its reply is asserted in REQ-029/AC-052).
    const bigCall = await send(a);
    expect(bigCall.statusCode).toBe(200);
    expect(a.converseCalls).toHaveLength(1);
    const res = await send(a);
    expect(res.statusCode).toBe(429);
    expect(res.json().outcome).toBe("limit_reached");
    expect(res.json().end_date).toBe(END_DATE);
    expect(a.converseCalls).toHaveLength(1);
  });
});
