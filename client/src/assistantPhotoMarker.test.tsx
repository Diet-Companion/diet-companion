import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createAssistantApi, type AssistantMessage } from "./assistantApi";
import { addPhoto, sendMessage, type ChatState } from "./assistantLogic";
import { AssistantChatView, AssistantHistoryView } from "./AssistantView";

const noop = () => undefined;
const TEXT = "add this from Shop Alpha";

function chat(overrides: Partial<ChatState> = {}): ChatState {
  return { date: "2026-12-12", messages: [], text: TEXT, pending: false, error: null, localCount: 0, ...overrides };
}

function view(messages: AssistantMessage[]): string {
  return renderToString(
    <AssistantChatView state={chat({ messages })} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
  );
}

describe("assistant photo marker", () => {
  // cites: REQ-031/AC-020
  it("shows a photo sent, not kept marker beside the sent message", async () => {
    const api = {
      sendMessage: async () => ({
        kind: "ok" as const,
        reply: { outcome: "saved", text: "Saved", date: "2026-12-12" },
      }),
    };
    const file = new File([new Uint8Array(4)], "label.png", { type: "image/png" });
    const next = await sendMessage(api, { ...addPhoto(chat(), file), pending: true });
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.messages[0]).toMatchObject({ role: "owner", had_photo: true });
    expect(next.state.messages[1]?.had_photo).toBeUndefined();
    const html = view(next.state.messages);
    expect(html.match(/assistant-photo-marker/g)).toHaveLength(1);
    expect(html).toContain("Photo sent, not kept");
  });

  // cites: REQ-031/AC-021
  it("shows the marker and no image when the conversation is opened again", async () => {
    const body = {
      date: "2026-12-12",
      messages: [
        { id: "m1", role: "owner", text: TEXT, outcome: null, had_photo: true },
        { id: "m2", role: "assistant", text: "Saved", outcome: "saved" },
        { id: "m3", role: "owner", text: "thanks", outcome: null, had_photo: false },
      ],
    };
    const api = createAssistantApi(async () => new Response(JSON.stringify(body), { status: 200 }), () => "run-1");
    const got = await api.getConversation("2026-12-12");
    if (got.kind !== "ok") throw new Error("expected ok");
    const html = renderToString(
      <AssistantHistoryView
        state={{ items: [], failed: false, opened: { date: "2026-12-12", messages: got.conversation.messages } }}
        onOpen={noop}
        onBack={noop}
      />,
    );
    expect(html.match(/assistant-photo-marker/g)).toHaveLength(1);
    expect(html).toContain("Photo sent, not kept");
    expect(html).not.toContain("<img");
  });
});
