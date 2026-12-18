import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { InMemoryPlanningNotesStore } from "../planning-notes-store.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";

const NOW = new Date("2026-12-12T10:00:00.000Z");
// Made-up memories, saved on 2026-12-01, 2026-12-05 and 2026-12-09.
const SAVED = [new Date("2026-12-01T09:00:00.000Z"), new Date("2026-12-05T09:00:00.000Z"), new Date("2026-12-09T09:00:00.000Z")];

function setup(owner = true) {
  let k = 0;
  const plans = new InMemoryPlanStore(() => `e-${++k}`);
  const messages = new InMemoryMessageStore(plans, undefined, () => `m-${++k}`);
  const notes = new InMemoryPlanningNotesStore();
  const app = buildApp({
    planStore: plans,
    messageStore: messages,
    planningNotesStore: notes,
    clock: () => NOW,
    isOwner: owner ? () => true : undefined,
  });
  return { app, messages, notes };
}

describe("memory routes", () => {
  // cites: REQ-032/AC-010, IF-001@2.6.0#listMemories
  it("lists the memories oldest first with count and limit, so the page can order them newest first", async () => {
    const { app, messages } = setup();
    messages.seedMemory("first", SAVED[0]!);
    messages.seedMemory("second", SAVED[1]!);
    messages.seedMemory("third", SAVED[2]!);
    const res = await app.inject({ method: "GET", url: "/assistant/memories" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.map((m: { created_at: string }) => m.created_at)).toEqual(SAVED.map((d) => d.toISOString()));
    expect(body.count).toBe(3);
    expect(body.limit).toBe(100);
  });

  // cites: REQ-032/AC-011, IF-001@2.6.0#editMemory
  it("changes the text, keeps created_at and leaves the planning notes unchanged", async () => {
    const { app, messages, notes } = setup();
    await notes.save("I swim on Tuesdays", NOW);
    const memory = messages.seedMemory("tuna at most twice a week", SAVED[0]!);
    const res = await app.inject({
      method: "PATCH",
      url: `/assistant/memories/${memory.id}`,
      payload: { text: "tuna at most once a week" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: memory.id, text: "tuna at most once a week", created_at: SAVED[0]!.toISOString() });
    const list = await app.inject({ method: "GET", url: "/assistant/memories" });
    expect(list.json().items.map((m: { text: string }) => m.text)).toEqual(["tuna at most once a week"]);
    expect((await notes.read()).text).toBe("I swim on Tuesdays");
  });

  // cites: REQ-032/AC-011, IF-001@2.6.0#editMemory
  it("refuses a blank or malformed text with request.invalid and changes nothing", async () => {
    const { app, messages } = setup();
    const memory = messages.seedMemory("keep me", SAVED[0]!);
    for (const payload of [{ text: "   " }, { text: "" }, {}, { text: "x", extra: 1 }, { text: 5 }]) {
      const res = await app.inject({ method: "PATCH", url: `/assistant/memories/${memory.id}`, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect((await messages.listMemories()).map((m) => m.text)).toEqual(["keep me"]);
  });

  // cites: REQ-032/AC-012, IF-001@2.6.0#deleteMemory
  it("deletes a memory so it is no longer listed", async () => {
    const { app, messages } = setup();
    const memory = messages.seedMemory("tuna at most twice a week", SAVED[0]!);
    const res = await app.inject({ method: "DELETE", url: `/assistant/memories/${memory.id}` });
    expect(res.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/assistant/memories" })).json().items).toEqual([]);
    expect(await messages.listMemories()).toEqual([]);
  });

  // cites: IF-001@2.6.0#editMemory, IF-001@2.6.0#deleteMemory
  it("answers memory.not_found for an unknown id", async () => {
    const { app } = setup();
    const edit = await app.inject({ method: "PATCH", url: "/assistant/memories/nope", payload: { text: "x" } });
    expect(edit.statusCode).toBe(404);
    expect(edit.json().code).toBe("memory.not_found");
    const del = await app.inject({ method: "DELETE", url: "/assistant/memories/nope" });
    expect(del.statusCode).toBe(404);
    expect(del.json().code).toBe("memory.not_found");
  });

  // cites: IF-001@2.6.0#listMemories
  it("answers auth.required without an Owner session", async () => {
    const { app } = setup(false);
    for (const [method, url] of [
      ["GET", "/assistant/memories"],
      ["PATCH", "/assistant/memories/m-1"],
      ["DELETE", "/assistant/memories/m-1"],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === "PATCH" ? { text: "x" } : undefined });
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("auth.required");
    }
  });
});
