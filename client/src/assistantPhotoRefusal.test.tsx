import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createAssistantApi, type AssistantApi } from "./assistantApi";
import {
  addPhoto,
  checkPhoto,
  MAX_PHOTO_BYTES,
  refusePhoto,
  sendMessage,
  type ChatState,
} from "./assistantLogic";
import { AssistantChatView } from "./AssistantView";

const noop = () => undefined;
const TEXT = "add this from Shop Alpha";
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF_HEAD = [0x25, 0x50, 0x44, 0x46, 0x2d];

function chat(overrides: Partial<ChatState> = {}): ChatState {
  return { date: "2026-12-12", messages: [], text: TEXT, pending: false, error: null, localCount: 0, ...overrides };
}

function file(name: string, head: number[], size: number): File {
  const bytes = new Uint8Array(Math.max(size, head.length));
  bytes.set(head);
  return new File([bytes], name);
}

function html(state: ChatState): string {
  return renderToString(
    <AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
  );
}

describe("assistant photo refusal", () => {
  // cites: REQ-031/AC-022
  it("refuses a png of 15 MiB plus 1 byte as too large and keeps the text", async () => {
    const big = file("label.png", PNG_HEAD, MAX_PHOTO_BYTES + 1);
    expect(await checkPhoto(big)).toBe("too_large");
    const shown = refusePhoto(chat(), "too_large");
    expect(shown.photo).toBeUndefined();
    expect(shown.text).toBe(TEXT);
    expect(html(shown)).toContain('data-testid="assistant-photo-too-large"');
    expect(html(shown)).toContain(`value="${TEXT}"`);
  });

  // cites: REQ-031/AC-022
  it("accepts a png of exactly 15 MiB", async () => {
    expect(await checkPhoto(file("label.png", PNG_HEAD, MAX_PHOTO_BYTES))).toBeNull();
  });

  // cites: REQ-031/AC-023
  it("refuses a PDF named label.jpg as a type that is not accepted", async () => {
    expect(await checkPhoto(file("label.jpg", PDF_HEAD, 100))).toBe("bad_type");
    const shown = refusePhoto(chat(), "bad_type");
    expect(shown.photo).toBeUndefined();
    expect(html(shown)).toContain('data-testid="assistant-photo-bad-type"');
  });

  // cites: REQ-031/AC-023
  it("says the type is not accepted for a file that is both too large and of another type", async () => {
    expect(await checkPhoto(file("label.pdf", PDF_HEAD, MAX_PHOTO_BYTES + 1))).toBe("bad_type");
  });

  // cites: REQ-031/AC-023
  it("accepts jpeg, gif and webp content", async () => {
    const webp = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
    expect(await checkPhoto(file("a.bin", [0xff, 0xd8, 0xff, 0xe0], 20))).toBeNull();
    expect(await checkPhoto(file("a.bin", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 20))).toBeNull();
    expect(await checkPhoto(file("a.bin", webp, 20))).toBeNull();
  });

  // cites: REQ-031/AC-022, REQ-031/AC-023
  it("keeps an earlier photo when a later one is refused, so another can be picked", () => {
    const first = file("first.png", PNG_HEAD, 10);
    const state = refusePhoto(addPhoto(chat(), first), "bad_type");
    expect(state.photo).toBe(first);
    const again = addPhoto(state, file("x.png", PNG_HEAD, 10));
    expect(again.photoProblem).toBeNull();
  });

  // cites: REQ-031/AC-026
  it("keeps the text and the photo and says the message was not sent when the send fails", async () => {
    const p = file("label.png", PNG_HEAD, 10);
    for (const reason of ["assistant.unavailable", "assistant.timeout", "limit_reached", "failed"] as const) {
      const api: Pick<AssistantApi, "sendMessage"> = { sendMessage: async () => ({ kind: "failed", reason }) };
      const next = await sendMessage(api, { ...addPhoto(chat(), p), pending: true });
      if (next.kind !== "state") throw new Error("expected a state");
      expect(next.state.photo).toBe(p);
      expect(next.state.text).toBe(TEXT);
      expect(next.state.messages).toHaveLength(0);
      const out = html(next.state);
      expect(out).toContain("was not sent");
      expect(out).toContain("Nothing was saved");
      expect(out).toContain("assistant-photo-added");
    }
  });

  // cites: REQ-031/AC-026, IF-001@2.8.0#sendAssistantMessage
  it("shows the photo refusal notice when the server refuses a photo the app accepted", async () => {
    const api = createAssistantApi(
      async () => new Response(JSON.stringify({ code: "assistant.photo_invalid", message: "x" }), { status: 400 }),
      () => "run-1",
    );
    const result = await api.sendMessage(TEXT, file("label.png", PNG_HEAD, 10));
    expect(result).toEqual({ kind: "failed", reason: "assistant.photo_invalid" });
    const next = await sendMessage({ sendMessage: async () => result }, {
      ...addPhoto(chat(), file("label.png", PNG_HEAD, 10)),
      pending: true,
    });
    if (next.kind !== "state") throw new Error("expected a state");
    expect(next.state.photo).toBeDefined();
    expect(html(next.state)).toContain('data-testid="assistant-photo-invalid"');
  });
});
