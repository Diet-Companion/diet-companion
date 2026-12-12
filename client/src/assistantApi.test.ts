import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createAssistantApi } from "./assistantApi";

function fake(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { api: createAssistantApi(fn, () => "run-1"), calls };
}

const REPLY = {
  outcome: "answered",
  text: "You have room for a snack today.",
  date: "2026-12-12",
  reply_number: 1,
  spend_warning: false,
  screen_ref: null,
  changed_entry_id: null,
  removed_entry_ids: [],
  already_gone_entry_ids: [],
  saved_entry_ids: [],
  totals: null,
};

const CONVERSATION = {
  date: "2026-12-05",
  messages: [
    { id: "m-1", role: "owner", text: "Hello there", created_at: "2026-12-05T08:00:00Z", outcome: null, screen_ref: null },
    { id: "m-2", role: "assistant", text: "Hi", created_at: "2026-12-05T08:00:05Z", outcome: "answered", screen_ref: null },
  ],
};

describe("assistant api", () => {
  // cites: IF-001@2.3.0#sendAssistantMessage
  it("posts the text as typed and maps a 200 to the reply", async () => {
    const { api, calls } = fake(200, REPLY);
    const result = await api.sendMessage("  What is left today? ");
    expect(calls[0]?.url).toBe("/assistant/messages");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ text: "  What is left today? " });
    expect(result).toEqual({
      kind: "ok",
      reply: { outcome: "answered", text: "You have room for a snack today.", date: "2026-12-12" },
    });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("maps a 502 to a failure with its failure_reason, for each reason", async () => {
    for (const reason of ["assistant.timeout", "assistant.unavailable", "assistant.unusable", "assistant.save_failed"]) {
      const { api } = fake(502, { code: "assistant.failed", message: "x", outcome: "failed", failure_reason: reason });
      expect(await api.sendMessage("hi")).toEqual({ kind: "failed", reason });
    }
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("maps a 502 without a known failure_reason to the generic failure", async () => {
    const { api } = fake(502, { code: "assistant.failed", message: "x", outcome: "failed", failure_reason: "other" });
    expect(await api.sendMessage("hi")).toEqual({ kind: "failed", reason: "failed" });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("maps a 429 to limit_reached", async () => {
    const { api } = fake(429, { code: "assistant.limit_reached", message: "x", outcome: "limit_reached", end_date: "2027-01-01" });
    expect(await api.sendMessage("hi")).toEqual({ kind: "failed", reason: "limit_reached" });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("maps a 401 to unauthorized and a 500 to the generic failure", async () => {
    expect(await fake(401, { code: "auth.required", message: "x" }).api.sendMessage("hi")).toEqual({ kind: "unauthorized" });
    expect(await fake(500, { message: "x" }).api.sendMessage("hi")).toEqual({ kind: "failed", reason: "failed" });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("maps a network error to the generic failure", async () => {
    const api = createAssistantApi(async () => {
      throw new Error("offline");
    }, () => "run-1");
    expect(await api.sendMessage("hi")).toEqual({ kind: "failed", reason: "failed" });
  });

  // cites: IF-001@2.3.0#listAssistantConversations
  it("lists the conversations as returned", async () => {
    const items = [
      { date: "2026-12-12", message_count: 2 },
      { date: "2026-12-11", message_count: 4 },
    ];
    const { api, calls } = fake(200, { items });
    expect(await api.listConversations()).toEqual({ kind: "ok", items });
    expect(calls[0]?.url).toBe("/assistant/conversations");
    expect(calls[0]?.init?.method).toBe("GET");
  });

  // cites: IF-001@2.3.0#listAssistantConversations
  it("maps 401 and 500 when listing", async () => {
    expect(await fake(401, {}).api.listConversations()).toEqual({ kind: "unauthorized" });
    expect(await fake(500, {}).api.listConversations()).toEqual({ kind: "failed" });
  });

  // cites: IF-001@2.3.0#getAssistantConversation
  it("reads one conversation by its date", async () => {
    const { api, calls } = fake(200, CONVERSATION);
    const result = await api.getConversation("2026-12-05");
    expect(calls[0]?.url).toBe("/assistant/conversations/2026-12-05");
    expect(result).toEqual({
      kind: "ok",
      conversation: {
        date: "2026-12-05",
        messages: [
          { id: "m-1", role: "owner", text: "Hello there", outcome: null },
          { id: "m-2", role: "assistant", text: "Hi", outcome: "answered" },
        ],
      },
    });
  });

  // cites: IF-001@2.3.0#getAssistantConversation
  it("maps 404 to not_found, 401 to unauthorized and 500 to failed when reading a day", async () => {
    const notFound = { code: "assistant.conversation_not_found", message: "x" };
    expect(await fake(404, notFound).api.getConversation("2026-12-12")).toEqual({ kind: "not_found" });
    expect(await fake(401, {}).api.getConversation("2026-12-12")).toEqual({ kind: "unauthorized" });
    expect(await fake(500, {}).api.getConversation("2026-12-12")).toEqual({ kind: "failed" });
  });
});
