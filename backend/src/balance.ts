import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isBalanceNutrient, type BalanceStore, type ShareSet } from "./balance-store.js";
import { MEALS } from "./plan-store.js";

/** Dependencies of the daily balance routes (CMP-002, IF-001@2.1.0). */
export interface BalanceRouteDeps {
  balance: BalanceStore;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: (request: FastifyRequest) => boolean | Promise<boolean>;
}

type Meal = (typeof MEALS)[number];

export type BalanceCheck =
  | { ok: true; shares: ShareSet }
  | { ok: false; status: 400; code: "balance.share_invalid"; message: string; invalid: Meal[] }
  | { ok: false; status: 400; code: "balance.sum_not_100"; message: string; sum: number }
  | { ok: false; status: 422; code: "balance.shares_missing"; message: string; missing: Meal[] };

/**
 * REQ-018/AC-011, A-007, IF-001@2.1.0 setDailyBalance: all five shares present, each a whole number
 * from 0 to 100, and the sum 100. A missing or null share is checked first, then the range, then the sum.
 */
export function checkBalanceInput(body: unknown): BalanceCheck {
  const root = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const source =
    typeof root["shares"] === "object" && root["shares"] !== null ? (root["shares"] as Record<string, unknown>) : {};
  const missing = MEALS.filter((meal) => source[meal] === undefined || source[meal] === null);
  if (missing.length > 0) {
    return { ok: false, status: 422, code: "balance.shares_missing", message: "Every meal needs a share.", missing };
  }
  const invalid = MEALS.filter((meal) => {
    const value = source[meal];
    return typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100;
  });
  if (invalid.length > 0) {
    return {
      ok: false,
      status: 400,
      code: "balance.share_invalid",
      message: "A share must be a whole number from 0 to 100.",
      invalid,
    };
  }
  const shares = {} as ShareSet;
  let sum = 0;
  for (const meal of MEALS) {
    const value = source[meal] as number;
    shares[meal] = value;
    sum += value;
  }
  if (sum !== 100) {
    return { ok: false, status: 400, code: "balance.sum_not_100", message: "The shares must sum to 100.", sum };
  }
  return { ok: true, shares };
}

function sendError(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  const runId = request.headers["x-run-id"];
  return reply.code(status).send({ code, message, ...(typeof runId === "string" ? { run_id: runId } : {}) });
}

async function requireOwner(deps: BalanceRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

export function registerBalanceRoutes(app: FastifyInstance, deps: BalanceRouteDeps): void {
  // IF-001@2.1.0 getDailyBalance.
  app.get("/shopping/balance", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    return reply.code(200).send(await deps.balance.read());
  });

  // IF-001@2.1.0 setDailyBalance: one nutrient per request. A refusal returns before the store is called, so
  // nothing is saved (ADR-027/C-007). The journal is never read or changed (A-005, REQ-018/AC-033).
  app.put("/shopping/balance/:nutrient", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const nutrient = (request.params as { nutrient: string }).nutrient;
    if (!isBalanceNutrient(nutrient)) {
      return sendError(request, reply, 404, "balance.nutrient_unknown", "Only calories, protein and fat have a balance.");
    }
    const checked = checkBalanceInput(request.body);
    if (!checked.ok) {
      const runId = request.headers["x-run-id"];
      const { ok: _ok, status, ...body } = checked;
      return reply.code(status).send({ ...body, ...(typeof runId === "string" ? { run_id: runId } : {}) });
    }
    return reply.code(200).send(await deps.balance.save(nutrient, checked.shares));
  });
}
