// IF-001@2.2.0 planning notes operations (REQ-023): getPlanningNotes and setPlanningNotes.
// Fetch and run id are injected. Types follow architecture/system/interfaces/IF-001/openapi-2.2.0.yaml.

import type { FetchLike } from "./api";

export interface PlanningNotes {
  text: string;
  updated_at: string | null;
}

export type GetNotesResult =
  | { kind: "ok"; notes: PlanningNotes }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export type SetNotesResult =
  | { kind: "ok"; notes: PlanningNotes }
  | { kind: "too_long"; code: "notes.too_long"; max: number; length: number }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string | null };

export interface PlanningNotesApi {
  getPlanningNotes(): Promise<GetNotesResult>;
  setPlanningNotes(text: string): Promise<SetNotesResult>;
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

function messageOf(body: unknown): string | null {
  if (isRecord(body) && typeof body.message === "string" && body.message !== "") return body.message;
  return null;
}

function parseNotes(raw: unknown): PlanningNotes | null {
  if (!isRecord(raw) || typeof raw.text !== "string") return null;
  const at = raw.updated_at;
  if (at !== null && typeof at !== "string") return null;
  return { text: raw.text, updated_at: at };
}

async function getResult(res: Response): Promise<GetNotesResult> {
  if (res.status === 401) return { kind: "unauthorized" };
  const body = await readBody(res);
  if (res.status === 200) {
    const notes = parseNotes(body);
    if (notes) return { kind: "ok", notes };
  }
  return { kind: "failed", message: messageOf(body) };
}

async function setResult(res: Response): Promise<SetNotesResult> {
  if (res.status === 401) return { kind: "unauthorized" };
  const body = await readBody(res);
  if (res.status === 200) {
    const notes = parseNotes(body);
    return notes ? { kind: "ok", notes } : { kind: "failed", message: null };
  }
  if (res.status === 400 && isRecord(body) && body.code === "notes.too_long") {
    if (typeof body.max === "number" && typeof body.length === "number") {
      return { kind: "too_long", code: "notes.too_long", max: body.max, length: body.length };
    }
  }
  return { kind: "failed", message: messageOf(body) };
}

export function createPlanningNotesApi(fetchFn: FetchLike, newRunId: () => string): PlanningNotesApi {
  return {
    async getPlanningNotes() {
      try {
        const res = await fetchFn("/planning-notes", { method: "GET", headers: { "X-Run-Id": newRunId() } });
        return await getResult(res);
      } catch {
        return { kind: "failed", message: null };
      }
    },

    async setPlanningNotes(text) {
      try {
        const res = await fetchFn("/planning-notes", {
          method: "PUT",
          headers: { "X-Run-Id": newRunId(), "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        return await setResult(res);
      } catch {
        return { kind: "failed", message: null };
      }
    },
  };
}
