// IF-001@2.6.0 memory operations (REQ-032): listMemories, editMemory and deleteMemory.
// Fetch and run id are injected. Types follow architecture/system/interfaces/IF-001/openapi-2.6.0.yaml.

import type { FetchLike } from "./api";

export interface Memory {
  id: string;
  text: string;
  origin: "stated" | "noticed";
  created_at: string;
}

export type ListMemoriesResult =
  | { kind: "ok"; items: Memory[] }
  | { kind: "unauthorized" }
  | { kind: "failed" };

export type EditMemoryResult =
  | { kind: "ok"; memory: Memory }
  | { kind: "not_found" }
  | { kind: "too_long" }
  | { kind: "unauthorized" }
  | { kind: "failed" };

export type DeleteMemoryResult = { kind: "ok" } | { kind: "not_found" } | { kind: "unauthorized" } | { kind: "failed" };

export interface MemoriesApi {
  listMemories(): Promise<ListMemoriesResult>;
  editMemory(id: string, text: string): Promise<EditMemoryResult>;
  deleteMemory(id: string): Promise<DeleteMemoryResult>;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function parseMemory(raw: unknown): Memory | null {
  if (!isRecord(raw)) return null;
  const { id, text, origin, created_at } = raw;
  if (typeof id !== "string" || typeof text !== "string" || typeof created_at !== "string") return null;
  if (origin !== "stated" && origin !== "noticed") return null;
  return { id, text, origin, created_at };
}

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

const enc = encodeURIComponent;

export function createMemoriesApi(fetchFn: FetchLike, newRunId: () => string): MemoriesApi {
  return {
    async listMemories() {
      try {
        const res = await fetchFn("/assistant/memories", { method: "GET", headers: { "X-Run-Id": newRunId() } });
        if (res.status === 401) return { kind: "unauthorized" };
        const body = await readBody(res);
        if (res.status === 200 && isRecord(body) && Array.isArray(body.items)) {
          const items = body.items.map(parseMemory);
          if (items.every((m): m is Memory => m !== null)) return { kind: "ok", items };
        }
        return { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
    },

    async editMemory(id, text) {
      try {
        const res = await fetchFn(`/assistant/memories/${enc(id)}`, {
          method: "PATCH",
          headers: { "X-Run-Id": newRunId(), "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        if (res.status === 401) return { kind: "unauthorized" };
        if (res.status === 404) return { kind: "not_found" };
        if (res.status === 400) {
          const body = await readBody(res);
          if (isRecord(body) && body["code"] === "memory.too_long") return { kind: "too_long" };
          return { kind: "failed" };
        }
        const memory = res.status === 200 ? parseMemory(await readBody(res)) : null;
        return memory ? { kind: "ok", memory } : { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
    },

    async deleteMemory(id) {
      try {
        const res = await fetchFn(`/assistant/memories/${enc(id)}`, {
          method: "DELETE",
          headers: { "X-Run-Id": newRunId() },
        });
        if (res.status === 204) return { kind: "ok" };
        if (res.status === 401) return { kind: "unauthorized" };
        if (res.status === 404) return { kind: "not_found" };
        return { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
    },
  };
}
