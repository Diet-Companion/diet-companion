import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MAX_NOTES_CHARACTERS, type PlanningNotesStore } from "./planning-notes-store.js";

/** Dependencies of the planning notes routes (CMP-002, IF-001@2.2.0). */
export interface PlanningNotesRouteDeps {
  notes: PlanningNotesStore;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** The clock seam: updated_at comes from here (CMP-002 seam_clock). Default: the system clock. */
  clock?: () => Date;
}

function runIdOf(request: FastifyRequest): { run_id?: string } {
  const runId = request.headers["x-run-id"];
  return typeof runId === "string" ? { run_id: runId } : {};
}

function sendError(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).send({ code, message, ...runIdOf(request) });
}

async function requireOwner(deps: PlanningNotesRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

/** The body must be an object whose only field is a string text (IF-001@2.2.0 PlanningNotesInput). */
function readText(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "text") return null;
  const text = (body as Record<string, unknown>)["text"];
  return typeof text === "string" ? text : null;
}

export function registerPlanningNotesRoutes(app: FastifyInstance, deps: PlanningNotesRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());

  // IF-001@2.2.0 getPlanningNotes.
  app.get("/planning-notes", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    return reply.code(200).send(await deps.notes.read());
  });

  // IF-001@2.2.0 setPlanningNotes (REQ-023/AC-001 to AC-003). A refusal returns before the store is called,
  // so the saved notes stay as they were. The text is never trimmed. Length is counted in code points (A-088).
  app.put("/planning-notes", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const text = readText(request.body);
    if (text === null) {
      return sendError(request, reply, 400, "request.invalid", "The body must be {text} with text a string.");
    }
    const length = Array.from(text).length;
    if (length > MAX_NOTES_CHARACTERS) {
      return reply.code(400).send({
        code: "notes.too_long",
        message: "The notes are too long.",
        max: MAX_NOTES_CHARACTERS,
        length,
        ...runIdOf(request),
      });
    }
    return reply.code(200).send(await deps.notes.save(text, clock()));
  });
}
