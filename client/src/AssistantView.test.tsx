import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AssistantApi, AssistantMessage } from "./assistantApi";
import {
  openHistoryItem,
  sendMessage,
  type ChatState,
  type HistoryState,
} from "./assistantLogic";
import { AssistantChatView, AssistantHistoryView } from "./AssistantView";

const noop = () => undefined;

function chatHtml(state: ChatState): string {
  return renderToString(<AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />);
}

function historyHtml(state: HistoryState): string {
  return renderToString(<AssistantHistoryView state={state} onOpen={noop} onBack={noop} />);
}

function chat(text: string, overrides: Partial<ChatState> = {}): ChatState {
  return { date: "2026-12-12", messages: [], text, pending: false, error: null, localCount: 0, ...overrides };
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

const MESSAGE = 'data-testid="assistant-message"';

describe("assistant chat view", () => {
  // cites: REQ-033/AC-025
  it("shows only the new day's conversation after the first reply of that day, and lists yesterday as its own item", async () => {
    const yesterday: AssistantMessage[] = [
      { id: "m-1", role: "owner", text: "Yesterday question", outcome: null },
      { id: "m-2", role: "assistant", text: "Yesterday answer", outcome: "answered" },
    ];
    const before = chat("Good morning", { date: "2026-12-11", messages: yesterday, pending: true });
    const api: Pick<AssistantApi, "sendMessage"> = {
      sendMessage: async () => ({ kind: "ok", reply: { outcome: "answered", text: "Good morning to you", date: "2026-12-12" } }),
    };
    const next = await sendMessage(api, before);
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.date).toBe("2026-12-12");
    const html = chatHtml(next.state);
    expect(count(html, MESSAGE)).toBe(2);
    expect(html).toContain("Good morning");
    expect(html).toContain("Good morning to you");
    expect(html).not.toContain("Yesterday question");
    expect(html).not.toContain("Yesterday answer");
    const list = historyHtml({
      items: [
        { date: "2026-12-12", message_count: 2 },
        { date: "2026-12-11", message_count: 2 },
      ],
      opened: null,
      failed: false,
    });
    expect(list).toContain('data-testid="assistant-history-item" data-date="2026-12-11"');
    expect(list).toContain('data-testid="assistant-history-item" data-date="2026-12-12"');
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("shows the roles and the outcome of each message in order", () => {
    const html = chatHtml(
      chat("", {
        messages: [
          { id: "m-1", role: "owner", text: "First", outcome: null },
          { id: "m-2", role: "assistant", text: "Second", outcome: "saved" },
        ],
      }),
    );
    expect(html).toContain('data-role="owner"');
    expect(html).toContain('data-role="assistant" data-outcome="saved"');
    expect(html.indexOf("First")).toBeLessThan(html.indexOf("Second"));
    expect(html).toContain('data-testid="assistant-input"');
    expect(html).toContain('data-testid="assistant-history"');
    expect(html).toContain('data-testid="assistant-back"');
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("keeps the typed text, adds no message and shows the reason on a timeout and on unavailable", async () => {
    for (const reason of ["assistant.timeout", "assistant.unavailable"] as const) {
      const api: Pick<AssistantApi, "sendMessage"> = { sendMessage: async () => ({ kind: "failed", reason }) };
      const next = await sendMessage(api, chat("Plan my dinner", { pending: true }));
      if (next.kind !== "state") throw new Error("expected a state");
      const html = chatHtml(next.state);
      expect(html).toContain(`data-testid="assistant-error" data-reason="${reason}"`);
      expect(html).toContain('value="Plan my dinner"');
      expect(html).toContain("Nothing was saved");
      expect(count(html, MESSAGE)).toBe(0);
    }
  });

  // cites: IF-001@2.3.0#sendAssistantMessage
  it("shows the waiting note and disables the send button while a send is pending", () => {
    const waiting = chatHtml(chat("Hello", { pending: true }));
    expect(waiting).toContain('data-testid="assistant-waiting"');
    expect(waiting.match(/<button[^>]*data-testid="assistant-send"[^>]*>/)?.[0]).toContain("disabled");
    const idle = chatHtml(chat("Hello"));
    expect(idle).not.toContain('data-testid="assistant-waiting"');
    expect(idle.match(/<button[^>]*data-testid="assistant-send"[^>]*>/)?.[0]).not.toContain("disabled");
  });
});

describe("assistant history view", () => {
  // cites: REQ-033/AC-026
  it("lists the 2026-12-05 conversation and shows all six messages in order, read-only", async () => {
    const messages: AssistantMessage[] = [];
    for (let i = 1; i <= 3; i += 1) {
      messages.push({ id: `o-${i}`, role: "owner", text: `Question number ${i}`, outcome: null });
      messages.push({ id: `a-${i}`, role: "assistant", text: `Answer number ${i}`, outcome: "answered" });
    }
    const api: Pick<AssistantApi, "getConversation"> = {
      getConversation: async () => ({ kind: "ok", conversation: { date: "2026-12-05", messages } }),
    };
    const listed: HistoryState = { items: [{ date: "2026-12-05", message_count: 6 }], opened: null, failed: false };
    expect(historyHtml(listed)).toContain('data-testid="assistant-history-item" data-date="2026-12-05"');
    const next = await openHistoryItem(api, listed, "2026-12-05");
    if (next.kind !== "state") throw new Error("expected a state");
    const html = historyHtml(next.state);
    expect(html).toContain('data-testid="assistant-history-conversation"');
    expect(count(html, MESSAGE)).toBe(6);
    const roles = [...html.matchAll(/data-role="(\w+)"/g)].map((m) => m[1]);
    expect(roles).toEqual(["owner", "assistant", "owner", "assistant", "owner", "assistant"]);
    const positions = [1, 2, 3].flatMap((i) => [html.indexOf(`Question number ${i}`), html.indexOf(`Answer number ${i}`)]);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain('data-testid="assistant-send"');
    expect(html).toContain('data-testid="assistant-history-back"');
  });

  // cites: IF-001@2.3.0#listAssistantConversations
  it("shows the empty note and no error when there is no conversation", () => {
    const html = historyHtml({ items: [], opened: null, failed: false });
    expect(html).toContain('data-testid="assistant-history-empty"');
    expect(html).not.toContain('data-testid="assistant-history-item"');
    expect(html).not.toContain("assistant-error");
    expect(html).not.toContain("assistant-history-error");
  });
});
