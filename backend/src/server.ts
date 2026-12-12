import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createAnthropicCompleter,
  createAnthropicLabelProvider,
  createAnthropicLookupProvider,
} from "@diet-companion/label-reader";
import pg from "pg";
import { createConversationProvider } from "./assistant/conversation-provider.js";
import { PostgresConversationStore } from "./assistant/postgres-conversation-store.js";
import { buildApp } from "./app.js";
import { PostgresSessionStore, PostgresThrottleStore } from "./auth/postgres-auth-store.js";
import { PostgresBalanceStore } from "./postgres-balance-store.js";
import { PostgresDishStore } from "./postgres-dish-store.js";
import { PostgresPlanningNotesStore } from "./postgres-planning-notes-store.js";
import { PostgresPlanStore } from "./postgres-plan-store.js";
import { readShopOrder } from "./postgres-shop-order.js";
import { PostgresProductStore } from "./postgres-store.js";
import { PostgresShoppingPlanStore } from "./postgres-shopping-plan-store.js";
import { PostgresTargetStore } from "./postgres-target-store.js";
import { parseServerConfig } from "./server-config.js";
import { AppSpendMeter } from "./spend/meter.js";
import { PostgresSpendStore } from "./spend/postgres-store.js";
import { loadModelPrices } from "./spend/prices.js";
import { registerClient } from "./static.js";
import { parseOwnerTimeZone } from "./today.js";

/** The production entry (backend script `start`). Migrations run as a separate step. */
async function main(): Promise<void> {
  const config = parseServerConfig(process.env);
  // Refuses to start when OWNER_TIME_ZONE is missing or not a valid IANA zone (ADR-016/C-002).
  const timeZone = parseOwnerTimeZone(process.env);
  // Refuses to start when ANTHROPIC_API_KEY is set and MODEL_PRICES is missing, invalid or lacks the model (ADR-035/C-025).
  const prices = loadModelPrices(process.env);

  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  // An idle client can fail (for example a restart of the database); log the message only, never connection details.
  pool.on("error", (error: Error) => {
    console.error(`database pool error: ${error.message}`);
  });

  // The spend meter (ADR-035 option a): one row per model call in model_spend, the month total, the warning and the stop.
  // It reads the injected clock, here the system clock, and the setting's zone starts as the Owner zone (A-124).
  const spend = new AppSpendMeter({
    store: new PostgresSpendStore(pool),
    prices,
    clock: () => new Date(),
    ownerZone: timeZone,
    newId: randomUUID,
  });

  // The Claude provider (ADR-005) is used only when the key is set; the key is never logged.
  const providerKey = process.env.ANTHROPIC_API_KEY?.trim();
  const labelProvider = providerKey
    ? createAnthropicLabelProvider({
        apiKey: providerKey,
        model: process.env.ANTHROPIC_MODEL?.trim() || undefined,
        log: (message: string) => console.log(message),
        meter: spend,
      })
    : undefined;
  // The lookup (ADR-022) uses the same key and model family. Only run id and outcome codes are logged.
  const lookupProvider = providerKey
    ? createAnthropicLookupProvider({
        apiKey: providerKey,
        model: process.env.ANTHROPIC_MODEL?.trim() || undefined,
        log: (message: string) => console.log(message),
        meter: spend,
      })
    : undefined;
  // The complete() seam for Suggest tomorrow (ADR-030/C-011) uses the same key and model setting. Only run id and
  // outcome codes are logged.
  const completeProvider = providerKey
    ? createAnthropicCompleter({
        apiKey: providerKey,
        model: process.env.ANTHROPIC_MODEL?.trim() || undefined,
        log: (message: string) => console.log(message),
        meter: spend,
      })
    : undefined;
  // The conversation call of the assistant (ADR-044/C-009) uses the same key and model setting. Only run id and
  // outcome codes are logged. It asks the meter before every call (ADR-035/C-021).
  const conversationProvider = createConversationProvider(process.env, (message: string) => console.log(message), spend);

  const app = buildApp({
    store: new PostgresProductStore(pool, randomUUID),
    dishStore: new PostgresDishStore(pool, randomUUID),
    targetStore: new PostgresTargetStore(pool),
    planStore: new PostgresPlanStore(pool, randomUUID),
    balanceStore: new PostgresBalanceStore(pool),
    planningNotesStore: new PostgresPlanningNotesStore(pool),
    shoppingPlanStore: new PostgresShoppingPlanStore(pool, randomUUID),
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    shopOrder: () => readShopOrder(pool),
    timeZone,
    spendMeter: spend,
    auth: {
      sessions: new PostgresSessionStore(pool),
      throttle: new PostgresThrottleStore(pool),
      passwordHash: config.ownerPasswordHash,
    },
    checks: {
      database: async () => {
        await pool.query("SELECT 1");
        return true;
      },
    },
    // Without ANTHROPIC_API_KEY, labelProvider is unset: label photos answer 502 recognition.unavailable.
    labelProvider,
    // Likewise lookupProvider is unset: a lookup answers 502 lookup.unavailable.
    lookupProvider,
    // Likewise completeProvider is unset: a suggestion gives suggestion.unavailable.
    completeProvider,
    // Likewise conversationProvider is unset: a message fails with assistant.unavailable.
    conversationProvider,
  });

  // The built client sits next to the backend: <root>/backend/dist/server.js and <root>/client/dist.
  registerClient(app, join(import.meta.dirname, "..", "..", "client", "dist"));

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : "shutdown failed");
        process.exit(1);
      });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await app.listen({ host: "0.0.0.0", port: config.port });
  console.log(`Listening on port ${config.port}`);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "startup failed");
    process.exit(1);
  });
}
