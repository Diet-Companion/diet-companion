import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import type { CompleteProvider, ConversationProvider, ProductLookupProvider } from "@diet-companion/label-reader";
import { randomUUID } from "node:crypto";
import { InMemoryConversationStore, type ConversationStore } from "./assistant/conversation-store.js";
import { InMemoryMessageStore } from "./assistant/in-memory-message-store.js";
import { DEFAULT_MAX_TOOL_CALLS, realAfter, type After } from "./assistant/loop.js";
import type { MessageStore } from "./assistant/message-store.js";
import { registerMemoryRoutes } from "./assistant/memories.js";
import { registerAssistantRoutes } from "./assistant/messages.js";
import { createAuth, type AuthDeps } from "./auth/auth.js";
import { registerBalanceRoutes } from "./balance.js";
import { InMemoryBalanceStore, type BalanceStore } from "./balance-store.js";
import { registerCloseRoutes } from "./close.js";
import { isDayCloser, type DayCloser } from "./day-close.js";
import type { DishStore } from "./dish-store.js";
import { registerDishRoutes } from "./dishes.js";
import { InMemoryDishStore } from "./in-memory-dish-store.js";
import { InMemoryPlanStore } from "./in-memory-plan-store.js";
import { registerLogRoutes } from "./log.js";
import { registerPlanningNotesRoutes } from "./planning-notes.js";
import { InMemoryPlanningNotesStore, type PlanningNotesStore } from "./planning-notes-store.js";
import { PlanTrackingProductStore } from "./plan-product-store.js";
import { registerPlanRoutes } from "./plan.js";
import type { PlanStore } from "./plan-store.js";
import { registerLookupRoutes } from "./product-lookup.js";
import {
  InMemoryProductStore,
  MAX_PHOTO_BYTES,
  registerProductRoutes,
  type ProductRouteDeps,
} from "./products.js";
import type { ShopOrderRow } from "./shopping-list.js";
import { InMemoryShoppingPlanStore, type ShoppingPlanStore } from "./shopping-plan-store.js";
import { registerShoppingPlanRoutes } from "./shopping.js";
import type { BackendSpendMeter } from "./spend/meter.js";
import { registerSuggestionRoutes } from "./suggestion.js";
import { InMemoryTargetStore, type TargetStore } from "./target-store.js";
import { registerTargetRoutes } from "./targets.js";

export type ReadinessCheck = () => boolean | Promise<boolean>;

/** Dependency checks for GET /readiness. An unset check is not reported. */
export interface ReadinessChecks {
  database?: ReadinessCheck;
  label_reader?: ReadinessCheck;
}

export interface AppOptions extends Partial<ProductRouteDeps> {
  checks?: ReadinessChecks;
  /**
   * The Owner login (ADR-004 option d). When set, its session check guards the product routes and
   * it takes precedence over isOwner. With neither, every product request is refused (fail closed).
   */
  auth?: AuthDeps;
  /** The lookup seam (IF-001@1.7.0 addProductByLookup, ADR-022). Absent: a lookup answers 502 lookup.unavailable. */
  lookupProvider?: ProductLookupProvider;
  /**
   * The complete() seam (ADR-030/C-011) that suggestTomorrow uses (IF-001@2.2.0). Absent: a suggestion answers
   * 502 suggestion.unavailable.
   */
  completeProvider?: CompleteProvider;
  /** The dish storage seam (IF-001@1.3.0 dish routes). Default: an in-memory store. */
  dishStore?: DishStore;
  /** The target range storage seam (IF-001@1.4.0). Default: an in-memory store. */
  targetStore?: TargetStore;
  /** The day plan and log storage seam (IF-001@1.5.0 plan and log routes). Default: an in-memory store. */
  planStore?: PlanStore;
  /** The daily balance storage seam (IF-001@2.1.0 getDailyBalance, setDailyBalance). Default: an in-memory store. */
  balanceStore?: BalanceStore;
  /** The planning notes storage seam (IF-001@2.2.0 getPlanningNotes, setPlanningNotes). Default: an in-memory store. */
  planningNotesStore?: PlanningNotesStore;
  /** The weekly shopping plan storage seam (IF-001@2.1.0 shopping plan operations). Default: an in-memory store. */
  shoppingPlanStore?: ShoppingPlanStore;
  /**
   * The shops in the order they were added, oldest first (shop_order, ADR-027/C-006), read by getShoppingList.
   * Default: the in-memory product store's own record; with another store and no seam, no shop is known as new.
   */
  shopOrder?: () => Promise<ShopOrderRow[]>;
  /**
   * The closing storage seam (IF-001@1.6.0 closeDay, getOpenDays). Default: the plan store, when it is one.
   * Without one, the closing routes are not registered and the sheets show closed_at null.
   */
  dayCloser?: DayCloser;
  /**
   * The Owner's IANA time zone (ADR-016). The production entry always passes the parsed OWNER_TIME_ZONE;
   * the UTC default is for tests that do not care about the day boundary.
   */
  timeZone?: string;
  /** The conversation seam (IF-001@2.3.0 sendAssistantMessage, ADR-044/C-008). Absent: a message fails with assistant.unavailable. */
  conversationProvider?: ConversationProvider;
  /** The conversation storage seam (ADR-043). Default: an in-memory store. */
  conversationStore?: ConversationStore;
  /**
   * The one transaction handle across the plan and product stores (ADR-046/C-015). Default: the in-memory handle over the
   * plan store, with the product operations when the product store is the in-memory one; with another product store the
   * default serves entry operations only and an assistant product add fails as a save failure.
   */
  messageStore?: MessageStore;
  /** The timer of the assistant loop deadline, next to clock (ADR-044/C-008). Default: setTimeout. */
  after?: After;
  /** The tool-call cap of one assistant message (ADR-044/C-004, A-114). Default: 20. */
  assistantToolCallCap?: number;
  /** Receives the assistant's log lines: the run id and an outcome code only (ADR-044/C-007). Default: the app log. */
  assistantLog?: (message: string) => void;
  /**
   * The spend meter the model providers share (ADR-035). The assistant reads it for the $80 warning and the end date of
   * the stop. Absent: no warning is given.
   */
  spendMeter?: BackendSpendMeter;
}

interface ReadinessBody {
  ready: boolean;
  database?: boolean;
  label_reader?: boolean;
}

async function runCheck(check: ReadinessCheck): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify();
  const checks = options.checks ?? {};
  const auth = options.auth ? createAuth(options.auth) : undefined;

  // Correlation id echoed on every response (IF-001 RunId, CMP-002 run_id_correlation).
  app.addHook("onRequest", async (request, reply) => {
    const runId = request.headers["x-run-id"];
    if (typeof runId === "string") {
      reply.header("X-Run-Id", runId);
    }
  });

  // IF-001@1.0.0 getReadiness.
  app.get("/readiness", async (_request, reply) => {
    const body: ReadinessBody = { ready: true };
    if (checks.database) {
      body.database = await runCheck(checks.database);
    }
    if (checks.label_reader) {
      body.label_reader = await runCheck(checks.label_reader);
    }
    body.ready = body.database !== false && body.label_reader !== false;
    return reply.code(body.ready ? 200 : 503).send(body);
  });

  // IF-001@1.0.0 loginOwner and logout.
  if (auth) auth.registerRoutes(app);

  // IF-001 product and dish operations. The photo is read in memory only: one file, size limited, never written anywhere.
  void app.register(multipart, { limits: { fileSize: MAX_PHOTO_BYTES, files: 1 } });
  const shoppingPlanStore = options.shoppingPlanStore ?? new InMemoryShoppingPlanStore(randomUUID);
  // In memory, a nutrient edit and a soft delete take the product off the plan through this wrapper (ADR-027/C-003).
  // PostgreSQL does the same inside the product transaction, so a real store is used as it is.
  const baseProducts = options.store ?? new InMemoryProductStore(randomUUID);
  const products =
    baseProducts instanceof InMemoryProductStore && shoppingPlanStore instanceof InMemoryShoppingPlanStore
      ? new PlanTrackingProductStore(baseProducts, (id) => shoppingPlanStore.removeEntriesOfProduct(id))
      : baseProducts;
  const shopOrder =
    options.shopOrder ??
    (baseProducts instanceof InMemoryProductStore ? async (): Promise<ShopOrderRow[]> => baseProducts.shopOrder() : undefined);
  const isOwner: ProductRouteDeps["isOwner"] = auth ? (request) => auth.isOwner(request) : options.isOwner;
  registerProductRoutes(app, {
    store: products,
    labelProvider: options.labelProvider,
    isOwner,
    clock: options.clock,
  });
  // IF-001@1.7.0 addProductByLookup.
  registerLookupRoutes(app, {
    store: products,
    lookupProvider: options.lookupProvider,
    isOwner,
  });
  const dishes = options.dishStore ?? new InMemoryDishStore(randomUUID);
  registerDishRoutes(app, {
    dishes,
    products,
    isOwner,
    clock: options.clock,
  });
  const timeZone = options.timeZone ?? "UTC";
  // IF-001@1.4.0 target range operations.
  const targets = options.targetStore ?? new InMemoryTargetStore();
  registerTargetRoutes(app, {
    targets,
    isOwner,
    clock: options.clock,
    timeZone,
  });
  // IF-001@2.1.0 getDailyBalance and setDailyBalance (ADR-027/C-007). The balance never reads the journal (A-005).
  const balance = options.balanceStore ?? new InMemoryBalanceStore();
  registerBalanceRoutes(app, { balance, isOwner });
  // IF-001@2.2.0 getPlanningNotes and setPlanningNotes (REQ-023, ADR-032/C-001).
  const notes = options.planningNotesStore ?? new InMemoryPlanningNotesStore();
  registerPlanningNotesRoutes(app, { notes, isOwner, clock: options.clock });
  // IF-001@1.5.0 day plan and meal log operations share one store (ADR-017).
  const plans = options.planStore ?? new InMemoryPlanStore(randomUUID);
  // IF-001@1.6.0 closeDay and getOpenDays (ADR-020). The sheets read the ranges in force through targets and the
  // stored ranges of a closed day through the closer (ADR-015/C-004).
  const closer = options.dayCloser ?? (isDayCloser(plans) ? plans : undefined);
  const planDeps = {
    plans,
    products,
    dishes,
    targets,
    closer,
    isOwner,
    clock: options.clock,
    timeZone,
  };
  registerPlanRoutes(app, planDeps);
  registerLogRoutes(app, planDeps);
  if (closer) registerCloseRoutes(app, { ...planDeps, closer });
  // IF-001@2.2.0 suggestTomorrow (REQ-024, ADR-030, ADR-031): one complete() call, then the answer is applied to tomorrow's plan.
  registerSuggestionRoutes(app, {
    ...planDeps,
    shopping: shoppingPlanStore,
    notes,
    completer: options.completeProvider,
    log: (message) => app.log.info(message),
  });
  // IF-001@2.1.0 shopping plan operations (ADR-027, ADR-028). The history query reads the log through the plan store.
  registerShoppingPlanRoutes(app, {
    shopping: shoppingPlanStore,
    plans,
    products,
    dishes,
    targets,
    balance,
    isOwner,
    clock: options.clock,
    timeZone,
    shopOrder,
  });
  const messages =
    options.messageStore ??
    new InMemoryMessageStore(plans, baseProducts instanceof InMemoryProductStore ? baseProducts : undefined);
  // IF-001@2.3.0 sendAssistantMessage (REQ-029, ADR-044): the conversation loop and its tools, in memory in slice 1b.
  registerAssistantRoutes(app, {
    ...planDeps,
    provider: options.conversationProvider,
    conversations: options.conversationStore ?? new InMemoryConversationStore(randomUUID),
    after: options.after ?? realAfter,
    maxToolCalls: options.assistantToolCallCap ?? DEFAULT_MAX_TOOL_CALLS,
    log: options.assistantLog ?? ((message) => app.log.info(message)),
    spend: options.spendMeter,
    lookupProvider: options.lookupProvider,
    labelProvider: options.labelProvider,
    notes,
    messages,
  });
  // IF-001@2.6.0 listMemories, editMemory and deleteMemory (REQ-032/AC-010 to AC-012, ADR-036).
  registerMemoryRoutes(app, { messages, isOwner, clock: options.clock });

  return app;
}
