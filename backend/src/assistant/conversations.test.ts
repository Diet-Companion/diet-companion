import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryConversationStore } from "./conversation-store.js";
import type { After } from "./loop.js";

const ZONE = "Europe/Berlin";
const never: After = () => ({ fired: new Promise<void>(() => undefined), cancel: () => undefined });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

function setup(script: readonly FakeConverseTurn[], start: string) {
  let m = 0;
  const state = { now: new Date(start) };
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const fake = createFakeConversation(script);
  const app = buildApp({
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: fake,
    conversationStore: conversations,
    after: never,
    assistantLog: () => undefined,
  });
  return { app, state, fake, conversations };
}

type Ctx = ReturnType<typeof setup>;

const send = (c: Ctx, text: string) => c.app.inject({ method: "POST", url: "/assistant/messages", payload: { text } });
const list = (c: Ctx) => c.app.inject({ method: "GET", url: "/assistant/conversations" });
const open = (c: Ctx, date: string) => c.app.inject({ method: "GET", url: `/assistant/conversations/${date}` });
const seed = (c: Ctx, day: string, at: string, outcome = "answered", screenRef: string | null = null) =>
  c.conversations.append(
    day,
    { text: `Question on ${day}`, at: new Date(at) },
    { text: `Answer on ${day}`, outcome, screen_ref: screenRef, at: new Date(at) },
  );

describe("conversations by day", () => {
  // cites: REQ-033/AC-012
  it("starts the conversation of 2026-12-11 at 00:00:00 local and sends none of 12-10's turns", async () => {
    const c = setup([say("Fresh start.")], "2026-12-10T23:00:00.000Z");
    await seed(c, "2026-12-10", "2026-12-10T11:00:00.000Z");
    const before = await c.conversations.turnsOf("2026-12-10");
    const res = await send(c, "Good morning");
    expect(res.json()).toMatchObject({ date: "2026-12-11", reply_number: 1 });
    expect(await c.conversations.turnsOf("2026-12-10")).toEqual(before);
    expect(await c.conversations.turnsOf("2026-12-11")).toHaveLength(2);
    expect(c.fake.calls[0]!.request.messages).toEqual([{ role: "user", content: "Good morning" }]);
  });

  // cites: REQ-033/AC-013
  it("joins 12-10's conversation at 23:59:59 local, with its earlier turns, and creates none for 12-11", async () => {
    const c = setup([say("Still today.")], "2026-12-10T22:59:59.000Z");
    await seed(c, "2026-12-10", "2026-12-10T11:00:00.000Z");
    const res = await send(c, "One more");
    expect(res.json()).toMatchObject({ date: "2026-12-10", reply_number: 2 });
    expect(c.fake.calls[0]!.request.messages).toEqual([
      { role: "user", content: "Question on 2026-12-10" },
      { role: "assistant", content: "Answer on 2026-12-10" },
      { role: "user", content: "One more" },
    ]);
    expect(await c.conversations.turnsOf("2026-12-11")).toEqual([]);
    expect((await list(c)).json().items.map((i: { date: string }) => i.date)).toEqual(["2026-12-10"]);
  });
});

describe("the history reads", () => {
  // cites: REQ-033/AC-025
  it("starts 12-12 with reply number 1 and lists 12-12 then 12-11 with counts, leaving 12-11 unchanged", async () => {
    const c = setup([say("Hello.")], "2026-12-12T08:00:00.000Z");
    await seed(c, "2026-12-11", "2026-12-11T09:00:00.000Z");
    const before = await c.conversations.turnsOf("2026-12-11");
    const res = await send(c, "First today");
    expect(res.json()).toMatchObject({ date: "2026-12-12", reply_number: 1 });
    const listed = await list(c);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      items: [
        { date: "2026-12-12", message_count: 2 },
        { date: "2026-12-11", message_count: 2 },
      ],
    });
    expect(await c.conversations.turnsOf("2026-12-11")).toEqual(before);
  });

  // cites: REQ-033/AC-026
  it("lists 2026-12-05 and opens it with every message in order", async () => {
    const c = setup([], "2026-12-10T11:00:00.000Z");
    await seed(c, "2026-12-05", "2026-12-05T09:00:00.000Z");
    await seed(c, "2026-12-05", "2026-12-05T10:00:00.000Z", "saved", "log:2026-12-05");
    expect((await list(c)).json().items).toEqual([{ date: "2026-12-05", message_count: 4 }]);
    const res = await open(c, "2026-12-05");
    expect(res.statusCode).toBe(200);
    const q = "Question on 2026-12-05";
    const a = "Answer on 2026-12-05";
    expect(res.json()).toEqual({
      date: "2026-12-05",
      messages: [
        { id: "m-1", role: "owner", text: q, created_at: "2026-12-05T09:00:00.000Z", outcome: null, screen_ref: null },
        { id: "m-2", role: "assistant", text: a, created_at: "2026-12-05T09:00:00.000Z", outcome: "answered", screen_ref: null },
        { id: "m-3", role: "owner", text: q, created_at: "2026-12-05T10:00:00.000Z", outcome: null, screen_ref: null },
        { id: "m-4", role: "assistant", text: a, created_at: "2026-12-05T10:00:00.000Z", outcome: "saved", screen_ref: "log:2026-12-05" },
      ],
    });
  });

  // cites: REQ-033/AC-026
  it("gives an empty list for an empty store, and listing and opening delete nothing", async () => {
    const c = setup([], "2026-12-10T11:00:00.000Z");
    expect((await list(c)).json()).toEqual({ items: [] });
    await seed(c, "2026-12-01", "2026-12-01T09:00:00.000Z");
    await list(c);
    await open(c, "2026-12-01");
    expect(await c.conversations.listDays()).toEqual([{ date: "2026-12-01", message_count: 2 }]);
  });

  // cites: REQ-033/AC-026
  it("answers assistant.conversation_not_found for an unknown day and request.invalid for a bad date", async () => {
    const c = setup([], "2026-12-10T11:00:00.000Z");
    const unknown = await open(c, "2026-12-09");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe("assistant.conversation_not_found");
    for (const bad of ["2026-02-30", "not-a-date", "2026-1-5"]) {
      const res = await open(c, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
  });

  // cites: REQ-033/AC-025
  it("refuses both reads without an Owner", async () => {
    const closed = buildApp({ timeZone: ZONE });
    expect((await closed.inject({ method: "GET", url: "/assistant/conversations" })).statusCode).toBe(401);
    expect((await closed.inject({ method: "GET", url: "/assistant/conversations/2026-12-10" })).statusCode).toBe(401);
  });

  // cites: REQ-033/AC-025
  it("adds no conversation and no message for a failed message", async () => {
    const c = setup([{ code: "provider.unreachable" }], "2026-12-10T11:00:00.000Z");
    expect((await send(c, "Hello")).statusCode).toBe(502);
    expect((await list(c)).json()).toEqual({ items: [] });
    expect(await c.conversations.turnsOf("2026-12-10")).toEqual([]);
  });
});
