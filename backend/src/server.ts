import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { PostgresConversationStore } from "./assistant/postgres-conversation-store.js";
import { PostgresMessageStore } from "./assistant/postgres-message-store.js";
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
import { parseSpendConfig } from "./spend/prices.js";
import { PostgresSpendStore } from "./spend/postgres-spend-store.js";
import { buildProviders } from "./spend/providers.js";
import { registerClient } from "./static.js";
import { parseOwnerTimeZone } from "./today.js";

/** The production entry (backend script `start`). Migrations run as a separate step. */
async function main(): Promise<void> {
  const config = parseServerConfig(process.env);
  // Refuses to start when OWNER_TIME_ZONE is missing or not a valid IANA zone (ADR-016/C-002).
  const timeZone = parseOwnerTimeZone(process.env);
  // With ANTHROPIC_API_KEY set, refuses to start when MODEL_PRICES is missing, invalid or lacks the model (ADR-035/C-025).
  const spendConfig = parseSpendConfig(process.env);

  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  // An idle client can fail (for example a restart of the database); log the message only, never connection details.
  pool.on("error", (error: Error) => {
    console.error(`database pool error: ${error.message}`);
  });

  // The Claude providers (ADR-005, ADR-022, ADR-030/C-011, ADR-044/C-009) are built only when the key is set; the key is
  // never logged. All of them share the backend spend meter (ADR-035/C-021), so none uses the unmetered one. Only run
  // ids and outcome codes are logged.
  const { labelProvider, lookupProvider, completeProvider, conversationProvider, meter } = buildProviders(
    process.env,
    spendConfig,
    {
      store: new PostgresSpendStore(pool, timeZone),
      clock: () => new Date(),
      newId: randomUUID,
      log: (message: string) => console.log(message),
    },
  );

  const productStore = new PostgresProductStore(pool, randomUUID);
  const planStore = new PostgresPlanStore(pool, randomUUID);
  const app = buildApp({
    store: productStore,
    dishStore: new PostgresDishStore(pool, randomUUID),
    targetStore: new PostgresTargetStore(pool),
    planStore,
    balanceStore: new PostgresBalanceStore(pool),
    planningNotesStore: new PostgresPlanningNotesStore(pool),
    shoppingPlanStore: new PostgresShoppingPlanStore(pool, randomUUID),
    conversationStore: new PostgresConversationStore(pool, randomUUID),
    // One transaction across the plan and product stores for the assistant's writes (ADR-046/C-015).
    messageStore: new PostgresMessageStore(pool, planStore, productStore),
    shopOrder: () => readShopOrder(pool),
    timeZone,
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
    // The meter the providers share: the assistant reads it for the $80 warning and the stop's end date (ADR-035/C-024).
    spendMeter: meter,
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
