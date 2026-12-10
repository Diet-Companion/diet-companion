import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api";
import { createPlanningNotesApi } from "./planningNotesApi";

function fake(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { api: createPlanningNotesApi(fn, () => "run-1"), calls };
}

const NOTES = { text: "I swim on Tuesdays and Thursdays in the evening", updated_at: "2026-12-10T08:00:00Z" };

describe("planning notes api", () => {
  // cites: IF-001@2.2.0#getPlanningNotes, REQ-023/AC-001
  it("reads the saved notes exactly as returned", async () => {
    const { api, calls } = fake(200, NOTES);
    const result = await api.getPlanningNotes();
    expect(calls[0]?.url).toBe("/planning-notes");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(result).toEqual({ kind: "ok", notes: NOTES });
  });

  // cites: IF-001@2.2.0#getPlanningNotes
  it("reads empty notes with a null updated_at", async () => {
    const { api } = fake(200, { text: "", updated_at: null });
    expect(await api.getPlanningNotes()).toEqual({ kind: "ok", notes: { text: "", updated_at: null } });
  });

  // cites: IF-001@2.2.0#getPlanningNotes
  it("answers unauthorized on 401 when reading", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.getPlanningNotes()).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.2.0#setPlanningNotes, REQ-023/AC-001
  it("puts the whole text untrimmed", async () => {
    const { api, calls } = fake(200, NOTES);
    const sent = "  I swim on Tuesdays and Thursdays in the evening \n";
    const result = await api.setPlanningNotes(sent);
    expect(calls[0]?.url).toBe("/planning-notes");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ text: sent });
    expect(result).toEqual({ kind: "ok", notes: NOTES });
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("maps notes.too_long with max and length", async () => {
    const { api } = fake(400, { code: "notes.too_long", message: "x", max: 5000, length: 5001 });
    expect(await api.setPlanningNotes("x")).toEqual({
      kind: "too_long",
      code: "notes.too_long",
      max: 5000,
      length: 5001,
    });
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("answers failed for another 400", async () => {
    const { api } = fake(400, { code: "request.invalid", message: "bad" });
    expect(await api.setPlanningNotes("x")).toEqual({ kind: "failed", message: "bad" });
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("answers unauthorized on 401 when saving", async () => {
    const { api } = fake(401, { code: "auth.required", message: "x" });
    expect(await api.setPlanningNotes("x")).toEqual({ kind: "unauthorized" });
  });

  // cites: IF-001@2.2.0#setPlanningNotes
  it("answers failed when the request throws", async () => {
    const api = createPlanningNotesApi(async () => {
      throw new Error("offline");
    }, () => "run-1");
    expect(await api.setPlanningNotes("x")).toEqual({ kind: "failed", message: null });
    expect(await api.getPlanningNotes()).toEqual({ kind: "failed", message: null });
  });
});
