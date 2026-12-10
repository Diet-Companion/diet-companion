// API tests for planning notes and the Suggest tomorrow request (S-QA-004): REQ-023/AC-001 to AC-003 and REQ-024/AC-005,
// AC-006, AC-009, AC-010, AC-011, AC-016, AC-022, through IF-001@2.2.0. Each test starts its own API with a movable
// clock, builds all data through the API and reads the request from the payload the fake Claude recorded.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newProduct, startApi, type Api } from "./support/api.js";

// 2026-03-18 is a Wednesday, so today sits inside the shopping week Saturday 2026-03-14 to Friday 2026-03-20.
const TODAY = "2026-03-18";
const TOMORROW = "2026-03-19";
const AFTER_WEEK = "2026-03-21";
const MEALS = ["breakfast", "brunch", "lunch", "afternoon_snack", "dinner"];

let api: Api;
let current: Date;

function at(date: string): Date {
  return new Date(`${date}T12:00:00.000Z`);
}

function addDays(date: string, days: number): string {
  const moved = at(date);
  moved.setUTCDate(moved.getUTCDate() + days);
  return moved.toISOString().slice(0, 10);
}

beforeEach(async () => {
  current = at(TODAY);
  api = await startApi({ now: () => current, complete: [] });
  await api.login();
});

afterEach(async () => {
  await api.close();
});

async function createProduct(name?: string): Promise<string> {
  const res = await api.request("POST", "/products", newProduct({ name: name ?? `Test product ${randomUUID().slice(0, 8)}` }));
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function saveNotes(text: string): Promise<any> {
  return api.request("PUT", "/planning-notes", { text });
}

/** Creates a product and scripts the fake Claude to propose it for each of the five meals. */
async function scriptProposal(): Promise<string> {
  const productId = await createProduct();
  const meals = MEALS.map((meal) => ({ meal, items: [{ product_id: productId, grams: 100 }] }));
  api.scriptComplete([{ text: JSON.stringify({ meals }) }]);
  return productId;
}

async function suggest(): Promise<any> {
  return api.request("POST", "/plan/suggestions/tomorrow");
}

/** The one request the fake Claude recorded, as the JSON document it received. */
function recordedPayload(): any {
  expect(api.completeCalls).toHaveLength(1);
  return JSON.parse(api.completeCalls[0]!.payload);
}

async function expectProposalShown(date: string, productId: string): Promise<void> {
  const res = await api.request("GET", `/days/${date}/plan`);
  expect(res.statusCode).toBe(200);
  const meals = res.json().meals as any[];
  expect(meals.map((m) => m.meal)).toEqual(MEALS);
  for (const meal of meals) {
    expect(meal.entries.length >= 1).toBe(true);
    for (const entry of meal.entries) expect(entry.product.id).toBe(productId);
  }
}

/** Starts the weekly plan, adds each product with 500 g and returns the entry id of each product. */
async function startPlanWith(productIds: string[]): Promise<Map<string, string>> {
  const started = await api.request("POST", "/shopping/plan");
  expect(started.statusCode).toBe(201);
  let plan: any = started.json();
  for (const productId of productIds) {
    const added = await api.request("POST", "/shopping/plan/entries", { product_id: productId, grams: 500 });
    expect(added.statusCode).toBe(201);
    plan = added.json();
  }
  const ids = new Map<string, string>();
  for (const entry of plan.entries as any[]) ids.set(entry.product.id, entry.id);
  return ids;
}

async function mark(entryId: string, status: "bought" | "cancelled"): Promise<void> {
  const res = await api.request("PUT", `/shopping/plan/entries/${entryId}/mark`, { status });
  expect(res.statusCode).toBe(200);
}

describe("planning notes", () => {
  // cites: REQ-023/AC-001, IF-001@2.2.0#setPlanningNotes, IF-001@2.2.0#getPlanningNotes
  it("saves the notes and reads back the exact text, untrimmed, with its line breaks", async () => {
    const text = "  I swim on Tuesdays and Thursdays in the evening\n\nsecond line  \n";
    const saved = await saveNotes(text);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().text).toBe(text);
    const read = await api.request("GET", "/planning-notes");
    expect(read.statusCode).toBe(200);
    expect(read.json().text).toBe(text);
  });

  // cites: REQ-023/AC-002, IF-001@2.2.0#setPlanningNotes, IF-001@2.2.0#getPlanningNotes
  it("replaces the earlier text with the new text when saved again", async () => {
    expect((await saveNotes("creatine with the afternoon snack")).statusCode).toBe(200);
    const second = await saveNotes("no more than two fish meals a week");
    expect(second.statusCode).toBe(200);
    expect(second.json().text).toBe("no more than two fish meals a week");
    const read = await api.request("GET", "/planning-notes");
    expect(read.json().text).toBe("no more than two fish meals a week");
  });

  // cites: REQ-023/AC-003, IF-001@2.2.0#setPlanningNotes
  it("saves a text of exactly 5000 code points, counted as code points and not UTF-16 units", async () => {
    const text = String.fromCodePoint(0x1f34e).repeat(5000);
    expect(Array.from(text)).toHaveLength(5000);
    expect(text.length).toBe(10000);
    const saved = await saveNotes(text);
    expect(saved.statusCode).toBe(200);
    const read = await api.request("GET", "/planning-notes");
    expect(read.statusCode).toBe(200);
    expect(read.json().text === text).toBe(true);
  });

  // cites: REQ-023/AC-003, IF-001@2.2.0#setPlanningNotes
  it("refuses 5001 code points with notes.too_long and keeps the saved text", async () => {
    expect((await saveNotes("kept notes")).statusCode).toBe(200);
    const tooLong = String.fromCodePoint(0x1f34e).repeat(5001);
    const refused = await saveNotes(tooLong);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: "notes.too_long", max: 5000, length: 5001 });
    const read = await api.request("GET", "/planning-notes");
    expect(read.json().text).toBe("kept notes");
  });
});

describe("the Suggest tomorrow request", () => {
  // cites: REQ-024/AC-005, ADR-030/C-015, IF-001@2.2.0#suggestTomorrow
  it("sends the planning notes unchanged", async () => {
    const text = "this fruit doesn't agree with me";
    expect((await saveNotes(text)).statusCode).toBe(200);
    await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(recordedPayload().notes).toBe(text);
  });

  // cites: REQ-024/AC-022, ADR-030/C-015, IF-001@2.2.0#suggestTomorrow
  it("sends no notes when the notes are empty and tomorrow's plan shows the proposal", async () => {
    const productId = await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect("notes" in recordedPayload()).toBe(false);
    await expectProposalShown(TOMORROW, productId);
  });

  // cites: REQ-024/AC-006, R-028, ADR-030/C-015, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#markShoppingEntry
  it("lists the bought entry A and neither the cancelled B nor the unmarked C", async () => {
    const a = await createProduct();
    const b = await createProduct();
    const c = await createProduct();
    const entries = await startPlanWith([a, b, c]);
    await mark(entries.get(a)!, "bought");
    await mark(entries.get(b)!, "cancelled");
    await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const bought = (recordedPayload().bought as any[]).map((item) => item.product_id);
    expect(bought).toEqual([a]);
  });

  // cites: REQ-024/AC-010, R-030, ADR-030/C-015, IF-001@2.2.0#suggestTomorrow, IF-001@2.2.0#getShoppingPlan
  it("lists nothing bought when the shopping plan has ended, and says nothing bought was used", async () => {
    const a = await createProduct();
    const entries = await startPlanWith([a]);
    await mark(entries.get(a)!, "bought");
    current = at(AFTER_WEEK);
    const plan = await api.request("GET", "/shopping/plan");
    expect(plan.statusCode).toBe(200);
    expect(plan.json().ended).toBe(true);
    const productId = await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(recordedPayload().bought).toEqual([]);
    expect(res.json().nothing_bought_used).toBe(true);
    await expectProposalShown(addDays(AFTER_WEEK, 1), productId);
  });

  // cites: REQ-024/AC-009, IF-001@2.2.0#suggestTomorrow
  it("says nothing bought was used when the current plan has no entry marked bought", async () => {
    const a = await createProduct();
    await startPlanWith([a]);
    const productId = await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json().nothing_bought_used).toBe(true);
    await expectProposalShown(TOMORROW, productId);
  });

  // cites: REQ-024/AC-011, IF-001@2.2.0#suggestTomorrow
  it("does not say nothing bought was used when an entry of the current plan is marked bought", async () => {
    const a = await createProduct();
    const entries = await startPlanWith([a]);
    await mark(entries.get(a)!, "bought");
    const productId = await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    expect(res.json().nothing_bought_used).toBe(false);
    await expectProposalShown(TOMORROW, productId);
  });

  // cites: REQ-024/AC-016, ADR-030/C-015, IF-001@2.2.0#suggestTomorrow
  it("holds the log of the last 7 days and not the entries of the eighth day", async () => {
    const oats = await createProduct("test oat flakes");
    const soup = await createProduct("test lentil soup");
    for (let daysAgo = 0; daysAgo <= 7; daysAgo += 1) {
      const added = await api.request("POST", `/days/${addDays(TODAY, -daysAgo)}/log/entries`, {
        meal: "dinner",
        product_id: daysAgo === 7 ? soup : oats,
        grams: 100 + daysAgo,
      });
      expect(added.statusCode).toBe(201);
    }
    await scriptProposal();
    const res = await suggest();
    expect(res.statusCode).toBe(200);
    const payload = recordedPayload();
    const daysAgoList = (payload.log as any[]).map((item) => item.days_ago as number).sort((x, y) => x - y);
    expect(daysAgoList).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // 'test lentil soup' is also a selectable catalog product, so only the log entries are checked for it.
    expect((payload.log as any[]).some((item) => item.product_name === "test lentil soup")).toBe(false);
  });
});
