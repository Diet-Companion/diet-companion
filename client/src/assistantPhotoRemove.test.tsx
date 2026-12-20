import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { addPhoto, removePhoto, typeText, type ChatState } from "./assistantLogic";
import { AssistantChatView } from "./AssistantView";

const noop = () => undefined;
const TEXT = "add this from Shop Alpha";

function chat(text: string): ChatState {
  return { date: "2026-12-12", messages: [], text, pending: false, error: null, localCount: 0 };
}

function photo(name: string): File {
  return new File([new Uint8Array(4)], name, { type: "image/png" });
}

describe("assistant photo removal", () => {
  // cites: REQ-031/AC-027
  it("removes the photo and keeps the typed text unchanged", () => {
    const state = removePhoto(addPhoto(typeText(chat(""), TEXT), photo("first.png")));
    expect(state.photo).toBeNull();
    expect(state.text).toBe(TEXT);
    const html = renderToString(
      <AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
    );
    expect(html).not.toContain('data-testid="assistant-photo-added"');
    expect(html).not.toContain('data-testid="assistant-photo-remove"');
  });

  // cites: REQ-031/AC-027
  it("shows a remove control while a photo is held", () => {
    const state = addPhoto(chat(TEXT), photo("first.png"));
    const html = renderToString(
      <AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
    );
    expect(html).toContain('data-testid="assistant-photo-remove"');
  });

  // cites: REQ-031/AC-028
  it("accepts another photo after a removal and holds that photo only", () => {
    const second = photo("second.png");
    const state = addPhoto(removePhoto(addPhoto(chat(TEXT), photo("first.png"))), second);
    expect(state.photo).toBe(second);
    expect(state.photoRefused).toBe(false);
  });

  // cites: REQ-031/AC-029
  it("refuses a further photo after a removal and re-add, keeping the re-added one", () => {
    const second = photo("second.png");
    const state = addPhoto(addPhoto(removePhoto(addPhoto(chat(TEXT), photo("first.png"))), second), photo("third.png"));
    expect(state.photo).toBe(second);
    expect(state.photoRefused).toBe(true);
    const html = renderToString(
      <AssistantChatView state={state} onText={noop} onSend={noop} onHistory={noop} onBack={noop} />,
    );
    expect(html).toContain('data-testid="assistant-photo-refused"');
    expect(html).toContain("second.png");
    expect(html).not.toContain("third.png");
  });

  // cites: REQ-031/AC-027
  it("clears the photo refusal notice when the photo is removed", () => {
    const refused = addPhoto(addPhoto(chat(TEXT), photo("first.png")), photo("second.png"));
    expect(refused.photoRefused).toBe(true);
    expect(removePhoto(refused).photoRefused).toBe(false);
  });
});
