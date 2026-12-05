import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LookupValues, ProductLookupProvider } from "@diet-companion/label-reader";
import {
  DuplicateProductError,
  toProductResponse,
  type NewProduct,
  type ProductRouteDeps,
  type ProductStore,
} from "./products.js";

/** The shop of every product added by lookup (IF-001@1.7.0 LookupRequest, A-051). */
export const ANY_SHOP = "любой";

/** Longest accepted name (IF-001@1.7.0 LookupRequest maxLength, A-048). */
export const MAX_LOOKUP_NAME = 200;

const REQUIRED_NUTRIENTS = ["calories", "protein", "fat"] as const;
const OPTIONAL_NUTRIENTS = ["carbohydrate", "sugars", "fibre", "salt"] as const;

export interface LookupRouteDeps {
  store: ProductStore;
  /** The lookup seam (CMP-003). Absent: the lookup is unavailable. */
  lookupProvider?: ProductLookupProvider;
  /** The owner check hook. Absent: every request is refused (fail closed, ADR-004/C-005). */
  isOwner?: ProductRouteDeps["isOwner"];
}

function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): FastifyReply {
  const runId = request.headers["x-run-id"];
  return reply.code(status).send({
    code,
    message,
    ...(typeof runId === "string" ? { run_id: runId } : {}),
    ...extra,
  });
}

async function ownerOk(deps: LookupRouteDeps, request: FastifyRequest): Promise<boolean> {
  if (!deps.isOwner) return false;
  try {
    return await deps.isOwner(request);
  } catch {
    return false;
  }
}

/** The trimmed name of a valid body, or undefined: an object with only a non-blank name of at most 200 characters. */
function readName(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "name") return undefined;
  const name = (body as { name?: unknown }).name;
  if (typeof name !== "string" || name.length > MAX_LOOKUP_NAME) return undefined;
  const trimmed = name.trim();
  return trimmed === "" ? undefined : trimmed;
}

function foundNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** IF-001@1.7.0 addProductByLookup (REQ-004, ADR-022 to ADR-024). */
export function registerLookupRoutes(app: FastifyInstance, deps: LookupRouteDeps): void {
  app.post("/products/lookup", async (request, reply) => {
    if (!(await ownerOk(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }

    // 1. The body. Nothing is saved and the provider is not called on a bad body.
    const name = readName(request.body);
    if (name === undefined) {
      return sendError(request, reply, 400, "request.invalid", "The body must be an object with a name only.");
    }

    // 2. R-003 on the typed name with shop 'любой', before any provider call (ADR-023/C-001).
    const duplicate = (): FastifyReply =>
      sendError(request, reply, 409, "product.duplicate_name_shop", "A product with that name and shop already exists.");
    if (await deps.store.findSelectable(name, ANY_SHOP)) return duplicate();

    // 3. The lookup: one attempt. Any failure saves nothing (ADR-022/C-006, A-049).
    let found: LookupValues;
    try {
      if (!deps.lookupProvider) throw new Error("no lookup provider");
      const runId = request.headers["x-run-id"];
      found = await deps.lookupProvider.lookupProduct(name, typeof runId === "string" ? runId : undefined);
    } catch {
      return sendError(request, reply, 502, "lookup.unavailable", "The lookup provider failed.");
    }

    const calories = foundNumber(found.calories);
    const protein = foundNumber(found.protein);
    const fat = foundNumber(found.fat);
    const optional: Partial<Record<(typeof OPTIONAL_NUTRIENTS)[number], number>> = {};
    for (const key of OPTIONAL_NUTRIENTS) {
      const value = foundNumber(found[key]);
      if (value !== undefined) optional[key] = value;
    }

    // Any of calories, protein or fat missing: nothing is saved; the client asks for exactly these.
    if (calories === undefined || protein === undefined || fat === undefined) {
      const values = { calories, protein, fat };
      const recognised: Record<string, unknown> = { name, shop: ANY_SHOP };
      for (const key of REQUIRED_NUTRIENTS) {
        if (values[key] !== undefined) recognised[key] = values[key];
      }
      Object.assign(recognised, optional);
      return sendError(request, reply, 422, "product.values_missing", "Required values are missing.", {
        missing: REQUIRED_NUTRIENTS.filter((key) => values[key] === undefined),
        recognised,
      });
    }

    // All three found: save under the typed name, shop 'любой', source lookup, no review step.
    const product: NewProduct = { name, shop: ANY_SHOP, calories, protein, fat, source: "lookup", ...optional };
    try {
      return reply.code(201).send(toProductResponse(await deps.store.add(product)));
    } catch (error) {
      if (error instanceof DuplicateProductError) return duplicate();
      throw error;
    }
  });
}
