import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createMemoriesApi } from "./memoriesApi";

function fake(status: number, body?: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  };
  return { api: createMemoriesApi(fn, () => "run-1"), calls };
}

const MEMORY = { id: "m-1", text: "tuna at most once a week", origin: "stated", created_at: "2026-12-01T09:00:00.000Z" };

describe("memories api", () => {
  // cites: IF-001@2.6.0#listMemories, REQ-032/AC-010
  it("reads the memories as returned", async () => {
    const { api, calls } = fake(200, { items: [MEMORY], count: 1, limit: 100 });
    expect(await api.listMemories()).toEqual({ kind: "ok", items: [MEMORY] });
    expect(calls[0]?.url).toBe("/assistant/memories");
    expect(calls[0]?.init?.method).toBe("GET");
  });

  // cites: IF-001@2.6.0#listMemories
  it("answers unauthorized on 401", async () => {
    expect(await fake(401, { code: "auth.required" }).api.listMemories()).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.6.0#editMemory, REQ-032/AC-011
  it("patches only the text", async () => {
    const { api, calls } = fake(200, MEMORY);
    expect(await api.editMemory("m-1", "tuna at most once a week")).toEqual({ kind: "ok", memory: MEMORY });
    expect(calls[0]?.url).toBe("/assistant/memories/m-1");
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ text: "tuna at most once a week" }));
  });

  // cites: IF-001@2.6.0#editMemory
  it("answers not_found on 404 when editing", async () => {
    expect(await fake(404, { code: "memory.not_found" }).api.editMemory("x", "y")).toEqual({ kind: "not_found" });
  });

  // cites: IF-001@2.6.0#deleteMemory, REQ-032/AC-012
  it("deletes by id and accepts 204", async () => {
    const { api, calls } = fake(204);
    expect(await api.deleteMemory("m-1")).toEqual({ kind: "ok" });
    expect(calls[0]?.url).toBe("/assistant/memories/m-1");
    expect(calls[0]?.init?.method).toBe("DELETE");
  });

  // cites: IF-001@2.6.0#deleteMemory
  it("answers failed on a server error", async () => {
    expect(await fake(500, {}).api.deleteMemory("m-1")).toEqual({ kind: "failed" });
  });
});
