// IF-001@2.3.0 assistant operations (REQ-033): sendAssistantMessage, listAssistantConversations, getAssistantConversation.
// Fetch and run id are injected. Types follow architecture/system/interfaces/IF-001/openapi-2.3.0.yaml.
// Only the fields the screens show are read; spend_warning, screen_ref and the entry IDs are ignored for now.
// Nothing here logs: message text never leaves the call.

import type { FetchLike } from "./api";

export type FailureReason =
  | "assistant.timeout"
  | "assistant.unavailable"
  | "assistant.unusable"
  | "assistant.save_failed"
  | "limit_reached"
  | "assistant.photo_invalid"
  | "failed";

const SEND_FAILURES: readonly string[] = [
  "assistant.timeout",
  "assistant.unavailable",
  "assistant.unusable",
  "assistant.save_failed",
];

export interface AssistantReply {
  outcome: string;
  text: string;
  date: string;
}

export interface AssistantMessage {
  id: string;
  role: "owner" | "assistant";
  text: string;
  outcome: string | null;
  /** True for an Owner message sent with a label photo; absent for older messages (IF-001@2.8.0, ADR-055/C-004). */
  had_photo?: boolean;
}

export interface ConversationItem {
  date: string;
  message_count: number;
}

export interface Conversation {
  date: string;
  messages: AssistantMessage[];
}

export type SendResult =
  | { kind: "ok"; reply: AssistantReply }
  | { kind: "failed"; reason: FailureReason }
  | { kind: "unauthorized" };

export type ListResult =
  | { kind: "ok"; items: ConversationItem[] }
  | { kind: "unauthorized" }
  | { kind: "failed" };

export type GetResult =
  | { kind: "ok"; conversation: Conversation }
  | { kind: "not_found" }
  | { kind: "unauthorized" }
  | { kind: "failed" };

export interface AssistantApi {
  /** With a photo the body is multipart/form-data with a `text` part and one `photo` part (IF-001@2.8.0, ADR-054/C-001). */
  sendMessage(text: string, photo?: Blob): Promise<SendResult>;
  listConversations(): Promise<ListResult>;
  getConversation(date: string): Promise<GetResult>;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function parseReply(raw: unknown): AssistantReply | null {
  if (!isRecord(raw)) return null;
  const { outcome, text, date } = raw;
  if (typeof outcome !== "string" || typeof text !== "string" || typeof date !== "string") return null;
  return { outcome, text, date };
}

function parseMessage(raw: unknown): AssistantMessage | null {
  if (!isRecord(raw)) return null;
  const { id, role, text, outcome } = raw;
  if (typeof id !== "string" || typeof text !== "string") return null;
  if (role !== "owner" && role !== "assistant") return null;
  if (outcome !== null && outcome !== undefined && typeof outcome !== "string") return null;
  const message: AssistantMessage = { id, role, text, outcome: typeof outcome === "string" ? outcome : null };
  if (raw.had_photo === true) message.had_photo = true;
  return message;
}

function parseConversation(raw: unknown): Conversation | null {
  if (!isRecord(raw) || typeof raw.date !== "string" || !Array.isArray(raw.messages)) return null;
  const messages: AssistantMessage[] = [];
  for (const m of raw.messages) {
    const parsed = parseMessage(m);
    if (!parsed) return null;
    messages.push(parsed);
  }
  return { date: raw.date, messages };
}

function parseItems(raw: unknown): ConversationItem[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  const items: ConversationItem[] = [];
  for (const i of raw.items) {
    if (!isRecord(i) || typeof i.date !== "string" || typeof i.message_count !== "number") return null;
    items.push({ date: i.date, message_count: i.message_count });
  }
  return items;
}

function reasonOf(body: unknown): FailureReason {
  if (isRecord(body) && typeof body.failure_reason === "string" && SEND_FAILURES.includes(body.failure_reason)) {
    return body.failure_reason as FailureReason;
  }
  return "failed";
}

async function sendResult(res: Response): Promise<SendResult> {
  if (res.status === 401) return { kind: "unauthorized" };
  if (res.status === 429) return { kind: "failed", reason: "limit_reached" };
  const body = await readBody(res);
  if (res.status === 200) {
    const reply = parseReply(body);
    return reply ? { kind: "ok", reply } : { kind: "failed", reason: "failed" };
  }
  // The server refused a photo the app accepted (IF-001@2.8.0, ADR-054/C-002).
  if (res.status === 400 && isRecord(body) && body.code === "assistant.photo_invalid") {
    return { kind: "failed", reason: "assistant.photo_invalid" };
  }
  if (res.status === 502) return { kind: "failed", reason: reasonOf(body) };
  return { kind: "failed", reason: "failed" };
}

export function createAssistantApi(fetchFn: FetchLike, newRunId: () => string): AssistantApi {
  return {
    async sendMessage(text, photo) {
      try {
        let res: Response;
        if (photo) {
          // No Content-Type header: the browser sets the multipart boundary itself.
          const form = new FormData();
          form.append("text", text);
          form.append("photo", photo);
          res = await fetchFn("/assistant/messages", {
            method: "POST",
            headers: { "X-Run-Id": newRunId() },
            body: form,
          });
        } else {
          res = await fetchFn("/assistant/messages", {
            method: "POST",
            headers: { "X-Run-Id": newRunId(), "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          });
        }
        return await sendResult(res);
      } catch {
        return { kind: "failed", reason: "failed" };
      }
    },

    async listConversations() {
      try {
        const res = await fetchFn("/assistant/conversations", { method: "GET", headers: { "X-Run-Id": newRunId() } });
        if (res.status === 401) return { kind: "unauthorized" };
        const items = res.status === 200 ? parseItems(await readBody(res)) : null;
        return items ? { kind: "ok", items } : { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
    },

    async getConversation(date) {
      try {
        const res = await fetchFn(`/assistant/conversations/${encodeURIComponent(date)}`, {
          method: "GET",
          headers: { "X-Run-Id": newRunId() },
        });
        if (res.status === 401) return { kind: "unauthorized" };
        if (res.status === 404) return { kind: "not_found" };
        const conversation = res.status === 200 ? parseConversation(await readBody(res)) : null;
        return conversation ? { kind: "ok", conversation } : { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
    },
  };
}
