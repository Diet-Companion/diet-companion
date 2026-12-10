import { describe, expect, it } from "vitest";
import type { GetNotesResult, PlanningNotesApi, SetNotesResult } from "./planningNotesApi";
import { lengthOf, loadNotes, saveNotes, stateFromNotes, typeText } from "./planningNotesLogic";

// Characters outside ASCII: one code point, two UTF-16 units.
const WIDE = String.fromCodePoint(0x1f600);
const SWIM = "I swim on Tuesdays and Thursdays in the evening";

// A fake API that stores what it is sent, like the backend does, and records every sent text.
function fakeApi(initial: string, refuse: SetNotesResult | null = null) {
  let stored = initial;
  const sent: string[] = [];
  const api: PlanningNotesApi = {
    async getPlanningNotes(): Promise<GetNotesResult> {
      return { kind: "ok", notes: { text: stored, updated_at: null } };
    },
    async setPlanningNotes(text): Promise<SetNotesResult> {
      sent.push(text);
      if (refuse) return refuse;
      stored = text;
      return { kind: "ok", notes: { text: stored, updated_at: "2026-12-10T08:00:00Z" } };
    },
  };
  return { api, sent };
}

describe("planning notes logic", () => {
  // cites: REQ-023/AC-001
  it("loads the saved text exactly as returned", async () => {
    const { api } = fakeApi(`  ${SWIM}\n`);
    const result = await loadNotes(api);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.state.text).toBe(`  ${SWIM}\n`);
      expect(result.state.saved).toBe(false);
    }
  });

  // cites: REQ-023/AC-001
  it("saves the exact text untrimmed and shows the saved state", async () => {
    const { api, sent } = fakeApi("");
    const typed = typeText(stateFromNotes(""), ` ${SWIM} `);
    const out = await saveNotes(api, typed);
    expect(sent).toEqual([` ${SWIM} `]);
    expect(out).toEqual({ kind: "done", state: { text: ` ${SWIM} `, saved: true, error: null } });
  });

  // cites: REQ-023/AC-001
  it("shows the text the server returned after a save", async () => {
    const api: PlanningNotesApi = {
      async getPlanningNotes() {
        return { kind: "failed", message: null };
      },
      async setPlanningNotes() {
        return { kind: "ok", notes: { text: SWIM, updated_at: null } };
      },
    };
    const out = await saveNotes(api, stateFromNotes("typed"));
    expect(out).toEqual({ kind: "done", state: { text: SWIM, saved: true, error: null } });
  });

  // cites: REQ-023/AC-002
  it("replaces the old text with the changed text on save", async () => {
    const { api, sent } = fakeApi("creatine with the afternoon snack");
    const loaded = await loadNotes(api);
    if (loaded.kind !== "ok") throw new Error("load failed");
    const changed = typeText(loaded.state, "no more than two fish meals a week");
    const out = await saveNotes(api, changed);
    expect(sent).toEqual(["no more than two fish meals a week"]);
    expect(out.kind === "done" && out.state.text).toBe("no more than two fish meals a week");
    const again = await loadNotes(api);
    expect(again.kind === "ok" && again.state.text).toBe("no more than two fish meals a week");
  });

  // cites: REQ-023/AC-003
  it("types and saves exactly 5000 code points built from wide characters", async () => {
    const text = WIDE.repeat(5000);
    expect(text.length).toBe(10000);
    const typed = typeText(stateFromNotes(""), text);
    expect(typed.text).toBe(text);
    expect(lengthOf(typed.text)).toBe(5000);
    const { api, sent } = fakeApi("");
    const out = await saveNotes(api, typed);
    expect(sent[0]).toBe(text);
    expect(out.kind === "done" && out.state.text).toBe(text);
  });

  // cites: REQ-023/AC-004
  it("does not add one more character typed at 5000 code points", () => {
    const full = stateFromNotes(WIDE.repeat(5000));
    expect(typeText(full, `${full.text}x`)).toBe(full);
    expect(typeText(full, `${full.text}${WIDE}`).text).toBe(full.text);
    expect(lengthOf(typeText(full, `x${full.text}`).text)).toBe(5000);
  });

  // cites: REQ-023/AC-004
  it("cuts a longer paste at 5000 code points", () => {
    const pasted = typeText(stateFromNotes(""), WIDE.repeat(5003));
    expect(lengthOf(pasted.text)).toBe(5000);
    expect(pasted.text).toBe(WIDE.repeat(5000));
  });

  // cites: REQ-023/AC-004
  it("cuts only the pasted part when pasting into the middle, keeping the text after it", () => {
    const before = stateFromNotes(`${"a".repeat(2000)}${"b".repeat(2998)}`);
    const pasted = `${"a".repeat(2000)}${WIDE.repeat(10)}${"b".repeat(2998)}`;
    const next = typeText(before, pasted).text;
    expect(lengthOf(next)).toBe(5000);
    expect(next.endsWith("b".repeat(2998))).toBe(true);
    expect(next.startsWith(`${"a".repeat(2000)}${WIDE.repeat(2)}b`)).toBe(true);
  });

  // cites: REQ-023/AC-004
  it("counts in code points, not UTF-16 units", () => {
    expect(lengthOf(`a${WIDE}b`)).toBe(3);
    expect(`a${WIDE}b`.length).toBe(4);
    expect(lengthOf("")).toBe(0);
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("keeps the typed text and shows notes.too_long when a save is refused", async () => {
    const refuse: SetNotesResult = { kind: "too_long", code: "notes.too_long", max: 5000, length: 5001 };
    const { api } = fakeApi("", refuse);
    const out = await saveNotes(api, stateFromNotes("my text"));
    expect(out).toEqual({
      kind: "done",
      state: { text: "my text", saved: false, error: { code: "notes.too_long", max: 5000, length: 5001 } },
    });
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("keeps the typed text and shows an error code when a save fails", async () => {
    const { api } = fakeApi("", { kind: "failed", message: null });
    const out = await saveNotes(api, stateFromNotes("my text"));
    expect(out.kind === "done" && out.state.text).toBe("my text");
    expect(out.kind === "done" && out.state.error?.code).toBe("save_failed");
  });

  // cites: IF-001@2.2.0#setPlanningNotes, IF-001@2.2.0#getPlanningNotes
  it("reports unauthorized when loading or saving", async () => {
    const { api } = fakeApi("", { kind: "unauthorized" });
    expect(await saveNotes(api, stateFromNotes("x"))).toEqual({ kind: "unauthorized" });
    const denied: PlanningNotesApi = {
      getPlanningNotes: async () => ({ kind: "unauthorized" }),
      setPlanningNotes: async () => ({ kind: "unauthorized" }),
    };
    expect(await loadNotes(denied)).toEqual({ kind: "unauthorized" });
  });

  // cites: REQ-023/AC-001
  it("clears the saved state when the text changes", () => {
    const saved = { text: "a", saved: true, error: null };
    expect(typeText(saved, "ab")).toEqual({ text: "ab", saved: false, error: null });
  });
});
