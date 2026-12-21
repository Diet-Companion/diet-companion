// Memory page logic (REQ-032/AC-010 to AC-012): order, the edit limit and the calls.

import type { Memory, MemoriesApi } from "./memoriesApi";

/** The longest memory text: the limit the assistant uses when it saves one (operator decision 2 on #542, A-129). */
export const MEMORY_MAX = 500;

/**
 * Newest first by created_at, the date the memory was saved. An edit never moves a memory (operator decision 3).
 * listMemories answers oldest first (IF-001@2.6.0), so the page orders them itself (operator decision 1). Equal
 * dates keep the later-listed one first.
 */
export function newestFirst(items: readonly Memory[]): Memory[] {
  return items
    .map((memory, index) => ({ memory, index, time: Date.parse(memory.created_at) }))
    .sort((a, b) => b.time - a.time || b.index - a.index)
    .map((entry) => entry.memory);
}

export type EditCheck = "ok" | "blank" | "too_long";

/** A blank text is refused by the server too (MemoryUpdate); a longer one than MEMORY_MAX is never sent. */
export function checkEdit(text: string): EditCheck {
  if (text.trim() === "") return "blank";
  // Counted in Unicode code points, as IF-001@2.9.0 and R-036 set it.
  if (Array.from(text).length > MEMORY_MAX) return "too_long";
  return "ok";
}

export type SaveEditOutcome =
  | { kind: "saved"; items: Memory[] }
  | { kind: "refused"; reason: "blank" | "too_long" }
  | { kind: "gone"; items: Memory[] }
  | { kind: "unauthorized" }
  | { kind: "failed" };

/** Saves an edited text, without calling the server when the text is refused here. Returns the list as shown after. */
export async function saveEdit(
  api: MemoriesApi,
  items: readonly Memory[],
  id: string,
  text: string,
): Promise<SaveEditOutcome> {
  const check = checkEdit(text);
  if (check !== "ok") return { kind: "refused", reason: check };
  const result = await api.editMemory(id, text);
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "failed") return { kind: "failed" };
  if (result.kind === "too_long") return { kind: "refused", reason: "too_long" };
  if (result.kind === "not_found") return { kind: "gone", items: items.filter((m) => m.id !== id) };
  return { kind: "saved", items: items.map((m) => (m.id === id ? result.memory : m)) };
}

export type RemoveOutcome = { kind: "removed"; items: Memory[] } | { kind: "unauthorized" } | { kind: "failed" };

export async function removeMemory(api: MemoriesApi, items: readonly Memory[], id: string): Promise<RemoveOutcome> {
  const result = await api.deleteMemory(id);
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "failed") return { kind: "failed" };
  return { kind: "removed", items: items.filter((m) => m.id !== id) };
}
