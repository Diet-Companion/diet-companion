import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryPlanningNotesStore, type PlanningNotesStore } from "./planning-notes-store.js";

const NOW = new Date("2026-12-10T08:30:00.000Z");

// Made-up text outside ASCII: each emoji is 1 code point and 2 UTF-16 units, so the two lengths differ.
const longText = (codePoints: number): string => "\u{1F600}".repeat(Math.floor(codePoints / 2)) + "é".repeat(codePoints - Math.floor(codePoints / 2));

function setup(owner = true) {
  const notes = new InMemoryPlanningNotesStore();
  const saves: string[] = [];
  const original = notes.save.bind(notes);
  const counting: PlanningNotesStore = {
    read: () => notes.read(),
    save: (text, now) => {
      saves.push(text);
      return original(text, now);
    },
    reset: () => notes.reset(),
  };
  const app = buildApp({ planningNotesStore: counting, clock: () => NOW, isOwner: owner ? () => true : undefined });
  return { app, saves };
}

type App = ReturnType<typeof setup>["app"];

const put = (app: App, payload: unknown) => app.inject({ method: "PUT", url: "/planning-notes", payload: payload as object });
const get = (app: App) => app.inject({ method: "GET", url: "/planning-notes" });

describe("planning notes", () => {
  // cites: REQ-023/AC-001
  it("saves the exact text, spaces included, and reads it back", async () => {
    const { app } = setup();
    const text = "  I swim on Tuesdays and Thursdays in the evening \n";
    const saved = await put(app, { text });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ text, updated_at: NOW.toISOString() });
    const read = await get(app);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ text, updated_at: NOW.toISOString() });
  });

  // cites: REQ-023/AC-002
  it("replaces the earlier text with a second save", async () => {
    const { app } = setup();
    await put(app, { text: "creatine with the afternoon snack" });
    const second = await put(app, { text: "no more than two fish meals a week" });
    expect(second.json().text).toBe("no more than two fish meals a week");
    expect((await get(app)).json().text).toBe("no more than two fish meals a week");
  });

  // cites: REQ-023/AC-003
  it("saves exactly 5000 code points, counted apart from UTF-16 length, and reads them back whole", async () => {
    const { app } = setup();
    const text = longText(5000);
    expect(Array.from(text).length).toBe(5000);
    expect(text.length).toBeGreaterThan(5000);
    const saved = await put(app, { text });
    expect(saved.statusCode).toBe(200);
    expect((await get(app)).json().text).toBe(text);
  });

  // cites: REQ-023/AC-003
  it("refuses 5001 code points with notes.too_long, max and length, and keeps the old text", async () => {
    const { app, saves } = setup();
    await put(app, { text: "kept text" });
    const refused = await put(app, { text: longText(5001) });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: "notes.too_long", max: 5000, length: 5001 });
    expect(saves).toEqual(["kept text"]);
    expect((await get(app)).json().text).toBe("kept text");
  });

  // cites: REQ-023/AC-001
  it("answers empty text and null updated_at before any save, and an empty save clears the notes", async () => {
    const { app } = setup();
    expect((await get(app)).json()).toEqual({ text: "", updated_at: null });
    await put(app, { text: "some made-up note" });
    const cleared = await put(app, { text: "" });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().text).toBe("");
    expect((await get(app)).json().text).toBe("");
  });

  // cites: REQ-023/AC-001
  it("refuses a bad body with request.invalid and saves nothing", async () => {
    const { app, saves } = setup();
    for (const payload of [{}, { text: 5 }, { text: null }, { text: "a", extra: 1 }, ["a"]]) {
      const res = await put(app, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("request.invalid");
    }
    expect(saves).toEqual([]);
  });

  // cites: REQ-023/AC-001
  it("answers 401 auth.required on both operations without a session", async () => {
    const { app, saves } = setup(false);
    const read = await get(app);
    expect(read.statusCode).toBe(401);
    expect(read.json().code).toBe("auth.required");
    const write = await put(app, { text: "a made-up note" });
    expect(write.statusCode).toBe(401);
    expect(saves).toEqual([]);
  });

  // cites: REQ-023/AC-001
  it("removes the saved notes on a test reset", async () => {
    const notes = new InMemoryPlanningNotesStore();
    await notes.save("a made-up note", NOW);
    await notes.reset();
    expect(await notes.read()).toEqual({ text: "", updated_at: null });
  });
});
