# AGENTS.md: how code is written here

Human-owned (S-GEN-002, S-GEN-025). The Developer reads it on every run. It holds the conventions the
ADRs leave open. Where they differ, the accepted ADRs under `architecture/system/adr/` win.

## Stack (ADR-007, ADR-008, ADR-009)

- **Node.js 22 LTS** and **TypeScript** in strict mode, ES modules only.
- **npm workspaces.** The root `package.json` lists `client`, `backend` and `label-reader`, and only npm
  is used. `package-lock.json` is generated (`npm install --package-lock-only`), never written by hand.
- **`client/`** (CMP-001): React and Vite, an installable PWA (a web manifest and a service worker for
  installability only). It talks to the backend only through IF-001.
- **`backend/`** (CMP-002): Fastify. It serves the client bundle and implements IF-001, and it is the
  only owner of the database.
- **`label-reader/`** (CMP-003): the only package that calls the label-recognition provider (ADR-005).
  Only `backend/` imports it. It never imports `backend/` or `client/`.
- **Database:** PostgreSQL. The schema changes only through ordered, forward-only SQL files in
  `backend/migrations/`, named `NNN_<what>.sql`. Queries go through a typed query layer, with no ORM.
- **IF-001** is spec-first: the contract is the source of truth, and request and response types and
  validators follow it exactly. `architecture/system/interfaces/IF-001.md` lists its versions and
  their files. Use the version your ticket names, or else the newest one marked `approved`.
  A version marked `replaced` has no file any more: use its `replacement` instead.

## Root scripts (the work sandbox runs these, `.staff/code.yml`)

| Script | Does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` for every package |
| `npm run build` | Builds every package |
| `npm test` | Runs every package's Vitest unit tests once and writes one JUnit report to `reports/unit.xml` |
| `npm run test:file -- <path>` | Runs one unit test file |
| `npm run test:integration` | Runs the database tests; needs `DATABASE_URL` |

`npm test` must exit non-zero when a test fails, and must not need a database, a network or a secret.

## Tests

- **Unit tests** sit next to the code as `*.test.ts` (or `*.test.tsx`) and run with Vitest.
- **Cite the AC.** A test that checks an AC names it in a comment: `// cites: REQ-003/AC-002`.
- **Expected values** come only from the cited AC, rule or spec, never from the code under test.
- **The provider is a seam.** label-reader takes the provider client as a parameter, and tests pass a
  fake. No test calls the real provider.
- **Time, randomness and IDs** come through injected functions, so tests can fix them.

## Database tests (`*.int.test.ts`)

- **What they test:** code that depends on PostgreSQL itself: a store's queries, and what one request sees inside its
  open transaction. The in-memory stores can't show either.
- **When to write one:** for any change that adds or changes SQL, with a test that runs that SQL. CI runs only the
  database tests that exist, so SQL with no test never runs on PostgreSQL before it ships. When a change reads data
  that the same request or message may have just written, also cover the write followed by the read, and the same with
  the write refused.
- **Setup:** next to the code, like unit tests. Each file creates a schema of its own in `DATABASE_URL`, runs the
  migrations in it and drops it at the end. To test a whole request, pass the PostgreSQL stores to `buildApp()`.
  `backend/src/assistant/suggest-dinner.int.test.ts` is an example.
- **Where they run:** in CI's integration job, with a throwaway database. `npm test` leaves them out.

## API tests (`tests/api/`, S-QA-004)

- **What they test:** IF-001 behaviour through the real backend, in-process (`app.inject`), with the real stores
  on PostgreSQL and the real Owner login. One file per feature, named `*.api.test.ts`. Run with `npm run test:api`
  (needs `DATABASE_URL`; CI's integration job provides a throwaway database).
- **Setup:** `startApi()` from `tests/api/support/api.ts` gives each file its own migrated schema and a synthetic
  Owner password. Call `login()` first. Fake the label provider and the clock through `startApi({label, now})`;
  never call the real provider.
- **Data:** each test creates the data it needs (`newProduct()`) with unique names, and never relies on another
  test's data or order.
- **Assertions:** status codes, error `code`s and response fields as IF-001 names them. Never assert on message
  wording.
- **Citations:** every test cites its source, as unit tests do: `// cites: REQ-005/AC-001, R-004, IF-001@1.3.0#editProduct`.
  Expected values come only from the cited AC, rule or spec, never from running the code.

## Secrets and data

- **No secret** in code, tests or config. Runtime secrets (the provider key, the password hash, the
  session key, the database URL) come from environment variables that hosting sets (ADR-004, ADR-006).
- **Synthetic test data only** (S-DATA-004). Example products are made up; never use real labels or
  personal data.
