import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MAX_MEMORY_TEXT, MEMORY_LIMIT, memoryTextLength, type MessageStore, type StoredMemory } from "./message-store.js";

/** Dependencies of the memory routes (CMP-002, IF-001@2.6.0 listMemories, editMemory, deleteMemory). */
export interface MemoryRouteDeps {
  messages: MessageStore;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** The clock seam (CMP-002 seam_clock). Default: the system clock. */
  clock?: () => Date;
}

function sendError(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  const runId = request.headers["x-run-id"];
  return reply.code(status).send({ code, message, ...(typeof runId === "string" ? { run_id: runId } : {}) });
}

async function ownerOnly(deps: MemoryRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

function present(memory: StoredMemory): { id: string; text: string; origin: string; created_at: string } {
  return { id: memory.id, text: memory.text, origin: memory.origin, created_at: memory.created_at.toISOString() };
}

/** The body must be an object whose only field is a non-blank string text (IF-001@2.6.0 MemoryUpdate). */
function readText(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "text") return null;
  const text = (body as Record<string, unknown>)["text"];
  return typeof text === "string" && text.trim() !== "" ? text : null;
}

export function registerMemoryRoutes(app: FastifyInstance, deps: MemoryRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());
  const unauthorized = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 401, "auth.required", "No valid Owner session.");
  const notFound = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
    sendError(request, reply, 404, "memory.not_found", "No memory has this id.");

  // listMemories: oldest first, as IF-001@2.6.0 approves (the page orders them itself).
  app.get("/assistant/memories", async (request, reply) => {
    if (!(await ownerOnly(deps, request))) return unauthorized(request, reply);
    const items = (await deps.messages.listMemories()).map(present);
    return reply.code(200).send({ items, count: items.length, limit: MEMORY_LIMIT });
  });

  // editMemory (REQ-032/AC-011): changes the text only. Planning notes are never touched.
  app.patch<{ Params: { id: string } }>("/assistant/memories/:id", async (request, reply) => {
    if (!(await ownerOnly(deps, request))) return unauthorized(request, reply);
    const text = readText(request.body);
    if (text === null) {
      return sendError(request, reply, 400, "request.invalid", "The body must be {text} with text a non-blank string.");
    }
    // R-036, IF-001@2.9.0 editMemory: over 500 code points is refused and the memory stays as it was.
    const length = memoryTextLength(text);
    if (length > MAX_MEMORY_TEXT) {
      const runId = request.headers["x-run-id"];
      return reply.code(400).send({
        code: "memory.too_long",
        message: "The memory text is too long.",
        max: MAX_MEMORY_TEXT,
        length,
        ...(typeof runId === "string" ? { run_id: runId } : {}),
      });
    }
    const changed = await deps.messages.editMemory(request.params.id, text, clock());
    if (!changed) return notFound(request, reply);
    return reply.code(200).send(present(changed));
  });

  // deleteMemory (REQ-032/AC-012).
  app.delete<{ Params: { id: string } }>("/assistant/memories/:id", async (request, reply) => {
    if (!(await ownerOnly(deps, request))) return unauthorized(request, reply);
    if (!(await deps.messages.removeMemory(request.params.id, clock()))) return notFound(request, reply);
    return reply.code(204).send();
  });
}
