// Planning notes page logic (REQ-023). The cap is counted in Unicode code points (A-088), never in UTF-16 units.

import type { PlanningNotesApi } from "./planningNotesApi";

export const NOTES_MAX = 5000;
export const TOO_LONG_CODE = "notes.too_long";
// Client-side code for a save that failed for any other reason.
export const SAVE_FAILED_CODE = "save_failed";

export interface NotesError {
  code: string;
  max?: number;
  length?: number;
}

export interface NotesState {
  text: string;
  saved: boolean;
  error: NotesError | null;
}

/** The length of the text in Unicode code points. */
export function lengthOf(text: string): number {
  return Array.from(text).length;
}

/**
 * The text after an edit, cut to NOTES_MAX code points. Within the cap the edit is kept as typed.
 * Over the cap, only the inserted part is cut, so text after the caret is kept.
 */
export function limitTyped(prev: string, next: string): string {
  const n = Array.from(next);
  if (n.length <= NOTES_MAX) return next;
  const p = Array.from(prev);
  let pre = 0;
  while (pre < p.length && pre < n.length && p[pre] === n[pre]) pre++;
  let suf = 0;
  while (suf < p.length - pre && suf < n.length - pre && p[p.length - 1 - suf] === n[n.length - 1 - suf]) suf++;
  const inserted = n.slice(pre, n.length - suf);
  const kept = n.length - inserted.length;
  if (kept > NOTES_MAX) return n.slice(0, NOTES_MAX).join("");
  const room = NOTES_MAX - kept;
  return [...n.slice(0, pre), ...inserted.slice(0, room), ...n.slice(n.length - suf)].join("");
}

export function stateFromNotes(text: string): NotesState {
  return { text, saved: false, error: null };
}

/** The text changed by the Owner. A change that the cap rejects leaves the state as it was. */
export function typeText(state: NotesState, next: string): NotesState {
  const text = limitTyped(state.text, next);
  if (text === state.text) return state;
  return { text, saved: false, error: null };
}

export function errorText(error: NotesError): string {
  if (error.code === TOO_LONG_CODE) {
    return `The notes are longer than ${error.max ?? NOTES_MAX} characters. Nothing was saved.`;
  }
  return "The notes could not be saved. Try again.";
}

export type LoadOutcome = { kind: "ok"; state: NotesState } | { kind: "unauthorized" } | { kind: "failed" };

export async function loadNotes(api: PlanningNotesApi): Promise<LoadOutcome> {
  const result = await api.getPlanningNotes();
  if (result.kind === "ok") return { kind: "ok", state: stateFromNotes(result.notes.text) };
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  return { kind: "failed" };
}

export type SaveOutcome = { kind: "unauthorized" } | { kind: "done"; state: NotesState };

/** Sends the whole text, never trimmed. A refusal keeps the typed text; a success shows the text returned. */
export async function saveNotes(api: PlanningNotesApi, state: NotesState): Promise<SaveOutcome> {
  const result = await api.setPlanningNotes(state.text);
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "ok") return { kind: "done", state: { text: result.notes.text, saved: true, error: null } };
  if (result.kind === "too_long") {
    return {
      kind: "done",
      state: { text: state.text, saved: false, error: { code: result.code, max: result.max, length: result.length } },
    };
  }
  return { kind: "done", state: { text: state.text, saved: false, error: { code: SAVE_FAILED_CODE } } };
}
