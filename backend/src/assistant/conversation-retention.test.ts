import {
  createFakeConversation,
  type FakeConverseReply,
  type FakeConverseTurn,
} from "@diet-companion/label-reader/testing";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryConversationStore, oldestReadableDay } from "./conversation-store.js";
import type { After } from "./loop.js";

const ZONE = "Europe/Berlin";
const never: After = () => ({ fired: new Promise<void>(() => undefined), cancel: () => undefined });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

function setup(script: readonly FakeConverseTurn[], start: string) {
  let m = 0;
  const state = { now: new Date(start) };
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const app = buildApp({
    isOwner: () => true,
    clock: () => state.now,
    timeZone: ZONE,
    conversationProvider: createFakeConversation(script),
    conversationStore: conversations,
    after: never,
    assistantLog: () => undefined,
  });
  return { app, conversations };
}

type Ctx = ReturnType<typeof setup>;

const list = (c: Ctx) => c.app.inject({ method: "GET", url: "/assistant/conversations" });
const open = (c: Ctx, date: string) => c.app.inject({ method: "GET", url: `/assistant/conversations/${date}` });
const send = (c: Ctx, text: string) => c.app.inject({ method: "POST", url: "/assistant/messages", payload: { text } });
const seed = (c: Ctx, day: string) =>
  c.conversations.append(
    day,
    { text: `Question on ${day}`, at: new Date(`${day}T09:00:00.000Z`) },
    { text: `Answer on ${day}`, outcome: "answered", screen_ref: null, at: new Date(`${day}T09:00:00.000Z`) },
  );

describe("conversation retention", () => {
  // cites: REQ-033/AC-023
  it("reads the 2026-12-10 conversation at 2027-01-09 23:59:59 Berlin (D+30)", async () => {
    const c = setup([], "2027-01-09T22:59:59.000Z");
    await seed(c, "2026-12-10");
    expect((await list(c)).json()).toEqual({ items: [{ date: "2026-12-10", message_count: 2 }] });
    const res = await open(c, "2026-12-10");
    expect(res.statusCode).toBe(200);
    expect(res.json().messages).toHaveLength(2);
  });

  // cites: REQ-033/AC-024
  it("no longer lists or opens the 2026-12-10 conversation at 2027-01-10 00:00:00 Berlin (D+31)", async () => {
    const c = setup([], "2027-01-09T23:00:00.000Z");
    await seed(c, "2026-12-10");
    expect((await list(c)).json()).toEqual({ items: [] });
    const res = await open(c, "2026-12-10");
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("assistant.conversation_not_found");
  });

  // cites: REQ-033/AC-027
  it("refuses the 31-day-old day, leaves it out of the list, and deletes nothing on those reads", async () => {
    const c = setup([], "2027-01-10T11:00:00.000Z");
    await seed(c, "2026-12-10");
    const res = await open(c, "2026-12-10");
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("Question on");
    expect((await list(c)).json()).toEqual({ items: [] });
    expect(await c.conversations.listDays()).toEqual([{ date: "2026-12-10", message_count: 2 }]);
  });

  // cites: REQ-033/AC-028
  it("deletes the 31-day-old conversation when a message is sent, and keeps a 30-day-old one", async () => {
    const c = setup([say("Hello.")], "2027-01-10T11:00:00.000Z");
    await seed(c, "2026-12-10");
    await seed(c, "2026-12-11");
    const res = await send(c, "Hi");
    expect(res.statusCode).toBe(200);
    expect(await c.conversations.turnsOf("2026-12-10")).toEqual([]);
    expect((await open(c, "2026-12-10")).statusCode).toBe(404);
    expect((await c.conversations.listDays()).map((d) => d.date)).toEqual(["2027-01-10", "2026-12-11"]);
  });

  // cites: REQ-033/AC-024
  it("works out the oldest readable day as today minus 30 days across a month and a year", () => {
    expect(oldestReadableDay("2027-01-09")).toBe("2026-12-10");
    expect(oldestReadableDay("2027-01-10")).toBe("2026-12-11");
  });
});
