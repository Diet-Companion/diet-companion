// API test support (S-QA-004 API layer, S-TESTAB-002/-004/-008). Every test file gets its own PostgreSQL schema,
// migrated from scratch, and the real backend built in-process with the real stores and the real Owner login.
// External services are faked at their seams: the label provider (CMP-003), the lookup provider, the Claude
// complete() provider, the Claude conversation provider and the clock. The spend meter is the real BackendSpendMeter
// over an in-memory spend store (the spend option).
// Needs DATABASE_URL, a throwaway test database (CI's integration job provides one).
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  CompleteProvider,
  ConversationProvider,
  LabelProvider,
  LabelValues,
  LookupValues,
  ProductLookupProvider,
} from "@diet-companion/label-reader";
import {
  createFakeCompleter,
  createFakeConversation,
  createFakeLabelProvider,
  createFakeLookupProvider,
  type FakeCompleteAnswer,
  type FakeCompleteCall,
  type FakeConversation,
  type FakeConverseCall,
  type FakeConverseTurn,
  type FakeLabelProvider,
  type FakeLookupProvider,
} from "@diet-companion/label-reader/testing";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { buildApp } from "../../../backend/src/app.js";
import { PostgresConversationStore } from "../../../backend/src/assistant/postgres-conversation-store.js";
import { PostgresMessageStore } from "../../../backend/src/assistant/postgres-message-store.js";
import { hashPassword } from "../../../backend/src/auth/password.js";
import { PostgresSessionStore, PostgresThrottleStore } from "../../../backend/src/auth/postgres-auth-store.js";
import { runMigrations } from "../../../backend/src/migrate.js";
import { PostgresBalanceStore } from "../../../backend/src/postgres-balance-store.js";
import { PostgresDishStore } from "../../../backend/src/postgres-dish-store.js";
import { PostgresPlanStore } from "../../../backend/src/postgres-plan-store.js";
import { PostgresPlanningNotesStore } from "../../../backend/src/postgres-planning-notes-store.js";
import { readShopOrder } from "../../../backend/src/postgres-shop-order.js";
import { PostgresShoppingPlanStore } from "../../../backend/src/postgres-shopping-plan-store.js";
import { PostgresProductStore } from "../../../backend/src/postgres-store.js";
import { PostgresTargetStore } from "../../../backend/src/postgres-target-store.js";
import { BackendSpendMeter, type PriceTable } from "../../../backend/src/spend/meter.js";
import { InMemorySpendStore } from "../../../backend/src/spend/spend-store.js";

/** Cheap scrypt parameters: the test Owner password is synthetic and lives for one test file. */
const TEST_SCRYPT = { N: 1024, r: 8, p: 1 };

/** One input token costs one micro-dollar at this made-up price, so a call of N dollars reports N million input tokens. */
const SPEND_MODEL = "test-model";
const SPEND_PRICES: PriceTable = { [SPEND_MODEL]: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
const microUsd = (dollars: number): number => Math.round(dollars * 1_000_000);

/** What the fake lookup provider finds for one name: the values found (keys left out are not found). */
export type LookupFound = Partial<LookupValues>;
/**
 * The month's spend, seeded into an in-memory spend store behind the real BackendSpendMeter. No API sets the spend, so
 * this is test-double setup like the fakes. Every other piece of data goes through the API.
 */
export interface SpendOptions {
  /** The month's starting figure in dollars: one seeded row, recorded at the clock's now. */
  startDollars: number;
  /** The month's 'warned' flag is already set. Default: not set. */
  warned?: boolean;
  /** What every call of every fake charges, in dollars. Default 0. A converse reply that carries its own usage keeps it. */
  callDollars?: number;
  /** The IANA zone of the spend setting; the month starts at 00:00 on the 1st in it. Default Europe/Berlin. */
  timeZone?: string;
}

export interface ApiOptions {
  /** What the fake label provider reads from any photo, or an error it throws. Default: no provider. */
  label?: LabelValues | Error;
  /**
   * The fake lookup provider: found values per name (letter case and extra spaces ignored; a name not listed, or a
   * key left out, is not found), or an Error that makes every lookup fail. Default: no provider.
   * An Error is not supported together with the spend option.
   */
  lookup?: Record<string, LookupFound> | Error;
  /**
   * The fake Claude complete() provider, wired into the app's completeProvider. The script is the answers in order
   * (the last one repeats): a fixed answer text, or an error code such as provider.timeout. An empty script answers
   * the text "{}". Default: no provider, so a suggestion gives suggestion.unavailable.
   */
  complete?: readonly FakeCompleteAnswer[];
  /**
   * The scripted fake conversation provider of the assistant (the testing entry's createFakeConversation), wired into
   * the app's conversationProvider. One turn per model call, in order; a call after the script is used up throws.
   * Default: no provider, so a message fails with assistant.unavailable.
   */
  converse?: readonly FakeConverseTurn[];
  /**
   * The spend meter and its month. The meter is passed to buildApp as spendMeter and shared by every fake, so the stop
   * and the warning work as in production. Default: no meter, so the fakes are not metered and no warning is given.
   */
  spend?: SpendOptions;
  /** The clock seam. Default: the system clock. */
  now?: () => Date;
}
export interface Api {
  app: FastifyInstance;
  /** The synthetic Owner password of this file's app. */
  password: string;
  /** How many times the fake lookup provider has been called. */
  readonly lookupCalls: number;
  /** How many times the fake label provider has been called. */
  readonly labelCalls: number;
  /**
   * Every call the fake complete() provider has received since the last script, in order, with the instruction and
   * the payload (a JSON document) exactly as received, the run id and the deadline. Empty without the complete option.
   */
  readonly completeCalls: readonly FakeCompleteCall[];
  /** Every request the fake conversation provider has received, in order. Empty without the converse option. */
  readonly converseCalls: readonly FakeConverseCall[];
  /**
   * Replaces the script of the fake complete() provider and forgets the calls recorded so far. Needs the complete
   * option. Use it when the answer holds ids that exist only after the test has created its data.
   */
  scriptComplete(script: readonly FakeCompleteAnswer[]): void;
  /**
   * Replaces the turns of the fake conversation provider and forgets the calls recorded so far. Needs the converse
   * option. Use it when a turn holds ids that exist only after the test has created its data.
   */
  scriptConverse(script: readonly FakeConverseTurn[]): void;
  /** Logs in as the Owner; later requests carry the session cookie. */
  login(): Promise<void>;
  /** Forgets the session cookie, so requests are anonymous. */
  logout(): void;
  /** Sends a request with the session cookie, if logged in. A body object is sent as JSON. */
  request(method: InjectOptions["method"], url: string, body?: unknown): Promise<LightMyRequestResponse>;
  /** Sends a label photo to POST /products/label-photo as multipart. */
  labelPhoto(bytes: Uint8Array): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

function lookupKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export async function startApi(options: ApiOptions = {}): Promise<Api> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must point at a throwaway test database");
  const schema = `api_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pgOptions = `-c search_path=${schema}`;
  const client = new pg.Client({ connectionString: url, options: pgOptions });
  await client.connect();
  try {
    await runMigrations(client, join(import.meta.dirname, "..", "..", "..", "backend", "migrations"));
  } finally {
    await client.end();
  }
  const pool = new pg.Pool({ connectionString: url, options: pgOptions, max: 4 });

  const password = randomBytes(12).toString("hex");

  // The spend meter: the real BackendSpendMeter over an in-memory store seeded with the month's starting figure.
  const spendOptions = options.spend;
  const spendZone = spendOptions?.timeZone ?? "Europe/Berlin";
  const spendClock = options.now ?? ((): Date => new Date());
  let meter: BackendSpendMeter | undefined;
  if (spendOptions !== undefined) {
    const store = new InMemorySpendStore(spendZone);
    let rowNo = 0;
    meter = new BackendSpendMeter({
      store,
      prices: SPEND_PRICES,
      model: SPEND_MODEL,
      clock: spendClock,
      newId: () => `spend-row-${++rowNo}`,
    });
    await store.add({
      id: "spend-seed",
      recordedAt: spendClock(),
      costMicroUsd: microUsd(spendOptions.startDollars),
      model: SPEND_MODEL,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    if (spendOptions.warned) await store.setWarnedMonth(await meter.currentMonth());
  }
  const callUsage = { inputTokens: microUsd(spendOptions?.callDollars ?? 0) };
  const meterOptions = meter === undefined ? {} : { meter, usage: callUsage };

  let labelCalls = 0;
  let metered: FakeLabelProvider | undefined;
  let labelProvider: LabelProvider | undefined;
  if (options.label !== undefined) {
    if (meter !== undefined) {
      metered = createFakeLabelProvider(options.label, meterOptions);
      labelProvider = metered;
    } else {
      labelProvider = {
        readLabel: async () => {
          labelCalls += 1;
          if (options.label instanceof Error) throw options.label;
          return { ...(options.label as LabelValues) };
        },
      };
    }
  }

  let lookupCalls = 0;
  const lookupOption = options.lookup;
  let meteredLookup: FakeLookupProvider | undefined;
  let lookupProvider: ProductLookupProvider | undefined;
  if (lookupOption !== undefined) {
    if (meter !== undefined) {
      if (lookupOption instanceof Error) throw new Error("a lookup Error is not supported with the spend option");
      meteredLookup = createFakeLookupProvider(lookupOption, meterOptions);
      lookupProvider = meteredLookup;
    } else {
      const scripted = new Map<string, LookupFound>();
      if (!(lookupOption instanceof Error)) {
        for (const [name, found] of Object.entries(lookupOption)) scripted.set(lookupKey(name), found);
      }
      lookupProvider = {
        lookupProduct: async (name: string): Promise<LookupValues> => {
          lookupCalls += 1;
          if (lookupOption instanceof Error) throw lookupOption;
          const found = scripted.get(lookupKey(name)) ?? {};
          return {
            calories: found.calories ?? null,
            protein: found.protein ?? null,
            fat: found.fat ?? null,
            carbohydrate: found.carbohydrate ?? null,
            sugars: found.sugars ?? null,
            fibre: found.fibre ?? null,
            salt: found.salt ?? null,
          };
        },
      };
    }
  }

  // The Claude seam: a delegating provider, so scriptComplete can swap the fake without rebuilding the app.
  const makeCompleter = (script: readonly FakeCompleteAnswer[]) => createFakeCompleter(script, meterOptions);
  let completer = makeCompleter(options.complete ?? []);
  const completeProvider: CompleteProvider | undefined =
    options.complete === undefined
      ? undefined
      : { complete: (...args: Parameters<CompleteProvider["complete"]>) => completer.complete(...args) };

  // The assistant's model seam. A reply turn without its own usage reports the per-call charge of the spend option.
  // A delegating provider, so scriptConverse can swap the fake without rebuilding the app.
  const makeConversation = (script: readonly FakeConverseTurn[]): FakeConversation => {
    const turns: FakeConverseTurn[] = script.map((turn) =>
      meter !== undefined && "content" in turn && turn.usage === undefined ? { ...turn, usage: callUsage } : turn,
    );
    return createFakeConversation(turns, meter === undefined ? {} : { meter });
  };
  let conversation = options.converse === undefined ? undefined : makeConversation(options.converse);
  const conversationProvider: ConversationProvider | undefined =
    conversation === undefined ? undefined : { converse: (...args) => conversation!.converse(...args) };

  // The same PostgreSQL stores as backend/src/server.ts. A store left out here would silently be the in-memory default.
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
    messageStore: new PostgresMessageStore(pool, planStore, productStore),
    shopOrder: () => readShopOrder(pool),
    auth: {
      sessions: new PostgresSessionStore(pool),
      throttle: new PostgresThrottleStore(pool),
      passwordHash: await hashPassword(password, TEST_SCRYPT),
    },
    labelProvider,
    lookupProvider,
    completeProvider,
    conversationProvider,
    spendMeter: meter,
    ...(meter === undefined ? {} : { timeZone: spendZone }),
    clock: options.now,
  });
  await app.ready();

  let cookie: string | undefined;
  const send = (opts: InjectOptions): Promise<LightMyRequestResponse> =>
    app.inject({ ...opts, headers: { ...(opts.headers ?? {}), ...(cookie ? { cookie } : {}) } });

  return {
    app,
    password,
    get lookupCalls() {
      return meteredLookup === undefined ? lookupCalls : meteredLookup.calls.length;
    },
    get labelCalls() {
      return metered === undefined ? labelCalls : metered.calls.length;
    },
    get completeCalls() {
      return completer.calls;
    },
    get converseCalls() {
      return conversation === undefined ? [] : conversation.calls;
    },
    scriptComplete(script) {
      if (options.complete === undefined) throw new Error("scriptComplete needs the complete option");
      completer = makeCompleter(script);
    },
    scriptConverse(script) {
      if (options.converse === undefined) throw new Error("scriptConverse needs the converse option");
      conversation = makeConversation(script);
    },
    async login() {
      const res = await app.inject({ method: "POST", url: "/auth/login", payload: { password } });
      if (res.statusCode !== 204) throw new Error(`login failed: ${res.statusCode}`);
      const set = res.headers["set-cookie"];
      const first = Array.isArray(set) ? set[0] : set;
      cookie = first?.split(";")[0];
    },
    logout() {
      cookie = undefined;
    },
    request(method, url, body) {
      return send(body === undefined ? { method, url } : { method, url, payload: body as InjectOptions["payload"] });
    },
    labelPhoto(bytes) {
      const boundary = `----api-test-${randomUUID()}`;
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="label.png"\r\n` +
          "Content-Type: image/png\r\n\r\n",
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      return send({
        method: "POST",
        url: "/products/label-photo",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([head, Buffer.from(bytes), tail]),
      });
    },
    async close() {
      await app.close();
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/** A product body with the required values; override what the test is about (test data, S-TESTAB-004). */
export function newProduct(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `Product ${randomUUID().slice(0, 8)}`,
    shop: "Shop A",
    calories: 100,
    protein: 10,
    fat: 5,
    source: "manual",
    ...overrides,
  };
}

/** The first bytes of a PNG: enough for the backend's type check; the fake provider ignores the content. */
export const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
