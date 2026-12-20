import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createAssistantApi, type AssistantApi, type SendResult } from "./assistantApi";
import { addPhoto, checkBeforeSend, sendMessage, typeText, type ChatState } from "./assistantLogic";
import { AssistantChatView } from "./AssistantView";

const noop = () => undefined;
const OK: SendResult = { kind: "ok", reply: { outcome: "saved", text: "Saved", date: "2026-12-12" } };
const TEXT = "add this from Shop Alpha";

function chat(text: string, overrides: Partial<ChatState> = {}): ChatState {
  return { date: "2026-12-12", messages: [], text, pending: false, error: null, localCount: 0, ...overrides };
}

function photo(name = "label.png", bytes = 4): File {
  return new File([new Uint8Array(bytes)], name, { type: "image/png" });
}

function recorder() {
  const calls: Array<{ text: string; photo: Blob | undefined }> = [];
  const api: Pick<AssistantApi, "sendMessage"> = {
    sendMessage: async (text, p) => {
      calls.push({ text, photo: p });
      return OK;
    },
  };
  return { api, calls };
}

describe("assistant label photo", () => {
  // cites: REQ-031/AC-018
  it("sends the text and one photo together as one message", async () => {
    const { api, calls } = recorder();
    const p = photo();
    const state = addPhoto(chat(TEXT), p);
    expect(checkBeforeSend(state)).toBeNull();
    const next = await sendMessage(api, { ...state, pending: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe(TEXT);
    expect(calls[0]?.photo).toBe(p);
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.messages[0]).toMatchObject({ role: "owner", text: TEXT });
    expect(next.state.photo).toBeNull();
  });

  // cites: REQ-031/AC-018
  it("posts a multipart body with a text part and a photo part", async () => {
    let seen: RequestInit | undefined;
    const api = createAssistantApi(
      async (_url, init) => {
        seen = init;
        return new Response(JSON.stringify({ outcome: "saved", text: "Saved", date: "2026-12-12" }), { status: 200 });
      },
      () => "run-1",
    );
    const result = await api.sendMessage(TEXT, photo());
    expect(result.kind).toBe("ok");
    const body = seen?.body;
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(form.get("text")).toBe(TEXT);
    expect(form.get("photo")).toBeInstanceOf(File);
    expect(Object.keys(seen?.headers ?? {})).not.toContain("Content-Type");
  });

  // cites: REQ-031/AC-019
  it("refuses a second photo, keeps the first and says a message holds one photo", () => {
    const first = photo("first.png");
    const state = addPhoto(addPhoto(chat(TEXT), first), photo("second.png"));
    expect(state.photo).toBe(first);
    expect(state.photoRefused).toBe(true);
    const html = renderToString(
      <AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
    );
    expect(html).toContain('data-testid="assistant-photo-refused"');
    expect(html).toContain("first.png");
    expect(html).not.toContain("second.png");
  });

  // cites: REQ-031/AC-024
  it("sends a photo of exactly 15 MiB with no size refusal", async () => {
    const { api, calls } = recorder();
    const big = photo("big.png", 15 * 1024 * 1024);
    const state = addPhoto(chat(TEXT), big);
    expect(checkBeforeSend(state)).toBeNull();
    const next = await sendMessage(api, { ...state, pending: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.photo).toBe(big);
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.error).toBeNull();
    expect(next.state.photoRefused).toBe(false);
  });

  // cites: REQ-031/AC-025
  it("asks for text and sends nothing when a photo has blank text", () => {
    const state = addPhoto(chat("   "), photo());
    const shown = checkBeforeSend(state);
    expect(shown).not.toBeNull();
    expect(shown?.needsText).toBe(true);
    expect(shown?.photo).toBe(state.photo);
    const html = renderToString(
      <AssistantChatView state={shown as ChatState} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
    );
    expect(html).toContain('data-testid="assistant-needs-text"');
    expect(typeText(shown as ChatState, "x").needsText).toBe(false);
  });
});
