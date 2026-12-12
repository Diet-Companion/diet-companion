import { describe, expect, it } from "vitest";
import type { AssistantApi, GetResult, SendResult } from "./assistantApi";
import {
  canSend,
  openChat,
  openHistory,
  openHistoryItem,
  sendMessage,
  type ChatDeps,
  type ChatState,
} from "./assistantLogic";

function targets(asOf: string): ChatDeps["targets"] {
  return { getTargetRanges: async () => ({ kind: "ok", ranges: { as_of: asOf } }) } as unknown as ChatDeps["targets"];
}

function chat(text: string, overrides: Partial<ChatState> = {}): ChatState {
  return { date: "2026-12-12", messages: [], text, pending: false, error: null, localCount: 0, ...overrides };
}

function sender(result: SendResult) {
  const sent: string[] = [];
  const api: Pick<AssistantApi, "sendMessage"> = {
    sendMessage: async (text) => {
      sent.push(text);
      return result;
    },
  };
  return { api, sent };
}

const OK: SendResult = { kind: "ok", reply: { outcome: "answered", text: "Done", date: "2026-12-12" } };

describe("assistant chat logic", () => {
  // cites: IF-001@2.3.0#getAssistantConversation
  it("opens today's conversation, with today read from the server", async () => {
    const asked: string[] = [];
    const messages = [{ id: "m-1", role: "owner" as const, text: "Hi", outcome: null }];
    const assistant = {
      getConversation: async (date: string): Promise<GetResult> => {
        asked.push(date);
        return { kind: "ok", conversation: { date, messages } };
      },
    } as unknown as ChatDeps["assistant"];
    const opened = await openChat({ assistant, targets: targets("2026-12-12") });
    expect(asked).toEqual(["2026-12-12"]);
    expect(opened).toEqual({ kind: "ok", chat: chat("", { messages }) });
  });

  // cites: IF-001@2.3.0#getAssistantConversation
  it("shows an empty conversation, not an error, on a 404", async () => {
    const assistant = { getConversation: async (): Promise<GetResult> => ({ kind: "not_found" }) } as unknown as ChatDeps["assistant"];
    const opened = await openChat({ assistant, targets: targets("2026-12-12") });
    expect(opened).toEqual({ kind: "ok", chat: chat("") });
  });

  // cites: IF-001@2.3.0#getAssistantConversation
  it("goes to unauthorized when the conversation read answers 401", async () => {
    const assistant = { getConversation: async (): Promise<GetResult> => ({ kind: "unauthorized" }) } as unknown as ChatDeps["assistant"];
    expect(await openChat({ assistant, targets: targets("2026-12-12") })).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("does not send a blank text", async () => {
    const { api, sent } = sender(OK);
    expect(canSend(chat("   "))).toBe(false);
    expect(canSend(chat("Hello", { pending: true }))).toBe(false);
    expect(canSend(chat("Hello"))).toBe(true);
    const next = await sendMessage(api, chat("  \n"));
    expect(sent).toEqual([]);
    expect(next).toEqual({ kind: "state", state: chat("  \n") });
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("adds the Owner message and the reply to the list of the same day", async () => {
    const { api, sent } = sender(OK);
    const before = chat("What is left?", { messages: [{ id: "m-1", role: "owner", text: "Earlier", outcome: null }], pending: true });
    const next = await sendMessage(api, before);
    expect(sent).toEqual(["What is left?"]);
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.messages.map((m) => [m.role, m.text, m.outcome])).toEqual([
      ["owner", "Earlier", null],
      ["owner", "What is left?", null],
      ["assistant", "Done", "answered"],
    ]);
    expect(next.state.text).toBe("");
    expect(next.state.pending).toBe(false);
    expect(next.state.error).toBeNull();
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("keeps the typed text and adds no message on a failure, for each reason", async () => {
    for (const reason of ["assistant.timeout", "assistant.unavailable", "limit_reached", "failed"] as const) {
      const { api } = sender({ kind: "failed", reason });
      const before = chat("Plan my dinner", { pending: true });
      const next = await sendMessage(api, before);
      expect(next).toEqual({ kind: "state", state: chat("Plan my dinner", { error: reason }) });
    }
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("reports unauthorized when the send answers 401", async () => {
    const { api } = sender({ kind: "unauthorized" });
    expect(await sendMessage(api, chat("Hello", { pending: true }))).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.3.0#listAssistantConversations
  it("lists the history newest first", async () => {
    const api = {
      listConversations: async () => ({
        kind: "ok" as const,
        items: [
          { date: "2026-12-05", message_count: 6 },
          { date: "2026-12-12", message_count: 2 },
        ],
      }),
    };
    const next = await openHistory(api);
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.items.map((i) => i.date)).toEqual(["2026-12-12", "2026-12-05"]);
    expect(next.state.failed).toBe(false);
  });

  // cites: IF-001@2.3.0#listAssistantConversations
  it("treats an empty history as a normal state", async () => {
    const next = await openHistory({ listConversations: async () => ({ kind: "ok", items: [] }) });
    expect(next).toEqual({ kind: "state", state: { items: [], opened: null, failed: false } });
  });

  // cites: IF-001@2.3.0#getAssistantConversation
  it("opens an item with its messages, and a 404 as an empty conversation", async () => {
    const state = { items: [{ date: "2026-12-05", message_count: 1 }], opened: null, failed: false };
    const messages = [{ id: "m-1", role: "owner" as const, text: "Hi", outcome: null }];
    const ok = await openHistoryItem({ getConversation: async () => ({ kind: "ok", conversation: { date: "2026-12-05", messages } }) }, state, "2026-12-05");
    expect(ok).toEqual({ kind: "state", state: { ...state, opened: { date: "2026-12-05", messages } } });
    const gone = await openHistoryItem({ getConversation: async () => ({ kind: "not_found" }) }, state, "2026-12-05");
    expect(gone).toEqual({ kind: "state", state: { ...state, opened: { date: "2026-12-05", messages: [] } } });
  });
});
