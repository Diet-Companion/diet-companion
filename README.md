# diet-companion

**A mobile-friendly web app for eating to daily nutrient targets: plan the day, log what you ate, and shop for the week. It's built and maintained by a team of AI agents.** The requirements, architecture decisions, code and tests here were drafted by the agents in [Diet-Companion/staff](https://github.com/Diet-Companion/staff). One human decides what to build, reviews every change and merges it. How the agents are evaluated is in [EVALS.md](https://github.com/Diet-Companion/staff/blob/main/EVALS.md).

It's a single-user app, built for one real user.

## What it does

- **Catalog:** products with nutrients per 100 g, added by hand, from a photo of the nutrition label, or by an online lookup. Dishes are saved as reusable recipes. Products and dishes can be edited, deleted and restored.
- **Daily targets:** a range per nutrient. The day's totals and the day's plan are compared with the ranges, nutrient by nutrient.
- **Plan and journal:** plan the day's five meals up to a day ahead, log what was actually eaten, and close the day. Open past days are highlighted until they are closed.
- **Weekly shopping:**
  - on Saturday, a plan for the week is suggested from what was eaten in recent weeks, and can then be adjusted;
  - two products can be paired as protein-matched alternatives, and only one of them counts toward the targets;
  - the shopping list is grouped by shop, in the user's order, then by product type;
  - each entry is marked bought or cancelled while shopping.
- **Planned:** weekly body measurements.

## How it's built

| What | Where | Drafted by |
|---|---|---|
| Requirements (21), acceptance criteria and business rules | [`requirements/`](requirements/), [`knowledge/`](knowledge/) | Analyst agent, from interviews with the user |
| Architecture: 29 decision records, 3 components, an OpenAPI interface | [`architecture/system/`](architecture/system/) | Architect agent |
| Code and unit tests | [`client/`](client/), [`backend/`](backend/), [`label-reader/`](label-reader/) | Developer agent, one pull request per ticket (40 merged so far) |
| API tests | [`tests/api/`](tests/api/) | Test engineer agent |
| Agent contract, workflows and conventions | [`.staff/`](.staff/), [`.github/workflows/`](.github/workflows/), [`AGENTS.md`](AGENTS.md) | The human |

Every agent pull request passes scripted checks before a human sees it:
- the unit and integration tests;
- a contract check: size cap, and the acceptance criteria the change declares and its tests cite;
- a code diff check that needs the human's sign-off on risky changes;
- a citation scan;
- a ready gate on requirement changes.

Deploys run from `main` and wait for the human's approval. [`docs/staff/`](docs/staff/) explains how each agent is run on this repo.

## Stack

- **Client:** React and Vite, an installable PWA.
- **Backend:** Node.js 22, TypeScript in strict mode, Fastify. The API is spec-first from the OpenAPI document in [`architecture/system/interfaces/IF-001/`](architecture/system/interfaces/IF-001/).
- **Database:** PostgreSQL, changed only through ordered, forward-only SQL migrations, and queried with a typed query layer and no ORM.
- **Label photos and lookup:** a separate `label-reader` package, the only one that calls the recognition model for label photos and lookups.
- **Hosting:** Google Cloud Run and Cloud SQL in `europe-west1`, deployed by GitHub Actions.
- **Tests:** Vitest for unit tests, integration tests against PostgreSQL, and API tests.

## Running it

```sh
npm install
npm run typecheck
npm run build
npm test                                  # unit tests; no database, network or secrets needed
DATABASE_URL=postgres://... npm run test:integration
```

The backend reads `DATABASE_URL`. Label photos and the online lookup also need `ANTHROPIC_API_KEY`. Run the migrations with `npm run migrate --workspace backend`, then start the backend with `npm start --workspace backend`.

## Layout

```
client/         React PWA
backend/        Fastify API, migrations in backend/migrations/
label-reader/   label photo and lookup recognition
tests/api/      API tests
requirements/   requirements by area: catalog, targets, journal, shopping, measurements
knowledge/      product core and the business rules registry
architecture/   decision records, components, interfaces, quality scenarios
.staff/         the agents' contract with this repo (human-only)
docs/staff/     how each agent is run here
```

## Data and privacy

The user's real data (journal entries and measurements) lives only in the production database. It never reaches the agents or this repo, and the agents work with synthetic data only.
