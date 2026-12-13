import {
  createFakeConversation,
  createFakeLookupProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
  type FakeLookupResult,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const ADD_TEXT = "add corn flakes from Shop Alpha to my catalog";
// Made-up values per 100 g.
const FLAKES: FakeLookupResult = { calories: 370, protein: 7, fat: 1 };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const addCall = (name: string, shop?: string): FakeConverseReply =>
  ask(use("u1", "add_product_from_lookup", shop === undefined ? { name } : { name, shop }));

async function setup(script: readonly FakeConverseTurn[], lookup: Record<string, FakeLookupResult>) {
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const fake = createFakeConversation(script);
  const lookupProvider = createFakeLookupProvider(lookup);
  const logs: string[] = [];
  const app = buildApp({
    store: products,
    planStore: plans,
    dayCloser: plans,
    isOwner: () => true,
    clock: () => NOW,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: new InMemoryConversationStore(() => `m-${++m}`),
    lookupProvider,
    assistantLog: (message) => logs.push(message),
  });
  await app.ready();
  return { app, products, fake, lookupProvider, logs };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const send = (c: Ctx, text = ADD_TEXT) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", headers: { "x-run-id": "run-1" }, payload: { text } });
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};
const seeded = (): NewProduct => ({ name: "Corn flakes", shop: "Shop Alpha", calories: 370, protein: 7, fat: 1, source: "manual" });

describe("the assistant adds a product by lookup", () => {
  // cites: REQ-031/AC-017
  it("saves 'Corn flakes' from 'Shop Alpha' with the looked-up values, names no source, asks no confirmation and marks it on the catalog read", async () => {
    const c = await setup(
      [addCall("Corn flakes", "Shop Alpha"), say("Saved Corn flakes from Shop Alpha: 370 kcal, 7 g protein, 1 g fat per 100 g, found online.")],
      { "Corn flakes": FLAKES },
    );
    const res = await send(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "saved", screen_ref: null, saved_entry_ids: [] });
    const saved = await c.products.listByState("selectable");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.product).toMatchObject({ name: "Corn flakes", shop: "Shop Alpha", calories: 370, protein: 7, fat: 1 });
    expect(c.products.shopOrder().map((row) => row.shop)).toEqual(["Shop Alpha"]);
    // The model gets the saved values and the words found online, and no source and no link.
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).not.toBe(true);
    expect(block.content).toContain('"found_online":true');
    expect(block.content).toContain('"calories":370');
    expect(block.content).not.toMatch(/source|http|www/i);
    // One tool turn and one answer: nothing asked before saving.
    expect(c.fake.calls).toHaveLength(2);
    expect(c.lookupProvider.calls).toEqual([{ name: "Corn flakes", runId: "run-1" }]);
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=saved"]);
    // The catalog read marks the product.
    const catalog = await c.app.inject({ method: "GET", url: "/products" });
    expect(catalog.json()).toHaveLength(1);
    expect(catalog.json()[0]).toMatchObject({ name: "Corn flakes", by_assistant: true });
    const one = await c.app.inject({ method: "GET", url: "/products/p-1" });
    expect(one.json()).toMatchObject({ name: "Corn flakes", by_assistant: true });
  });

  // cites: REQ-031/AC-003
  it("saves nothing and asks which shop when the message names no shop", async () => {
    const c = await setup([addCall("Corn flakes"), say("Which shop is Corn flakes from?")], { "Corn flakes": FLAKES });
    const res = await send(c, "add corn flakes to my catalog");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", text: "Which shop is Corn flakes from?" });
    expect(c.products.list()).toEqual([]);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain("product.shop_missing");
  });

  // cites: REQ-031/AC-005
  it("saves nothing and asks for fat when the lookup finds calories and protein but no fat", async () => {
    const c = await setup(
      [addCall("Corn flakes", "Shop Alpha"), say("Fat is missing for Corn flakes. What is the fat per 100 g?")],
      { "Corn flakes": { calories: 370, protein: 7 } },
    );
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", text: "Fat is missing for Corn flakes. What is the fat per 100 g?" });
    expect(c.products.list()).toEqual([]);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain("product.values_missing");
    expect(block.content).toContain('"missing":["fat"]');
  });

  // cites: REQ-031/AC-007
  it("saves no second 'Corn flakes' from 'Shop Alpha' and the reply says it exists", async () => {
    const c = await setup(
      [addCall("Corn flakes", "Shop Alpha"), say("Corn flakes from Shop Alpha already exists in your catalog.")],
      { "Corn flakes": FLAKES },
    );
    await c.products.add(seeded());
    const res = await send(c);
    expect(res.json()).toMatchObject({ outcome: "answered", text: "Corn flakes from Shop Alpha already exists in your catalog." });
    expect(c.products.list()).toHaveLength(1);
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain("product.duplicate_name_shop");
  });

  // cites: REQ-031/AC-009
  it("saves 'Olive oil' from 'Shop Alpha' with exactly 900 kcal, 0 g protein and 100 g fat and lists the values", async () => {
    const c = await setup(
      [addCall("Olive oil", "Shop Alpha"), say("Saved Olive oil from Shop Alpha: 900 kcal, 0 g protein, 100 g fat per 100 g, found online.")],
      { "Olive oil": { calories: 900, protein: 0, fat: 100 } },
    );
    const res = await send(c, "add olive oil from Shop Alpha to my catalog");
    expect(res.json()).toMatchObject({ outcome: "saved" });
    const saved = await c.products.listByState("selectable");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.product).toMatchObject({ name: "Olive oil", shop: "Shop Alpha", calories: 900, protein: 0, fat: 100 });
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).not.toBe(true);
    expect(block.content).toContain('"calories":900');
    expect(block.content).toContain('"protein":0');
    expect(block.content).toContain('"fat":100');
  });
});

describe("the assistant marker is written only by the tool", () => {
  // characterization: ADR-034/C-016 and the ticket text are the only sources
  it("a product created through createProduct reads by_assistant false or absent", async () => {
    const c = await setup([], {});
    const created = await c.app.inject({
      method: "POST",
      url: "/products",
      payload: { name: "Product A", shop: "Shop A", calories: 100, protein: 1, fat: 1, source: "manual" },
    });
    expect(created.statusCode).toBe(201);
    const list = await c.app.inject({ method: "GET", url: "/products" });
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0].by_assistant ?? false).toBe(false);
    const one = await c.app.inject({ method: "GET", url: `/products/${created.json().id}` });
    expect(one.json().by_assistant ?? false).toBe(false);
  });
});
