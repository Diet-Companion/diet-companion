import { describe, expect, it } from "vitest";
import type { MemoriesApi, Memory } from "./memoriesApi";
import { MEMORY_MAX, checkEdit, newestFirst, removeMemory, saveEdit } from "./memoriesLogic";

// Made-up memories saved on 2026-12-01, 2026-12-05 and 2026-12-09.
const A: Memory = { id: "a", text: "first", origin: "stated", created_at: "2026-12-01T09:00:00.000Z" };
const B: Memory = { id: "b", text: "second", origin: "noticed", created_at: "2026-12-05T09:00:00.000Z" };
const C: Memory = { id: "c", text: "third", origin: "stated", created_at: "2026-12-09T09:00:00.000Z" };

function fakeApi(over: Partial<MemoriesApi> = {}) {
  const calls: string[] = [];
  const api: MemoriesApi = {
    listMemories: async () => ({ kind: "ok", items: [] }),
    editMemory: async (id, text) => {
      calls.push(`edit ${id}`);
      return { kind: "ok", memory: { ...A, id, text } };
    },
    deleteMemory: async (id) => {
      calls.push(`delete ${id}`);
      return { kind: "ok" };
    },
    ...over,
  };
  return { api, calls };
}

describe("memory page logic", () => {
  // cites: REQ-032/AC-010
  it("lists the memories newest first, whatever order they arrive in", () => {
    expect(newestFirst([A, B, C]).map((m) => m.created_at.slice(0, 10))).toEqual(["2026-12-09", "2026-12-05", "2026-12-01"]);
    expect(newestFirst([B, C, A]).map((m) => m.id)).toEqual(["c", "b", "a"]);
  });

  // cites: REQ-032/AC-010
  it("orders by the date saved: an edited text does not move a memory up", () => {
    const edited = { ...A, text: "changed" };
    expect(newestFirst([edited, B, C]).map((m) => m.id)).toEqual(["c", "b", "a"]);
  });

  // cites: REQ-032/AC-011
  it("accepts a text of exactly 500 characters and refuses 501 and a blank one", () => {
    expect(MEMORY_MAX).toBe(500);
    expect(checkEdit("x".repeat(500))).toBe("ok");
    expect(checkEdit("x".repeat(501))).toBe("too_long");
    expect(checkEdit("   ")).toBe("blank");
    expect(checkEdit("tuna at most once a week")).toBe("ok");
  });

  // cites: REQ-032/AC-026, AC-027, R-036
  it("counts code points: 500 emoji are accepted, 501 are refused", () => {
    expect(checkEdit("\u{1F600}".repeat(500))).toBe("ok");
    expect(checkEdit("\u{1F600}".repeat(501))).toBe("too_long");
  });

  // cites: REQ-032/AC-011
  it("does not send a text over 500 characters to the server", async () => {
    const { api, calls } = fakeApi();
    const outcome = await saveEdit(api, [A], "a", "x".repeat(501));
    expect(outcome).toEqual({ kind: "refused", reason: "too_long" });
    expect(calls).toEqual([]);
  });

  // cites: REQ-032/AC-011
  it("shows the saved text after an edit", async () => {
    const { api, calls } = fakeApi();
    const outcome = await saveEdit(api, [A, B], "a", "tuna at most once a week");
    expect(calls).toEqual(["edit a"]);
    expect(outcome.kind).toBe("saved");
    if (outcome.kind === "saved") expect(outcome.items.map((m) => m.text)).toEqual(["tuna at most once a week", "second"]);
  });

  // cites: REQ-032/AC-011
  it("drops a memory the server no longer knows and keeps the rest", async () => {
    const { api } = fakeApi({ editMemory: async () => ({ kind: "not_found" }) });
    expect(await saveEdit(api, [A, B], "a", "x")).toEqual({ kind: "gone", items: [B] });
  });

  // cites: REQ-032/AC-012
  it("removes a deleted memory from the list", async () => {
    const { api, calls } = fakeApi();
    expect(await removeMemory(api, [A, B, C], "b")).toEqual({ kind: "removed", items: [A, C] });
    expect(calls).toEqual(["delete b"]);
  });

  // cites: REQ-032/AC-012
  it("keeps the list when a delete fails", async () => {
    const { api } = fakeApi({ deleteMemory: async () => ({ kind: "failed" }) });
    expect(await removeMemory(api, [A], "a")).toEqual({ kind: "failed" });
  });
});
