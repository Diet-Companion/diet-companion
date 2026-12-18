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
const NOON = "2026-12-10T11:00:00.000Z";
const never: After = () => ({ fired: new Promise<void>(() => undefined), cancel: () => undefined });
const say = (text: string): FakeConverseReply => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

function setup(script: readonly FakeConverseTurn[]) {
  let m = 0;
  const conversations = new InMemoryConversationStore(() => `m-${++m}`);
  const app = buildApp({
    isOwner: () => true,
    clock: () => new Date(NOON),
    timeZone: ZONE,
    conversationProvider: createFakeConversation(script),
    conversationStore: conversations,
    after: never,
    assistantLog: () => undefined,
  });
  return { app, conversations };
}

type Ctx = ReturnType<typeof setup>;

const del = (c: Ctx) => c.app.inject({ method: "DELETE", url: "/assistant/conversations" });
const list = (c: Ctx) => c.app.inject({ method: "GET", url: "/assistant/conversations" });
const send = (c: Ctx, text: string) => c.app.inject({ method: "POST", url: "/assistant/messages", payload: { text } });
const seed = (c: Ctx, day: string) =>
  c.conversations.append(
    day,
    { text: `Question on ${day}`, at: new Date(`${day}T09:00:00.000Z`) },
    { text: `Answer on ${day}`, outcome: "answered", screen_ref: null, at: new Date(`${day}T09:00:00.000Z`) },
  );

describe("deleting the assistant history", () => {
  // cites: REQ-033/AC-018
  it("removes three past conversations and today's, so none can be read", async () => {
    const c = setup([]);
    for (const day of ["2026-12-05", "2026-12-07", "2026-12-09", "2026-12-10"]) await seed(c, day);
    const res = await del(c);
    expect(res.statusCode).toBe(204);
    expect((await list(c)).json()).toEqual({ items: [] });
    for (const day of ["2026-12-05", "2026-12-07", "2026-12-09", "2026-12-10"]) {
      const opened = await c.app.inject({ method: "GET", url: `/assistant/conversations/${day}` });
      expect(opened.statusCode).toBe(404);
    }
  });

  // cites: REQ-033/AC-019
  it("starts a new conversation for 2026-12-10 with only the next message and its reply", async () => {
    const c = setup([say("Hello again.")]);
    await seed(c, "2026-12-10");
    await seed(c, "2026-12-09");
    await del(c);
    const res = await send(c, "Hi");
    expect(res.json()).toMatchObject({ date: "2026-12-10", reply_number: 1 });
    const turns = await c.conversations.turnsOf("2026-12-10");
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ["owner", "Hi"],
      ["assistant", "Hello again."],
    ]);
    expect(await c.conversations.turnsOf("2026-12-09")).toEqual([]);
  });

  // cites: REQ-033/AC-020
  it("lists no conversation and shows no error when none exists", async () => {
    const c = setup([]);
    const res = await list(c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });

  // cites: REQ-033/AC-021
  it("completes a delete with nothing to delete, and the history stays empty", async () => {
    const c = setup([]);
    const res = await del(c);
    expect(res.statusCode).toBe(204);
    expect((await list(c)).json()).toEqual({ items: [] });
  });

  // cites: REQ-033/AC-018
  it("refuses the delete without an Owner and deletes nothing", async () => {
    const c = setup([]);
    await seed(c, "2026-12-10");
    const closed = buildApp({ timeZone: ZONE });
    expect((await closed.inject({ method: "DELETE", url: "/assistant/conversations" })).statusCode).toBe(401);
    expect(await c.conversations.listDays()).toEqual([{ date: "2026-12-10", message_count: 2 }]);
  });
});
