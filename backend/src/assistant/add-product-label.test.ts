import { LabelProviderError, type LabelValues } from "@diet-companion/label-reader";
import {
  createFakeConversation,
  createFakeLabelProvider,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryProductStore } from "../products.js";
import { InMemoryConversationStore } from "./conversation-store.js";

const ZONE = "Europe/Berlin";
// 12:00 in Berlin on 2026-12-10 (UTC+1).
const NOW = new Date("2026-12-10T11:00:00.000Z");
const TODAY = "2026-12-10";
const TEXT = "add this product from Shop Alpha";
// A made-up png: the type is decided from these leading bytes.
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const NOT_AN_IMAGE = Uint8Array.from([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
// Made-up label values per 100 g.
const FLAKES: Partial<LabelValues> = { name: "Corn flakes", calories: 370, protein: 7, fat: 1 };

const use = (id: string, name: string, input: unknown): Record<string, unknown> => ({ type: "tool_use", id, name, input });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const ask = (...blocks: Record<string, unknown>[]): FakeConverseReply => ({ content: blocks, stopReason: "tool_use" });
const addLabel = (input: unknown = { shop: "Shop Alpha" }): FakeConverseReply => ask(use("u1", "add_product_from_label", input));

async function setup(script: readonly FakeConverseTurn[], label: Partial<LabelValues> | Error) {
  let p = 0;
  let e = 0;
  let m = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  const fake = createFakeConversation(script);
  const labelProvider = createFakeLabelProvider(label);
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
    labelProvider,
    assistantLog: (message) => logs.push(message),
  });
  await app.ready();
  return { app, products, fake, labelProvider, logs };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

interface Part {
  name: string;
  value?: string;
  file?: Uint8Array;
}

/** A multipart/form-data body built by hand, so the test needs no client library. */
function form(parts: readonly Part[]) {
  const boundary = "test-boundary";
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.file) {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"; filename="label.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        Buffer.from(part.file),
        Buffer.from("\r\n"),
      );
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value ?? ""}\r\n`));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-run-id": "run-1" } };
}

const sendPhoto = (c: Ctx, parts: readonly Part[] = [{ name: "text", value: TEXT }, { name: "photo", file: PNG }]) =>
  c.app.inject({ method: "POST", url: "/assistant/messages", ...form(parts) });
const resultsOf = (c: Ctx, call: number) => {
  const messages = c.fake.calls[call]!.request.messages as Array<{ content: unknown }>;
  return messages[messages.length - 1]!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
};

describe("the assistant adds a product from a label photo", () => {
  // cites: REQ-031/AC-002
  it("saves 'Corn flakes' from 'Shop Alpha' with the values read from the photo and marks it on the catalog read", async () => {
    const c = await setup(
      [addLabel(), say("Saved Corn flakes from Shop Alpha: 370 kcal, 7 g protein, 1 g fat per 100 g, read from the label photo.")],
      FLAKES,
    );
    const res = await sendPhoto(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      outcome: "saved",
      text: "Saved Corn flakes from Shop Alpha: 370 kcal, 7 g protein, 1 g fat per 100 g, read from the label photo.",
    });
    const saved = await c.products.listByState("selectable");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.product).toMatchObject({ name: "Corn flakes", shop: "Shop Alpha", calories: 370, protein: 7, fat: 1 });
    // The model gets the saved values and the words read from the label photo, with no source and no link.
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).not.toBe(true);
    expect(block.content).toContain('"read_from_label_photo":true');
    expect(block.content).toContain('"calories":370');
    expect(block.content).not.toContain("found_online");
    // The catalog read marks the product.
    const catalog = await c.app.inject({ method: "GET", url: "/products" });
    expect(catalog.json()[0]).toMatchObject({ name: "Corn flakes", by_assistant: true });
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=saved"]);
  });

  // cites: REQ-031/AC-012
  it("saves a product with exactly 100 g protein and lists the values", async () => {
    const c = await setup(
      [addLabel(), say("Saved Protein powder from Shop Alpha: 380 kcal, 100 g protein, 1 g fat per 100 g, read from the label photo.")],
      { name: "Protein powder", calories: 380, protein: 100, fat: 1 },
    );
    const res = await sendPhoto(c);
    expect(res.json()).toMatchObject({ outcome: "saved" });
    expect(res.json().text).toContain("100 g protein");
    const saved = await c.products.listByState("selectable");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.product).toMatchObject({ name: "Protein powder", shop: "Shop Alpha", calories: 380, protein: 100, fat: 1 });
    expect(resultsOf(c, 1)[0]!.content).toContain('"protein":100');
  });

  // cites: IF-001@2.8.0#sendAssistantMessage
  it("reads the photo once with the time left, keeps the photo out of every model request, and stores only the read values", async () => {
    const c = await setup([addLabel(), say("Saved.")], FLAKES);
    await sendPhoto(c);
    expect(c.labelProvider.calls).toEqual([{ photoLength: PNG.length, runId: "run-1", deadlineMs: 60_000 }]);
    // The read values reach the model in a data block of the Owner's turn, never as an image.
    const requests = c.fake.calls.map((call) => JSON.stringify(call.request));
    for (const request of requests) {
      expect(request).not.toContain('"type":"image"');
      expect(request).toContain('<data kind=\\"label_read\\">');
    }
    expect(requests[0]).toContain("Corn flakes");
    const conversation = await c.app.inject({ method: "GET", url: `/assistant/conversations/${TODAY}` });
    const messages = conversation.json().messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: "owner", text: TEXT, had_photo: true });
    expect(messages[1]!.had_photo).toBeUndefined();
    expect(JSON.stringify(conversation.json())).not.toContain("Corn flakes");
  });

  // characterization: ADR-055/C-003 is the only source
  it("shows the read values to the model again on a later message of the same day", async () => {
    const c = await setup([addLabel(), say("Saved."), say("It is in your catalog.")], FLAKES);
    await sendPhoto(c);
    const later = await c.app.inject({ method: "POST", url: "/assistant/messages", payload: { text: "did that work?" } });
    expect(later.statusCode).toBe(200);
    const messages = c.fake.calls[2]!.request.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.content).toContain(TEXT);
    expect(messages[0]!.content).toContain('<data kind="label_read">');
  });

  // characterization: ADR-055/C-002 is the only source
  it("saves nothing and refuses with label.no_photo when the message has no photo", async () => {
    const c = await setup([addLabel(), say("There is no photo in your message.")], FLAKES);
    const res = await c.app.inject({ method: "POST", url: "/assistant/messages", payload: { text: TEXT } });
    expect(res.json()).toMatchObject({ outcome: "answered" });
    expect(c.products.list()).toEqual([]);
    expect(resultsOf(c, 1)[0]!.is_error).toBe(true);
    expect(resultsOf(c, 1)[0]!.content).toContain("label.no_photo");
    expect(c.labelProvider.calls).toEqual([]);
  });

  // characterization: ADR-055/C-002 is the only source
  it("saves nothing and asks for the shop when none is given", async () => {
    const c = await setup([addLabel({}), say("Which shop is it from?")], FLAKES);
    const res = await sendPhoto(c);
    expect(res.json()).toMatchObject({ outcome: "answered" });
    expect(c.products.list()).toEqual([]);
    expect(resultsOf(c, 1)[0]!.content).toContain("product.shop_missing");
  });

  // characterization: ADR-055/C-002 is the only source
  it("saves nothing when a required value was not read, naming what is missing", async () => {
    const c = await setup([addLabel(), say("The fat is not readable.")], { name: "Corn flakes", calories: 370, protein: 7 });
    const res = await sendPhoto(c);
    expect(res.json()).toMatchObject({ outcome: "answered" });
    expect(c.products.list()).toEqual([]);
    expect(resultsOf(c, 1)[0]!.content).toContain("product.values_missing");
    expect(resultsOf(c, 1)[0]!.content).toContain('"missing":["fat"]');
  });

  // characterization: Diet-Companion/diet-companion#326 comment 7622180693 is the only source
  it("saves nothing when protein is over 100 g per 100 g", async () => {
    const c = await setup([addLabel(), say("That protein value looks wrong.")], { name: "Protein powder", calories: 380, protein: 101, fat: 1 });
    const res = await sendPhoto(c);
    expect(res.json()).toMatchObject({ outcome: "answered" });
    expect(c.products.list()).toEqual([]);
    expect(resultsOf(c, 1)[0]!.content).toContain("product.implausible");
  });

  // characterization: ADR-055/C-002 and R-003 name the repeat check
  it("saves no second product with the same name and shop", async () => {
    const c = await setup([addLabel(), say("It already exists."), addLabel(), say("It already exists.")], FLAKES);
    await sendPhoto(c);
    const again = await sendPhoto(c);
    expect(again.json()).toMatchObject({ outcome: "answered" });
    expect(c.products.list()).toHaveLength(1);
    expect(resultsOf(c, 3)[0]!.content).toContain("product.duplicate_name_shop");
  });
});

describe("a label photo that cannot be read", () => {
  const ASK = "I could not read that photo. Please send the values or a new photo.";

  // cites: REQ-031/AC-006
  it("saves no product, shows the model a block of all values not read, and answers asking for the values or a new photo", async () => {
    const c = await setup([addLabel(), say(ASK)], {});
    const res = await sendPhoto(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "answered", text: ASK });
    expect(c.products.list()).toEqual([]);
    expect(await c.products.listByState("selectable")).toEqual([]);
    expect(JSON.stringify(c.fake.calls[0]!.request)).toContain("not read");
    const block = resultsOf(c, 1)[0]!;
    expect(block.is_error).toBe(true);
    expect(block.content).toContain("product.values_missing");
    expect(c.logs).toEqual(["assistant run_id=run-1 outcome=answered"]);
  });

  // cites: REQ-031/AC-006
  it("saves no product when only the calories cannot be read, naming calories as missing", async () => {
    const c = await setup([addLabel(), say(ASK)], { name: "Corn flakes", protein: 7, fat: 1 });
    const res = await sendPhoto(c);
    expect(res.json()).toMatchObject({ outcome: "answered", text: ASK });
    expect(c.products.list()).toEqual([]);
    expect(resultsOf(c, 1)[0]!.content).toContain('"missing":["calories"]');
  });
});

describe("the photo checks of sendAssistantMessage", () => {
  // cites: IF-001@2.8.0#sendAssistantMessage
  it("refuses a photo that is not a png, jpeg, gif or webp with assistant.photo_invalid and makes no call", async () => {
    const c = await setup([], FLAKES);
    const res = await sendPhoto(c, [{ name: "text", value: TEXT }, { name: "photo", file: NOT_AN_IMAGE }]);
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("assistant.photo_invalid");
    expect(c.fake.calls).toEqual([]);
    expect(c.labelProvider.calls).toEqual([]);
    expect((await c.app.inject({ method: "GET", url: "/assistant/conversations" })).json().items).toEqual([]);
  });

  // cites: IF-001@2.8.0#sendAssistantMessage
  it("refuses a blank text, a second file and any other part with request.invalid, before the photo checks", async () => {
    const c = await setup([], FLAKES);
    const bodies: Part[][] = [
      [{ name: "text", value: "  " }, { name: "photo", file: PNG }],
      [{ name: "text", value: TEXT }, { name: "photo", file: PNG }, { name: "photo", file: PNG }],
      [{ name: "text", value: TEXT }, { name: "extra", value: "x" }, { name: "photo", file: PNG }],
      [{ name: "photo", file: NOT_AN_IMAGE }],
    ];
    for (const parts of bodies) {
      const res = await sendPhoto(c, parts);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect(c.fake.calls).toEqual([]);
    expect(c.labelProvider.calls).toEqual([]);
  });

  // cites: IF-001@2.8.0#sendAssistantMessage
  it("still takes a multipart message with a text and no photo", async () => {
    const c = await setup([say("Hello.")], FLAKES);
    const res = await sendPhoto(c, [{ name: "text", value: "hello" }]);
    expect(res.statusCode).toBe(200);
    expect(c.labelProvider.calls).toEqual([]);
  });
});

describe("a label read that fails", () => {
  // characterization: ADR-055/C-001 is the only source
  it("answers limit_reached and stores nothing when the spend meter stops the read", async () => {
    const c = await setup([], new LabelProviderError("provider.budget_stopped", "stopped"));
    const res = await sendPhoto(c);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ outcome: "limit_reached" });
    expect(c.fake.calls).toEqual([]);
    expect(c.products.list()).toEqual([]);
  });

  // characterization: ADR-055/C-001 is the only source
  it("answers assistant.timeout when the read times out and assistant.unavailable for any other failure", async () => {
    const timeout = await setup([], new LabelProviderError("provider.timeout", "slow"));
    expect((await sendPhoto(timeout)).json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.timeout" });
    const broken = await setup([], new LabelProviderError("provider.http", "bad"));
    const res = await sendPhoto(broken);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ outcome: "failed", failure_reason: "assistant.unavailable" });
    expect(timeout.fake.calls).toEqual([]);
    expect(broken.products.list()).toEqual([]);
  });
});
