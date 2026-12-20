// Pure state for the assistant chat screen and its history view (REQ-033). No fetch, no clock, no logging.
// Today comes from getTargetRanges as_of (ADR-016/C-003), the way openLog does it; the device clock is never read.

import type { AssistantApi, AssistantMessage, ConversationItem, FailureReason } from "./assistantApi";
import type { TargetsApi } from "./targetsApi";

export const NOT_SENT_TEXT = "Your message was not sent. Nothing was saved. Your text and photo are kept: try again.";

/** The photo limit of the label route (ADR-054/C-002). */
export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

export type PhotoProblem = "too_large" | "bad_type";

function startsWith(bytes: Uint8Array, at: number, sig: number[]): boolean {
  return sig.every((b, i) => bytes[at + i] === b);
}

/** The accepted image type, decided from the file content and never from its name or declared type. */
export function isAcceptedImage(head: Uint8Array): boolean {
  const ascii = (at: number, s: string) => startsWith(head, at, [...s].map((c) => c.charCodeAt(0)));
  if (startsWith(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true; // png
  if (startsWith(head, 0, [0xff, 0xd8, 0xff])) return true; // jpeg
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return true; // gif
  return ascii(0, "RIFF") && ascii(8, "WEBP"); // webp
}

/**
 * Checks a chosen photo before it is added (REQ-031/AC-022, AC-023). A file of a type that is not accepted is
 * reported as that, also when it is too large too. Returns null when the photo may be added.
 */
export async function checkPhoto(file: Blob): Promise<PhotoProblem | null> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (!isAcceptedImage(head)) return "bad_type";
  if (file.size > MAX_PHOTO_BYTES) return "too_large";
  return null;
}

/** A refused photo is not added; the typed text and any earlier photo stay (REQ-031/AC-022, AC-023). */
export function refusePhoto(state: ChatState, problem: PhotoProblem): ChatState {
  return { ...state, photoProblem: problem, photoRefused: false };
}

export interface ChatDeps {
  assistant: Pick<AssistantApi, "getConversation" | "sendMessage" | "listConversations">;
  targets: Pick<TargetsApi, "getTargetRanges">;
}

export interface ChatState {
  /** The day of the conversation on screen. */
  date: string;
  messages: AssistantMessage[];
  text: string;
  pending: boolean;
  error: FailureReason | null;
  /** Counts the ids given to messages added on this screen. */
  localCount: number;
  /** The one label photo added to the message being typed (REQ-031/AC-018). Absent means none. */
  photo?: File | null;
  /** Set when a second photo was refused: a message holds one photo (REQ-031/AC-019). */
  photoRefused?: boolean;
  /** Set when a send was tried with a photo and blank text: the screen asks for text (REQ-031/AC-025). */
  needsText?: boolean;
  /** Set when the screen refused a chosen photo (REQ-031/AC-022, AC-023). */
  photoProblem?: PhotoProblem | null;
}

export type ChatOpened = { kind: "ok"; chat: ChatState } | { kind: "unauthorized" } | { kind: "failed" };

export type ChatNext = { kind: "state"; state: ChatState } | { kind: "unauthorized" };

/** Reads today from the server, then that day's conversation. A day with none is an empty conversation, not an error. */
export async function openChat(deps: ChatDeps): Promise<ChatOpened> {
  const ranges = await deps.targets.getTargetRanges();
  if (ranges.kind === "unauthorized") return { kind: "unauthorized" };
  if (ranges.kind !== "ok") return { kind: "failed" };
  const date = ranges.ranges.as_of;
  const read = await deps.assistant.getConversation(date);
  if (read.kind === "unauthorized") return { kind: "unauthorized" };
  if (read.kind === "failed") return { kind: "failed" };
  const messages = read.kind === "ok" ? read.conversation.messages : [];
  return { kind: "ok", chat: { date, messages, text: "", pending: false, error: null, localCount: 0 } };
}

export function typeText(state: ChatState, text: string): ChatState {
  return { ...state, text, needsText: false };
}

/** Adds a photo to the message. A second one is refused and the first stays (REQ-031/AC-019). */
export function addPhoto(state: ChatState, file: File): ChatState {
  if (state.photo) return { ...state, photoRefused: true, photoProblem: null };
  return { ...state, photo: file, photoRefused: false, photoProblem: null };
}

/** Takes the photo off the unsent message; the typed text stays as it was (REQ-031/AC-027). */
export function removePhoto(state: ChatState): ChatState {
  if (state.pending) return state;
  return { ...state, photo: null, photoRefused: false, photoProblem: null, needsText: false };
}

/**
 * A photo with blank text is not sent: the screen asks for text and nothing is sent or saved (REQ-031/AC-025).
 * Returns the state to show, or null when the message may go out.
 */
export function checkBeforeSend(state: ChatState): ChatState | null {
  if (state.pending) return state;
  if (isBlank(state.text)) return state.photo ? { ...state, needsText: true } : state;
  return null;
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

/** A blank text is never sent, and nothing is sent while an answer is awaited. */
export function canSend(state: ChatState): boolean {
  return !state.pending && !isBlank(state.text);
}

/** Sends the typed text. The caller marks the state pending first; this clears it. */
export async function sendMessage(api: Pick<AssistantApi, "sendMessage">, state: ChatState): Promise<ChatNext> {
  if (isBlank(state.text)) return { kind: "state", state: { ...state, pending: false } };
  const sent = state.text;
  const result = state.photo ? await api.sendMessage(sent, state.photo) : await api.sendMessage(sent);
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "failed") {
    // A failure adds no message and keeps the typed text.
    return { kind: "state", state: { ...state, pending: false, error: result.reason } };
  }
  const n = state.localCount;
  const owner: AssistantMessage = { id: `local-${n}`, role: "owner", text: sent, outcome: null };
  if (state.photo) owner.had_photo = true;
  const reply: AssistantMessage = {
    id: `local-${n + 1}`,
    role: "assistant",
    text: result.reply.text,
    outcome: result.reply.outcome,
  };
  // A reply of another day starts that day's conversation on screen (REQ-033/AC-025).
  const base = result.reply.date === state.date ? state.messages : [];
  return {
    kind: "state",
    state: {
      date: result.reply.date,
      messages: [...base, owner, reply],
      text: "",
      pending: false,
      error: null,
      localCount: n + 2,
      photo: null,
      photoRefused: false,
      needsText: false,
    },
  };
}

export interface OpenedConversation {
  date: string;
  messages: AssistantMessage[];
}

export interface HistoryState {
  /** Newest first. */
  items: ConversationItem[];
  opened: OpenedConversation | null;
  failed: boolean;
}

export type HistoryNext = { kind: "state"; state: HistoryState } | { kind: "unauthorized" };

/** Reads the list of days. An empty list is a normal state, not an error. */
export async function openHistory(api: Pick<AssistantApi, "listConversations">): Promise<HistoryNext> {
  const read = await api.listConversations();
  if (read.kind === "unauthorized") return { kind: "unauthorized" };
  if (read.kind !== "ok") return { kind: "state", state: { items: [], opened: null, failed: true } };
  const items = [...read.items].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { kind: "state", state: { items, opened: null, failed: false } };
}

/** Loads one day read-only. A 404 shows it empty. */
export async function openHistoryItem(
  api: Pick<AssistantApi, "getConversation">,
  state: HistoryState,
  date: string,
): Promise<HistoryNext> {
  const read = await api.getConversation(date);
  if (read.kind === "unauthorized") return { kind: "unauthorized" };
  if (read.kind === "ok") {
    return { kind: "state", state: { ...state, failed: false, opened: { date, messages: read.conversation.messages } } };
  }
  if (read.kind === "not_found") {
    return { kind: "state", state: { ...state, failed: false, opened: { date, messages: [] } } };
  }
  return { kind: "state", state: { ...state, failed: true } };
}
