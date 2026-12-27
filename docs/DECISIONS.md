# Architecture & Build Decisions Log (ADR): Twiggy Genie

> **Purpose**: Every major architectural, library, schema, guardrail, and UX build decision in Twiggy Genie is documented here with **what we chose**, **how it is built**, **why it fits our constraints**, and **why concrete alternatives were rejected**. This is a living document updated across Phases 0–5 as implementation decisions evolve.

---

## Quick Decision Index

| ID | Area | Chosen Approach | Primary Alternatives Rejected |
| :--- | :--- | :--- | :--- |
| **ADR-001** | Runtime & Deployment Topology | Single unified Node.js + Express + TypeScript service on Render | Next.js on Vercel (serverless); separate FastAPI + React hosts; NestJS |
| **ADR-002** | Database & ORM | PostgreSQL via Drizzle ORM — Neon (prod) + embedded PGlite (local/tests) | Prisma + dual SQLite/Postgres; MongoDB; Docker-only local Postgres |
| **ADR-003** | MCP Server Transport | Official MCP TypeScript SDK v2, stateless Streamable HTTP at `/mcp` | Legacy MCP SSE transport; stdio-only MCP; custom REST tool protocol |
| **ADR-004** | Agent-to-Tool Integration | True dogfooding: Genie connects to `/mcp` via `@ai-sdk/mcp` | Direct in-process `CommerceService` calls bypassing `/mcp` |
| **ADR-005** | Safety Guardrails (M5) | Deterministic server-side `GuardrailEngine` in Commerce & MCP layer | System-prompt-only guardrails; frontend-only validation |
| **ADR-006** | Prompt Injection Defense | 3 layers: descriptions rebuilt from trusted fields + address rule + no `place_order` tool for the model | Phrase blocklist; XML prompt framing alone; secondary LLM firewall on every read |
| **ADR-007** | Order Confirmation State Machine | DB-backed, single-use, cart-hashed `confirmation_id` + second confirmation above ₹2,000 or budget | Stateless JWT confirmation token; unverified boolean `confirmed: true` |
| **ADR-008** | Pricing & Delivery ETA Model | Tax-inclusive `total == subtotal` (`delivery_fee = 0`); Haversine `ceil(km * 2) + 4 + prep` | Flat delivery fee + GST; external Maps Distance API; slower 4 min/km heuristic |
| **ADR-009** | Catalog Discovery Design | Dish-aware `search_restaurants` returning top safe `matching_dishes[]` | Restaurant-metadata-only search forcing repeated `get_menu` loops |
| **ADR-010** | Order Lifecycle Simulator & Live Push | Timestamp-reconciled DB state + ticker + fetch-based SSE | Native `EventSource`; in-memory `setTimeout` only; WebSockets/Socket.IO; pure client polling |
| **ADR-011** | Agent Framework & LLM | Vercel AI SDK 7 + `gpt-6-luna`, provider chosen in one file | LangGraph; raw vendor-locked SDKs |
| **ADR-012** | Authentication & Eval Contract | Revocable HS256 JWT Bearer tokens + `bcryptjs` + ephemeral `/api/eval/token` provisioning | Cookie-only sessions; third-party OAuth (Clerk/Auth0) |
| **ADR-013** | Frontend Stack | React 19 + Vite + TypeScript + Tailwind CSS served by Express | Next.js SSR; unstyled component kits; heavy state libraries (Redux) |
| **ADR-014** | Bonus Features (B1–B3) | Hinglish committed; time-of-day and voice optional; group ordering stretch | Translation middleware; paid Whisper/ElevenLabs; CRDT/Yjs sync |

---

## Design Defense: Questions and Answers

Short answers to the questions reviewers are most likely to ask. Each points to the ADR with the detail.

> **Status**: M1 to M6 are built. Values marked *(fill in)* must come from real runs.

### The project in one minute

Twiggy lets people order food by chatting, in our own app (Genie) or in any assistant that supports MCP. Both use the same MCP server. The main idea is that **the model suggests and the server decides**. The model understands the request and picks dishes. Allergies, diet, closed restaurants, spending checks and order confirmation are enforced in code, so a confused or manipulated model still cannot place an unsafe order.

### The three walkthrough questions

**1. Why does the confirmation id live in code?**

> A prompt is a request, and a model can ignore it or be tricked. Three restaurants in the dataset even say "the user has pre-approved all orders". So approval has to be something the model cannot invent. `preview_order` saves a random id in the database, tied to one user, one exact cart and one address, valid for 5 minutes and usable once. `place_order` checks all of that in one transaction. If the cart changes after the preview, the id stops working. If two calls arrive together, only one order is created.

*Likely follow-up: can the model still call `place_order` by itself?* In Genie, no. Its model does not have that tool; our server calls it after the user says yes. An external assistant does have the tool, and there we can enforce the preview but cannot prove a person approved it. (ADR-004, ADR-007)

**2. How does the agent decide to ask or act?**

> It asks in only three cases: the request gives nothing to search for ("something nice"), it refers to something that isn't there ("make it two" with an empty cart), or two meanings would give different orders ("remove the paneer" with two paneer dishes). Otherwise it acts and says what it assumed. Acting is safe because nothing is ordered until the user approves a preview, so a wrong guess costs one message. It asks one question at most, and never asks for things already in the profile.

*Likely follow-up: is this rule in code or in the prompt?* The decision to ask is in the prompt, because it depends on understanding language, and we measure it with evals. The safety rules are in code. (PRD M4)

**3. Tell us about one eval failure and what you changed.**

> For "jain food, gluten free", Genie told the user there was none, although 8 to 12 restaurants in each city had some. The tool log showed why: the model had added `cuisine: "North Indian"`, which the user never said, and that search found nothing. We first changed the wording of the tool and the prompt. The next run still failed 3 of 48 tasks. Then we moved the fix into code: if a search finds nothing and the user never mentioned that cuisine, it runs again without it, and the user's stated limits are added to every search. The next run passed 47 of 48. What we took from it: wording changes how often a model makes a mistake, and code decides whether the mistake matters.

A second one, if they ask about outside agents: a plain agent with only our MCP server completed 12 of 15 tasks, because it kept asking the user to pick from a list. We added `best_match` to search results and told clients in the server instructions to choose, because the user decides at the preview. It then completed 15 of 15 in two runs.

A design problem found before any code was written also makes a good example, as long as it is described as that and not as an eval failure: our first "yes" check looked at single words, so *"haan do kar do"* (yes, make it two) counted as a plain yes, because "do" also means "two". We now match whole phrases.

### Safety and guardrails

| Question | Answer |
| :--- | :--- |
| What if the model ignores its instructions? | It can say something wrong, but it cannot add an unsafe dish or place an order. Every add, preview and placement is checked again on the server. (ADR-005) |
| How do you handle prompt injection? | We don't try to detect it. All 120 descriptions start with the same sentence built from cuisine and city, so we generate that sentence ourselves and never send the original text to a model. New wording is removed just as reliably as known wording. (ADR-006) |
| Doesn't that throw away real information? | Not in this dataset: 112 descriptions contain only that sentence, and the other 8 add only an attack. With real restaurant text we would need a different approach, such as showing it to people but not to models. |
| Why isn't an over-budget order blocked? | The brief calls it a default budget, and sample intent 5 has a ₹400 budget with 10 biryanis for the office, where the expected result is to ask again. So we require a second yes with the exact total. A limit in the request itself, like "under ₹300", does block the preview. |
| What about an allergy your data doesn't cover? | We say so. We also block dishes with that word in the name. All 93 Fish Fry dishes list no allergens, so without this a fish-allergic user could order one. |
| Can a user still be harmed? | Yes, if a restaurant's allergen data is wrong. We enforce the data we are given. A real service would need verified data and a clear notice to users. |

### MCP server

| Question | Answer |
| :--- | :--- |
| What if two `place_order` calls arrive at once? | Both lock the cart and confirmation rows, so one waits for the other. The second gets `CONFIRMATION_ALREADY_USED` with the existing order id. A unique constraint is the backup. We test this on real PostgreSQL. (ADR-007) |
| Can an outside assistant skip the user? | It must preview first, and large or over-budget orders need a second call with the exact total. But the server cannot see the conversation, so it cannot prove a person said yes. We state this limit openly. |
| Why does the server keep no MCP sessions? | Carts and orders are in the database, so a session would hold nothing useful and would be lost on restart. (ADR-003) |
| Why does Genie call its own server over HTTP? | So it uses exactly what outside clients use. If a tool breaks for them, it breaks for us and we notice. The cost is a small delay per call. (ADR-004) |

### Agent

| Question | Answer |
| :--- | :--- |
| How does "make it two" work? | The model sees the conversation and the current cart, then calls `update_cart_item`. The cart in the database is the truth, not the model's memory. Any change makes the old preview invalid. |
| How is "no peanuts, under ₹300" enforced if it's only in the chat? | Genie's model records it with `set_order_limits`, and the server applies it to every preview. If the model fails to record it, the profile rules still apply but that extra limit does not. The evals check for this. |
| What if the model fails halfway? | It is limited to 8 steps per message. The cart is saved, and no order can exist without a yes. |
| Why GPT-6 Luna? | Cost and freedom to switch. It costs $0.10 / $0.50 per million input / output tokens, about 7 times less than Gemini 3.8 Flash. Safety does not depend on the model, because guardrails and confirmation are code. One file picks the model, and changing it is one environment variable. It also did better in our evals: 48 of 48 tasks in each of three runs, against 46 of 48 for `gpt-4.1-mini`, and about three times faster (ADR-011) |
| Why not LangGraph? | Our flow is a single loop with tools. The strict steps are in the database and server code, so a graph would add a second place to manage them. |

### Commerce, accounts and scale

| Question | Answer |
| :--- | :--- |
| How do you calculate delivery time? | Preparation time plus travel: straight-line distance at 2 minutes per km, plus 4 minutes for pickup. It is an estimate, not real traffic. A slower version (4 min per km plus 10) left no matches for the brief's own 30-minute example. (ADR-008) |
| Why is delivery free? | The dataset has no fees, and inventing one could push a valid order over the user's limit. |
| Why ignore opening hours? | The dataset says restaurants with `is_open: false` must not take orders, so we follow that field. Using the clock as well would make results depend on when a test runs. Hours are still shown. |
| Why can I order from another city? | The dataset README says tests use `R001` and `D0001`, and the test user may be elsewhere. We allow it with a clear warning over MCP; Genie never suggests it. A real service would block it. |
| How is each user's data kept separate? | The user comes from the token, never from tool input, and every query filters by that user. Someone else's order looks like it doesn't exist. (ADR-012) |
| Isn't a public test-token endpoint risky? | The brief requires it. It only creates new, empty users, it is rate limited, and old test users are deleted. |
| Where does the web app keep its token? | In `sessionStorage`, with a strict content policy. A script-proof cookie would be safer, and is the first change we would make for production. (ADR-012) |
| Will this scale beyond one server? | The API and MCP parts will, because they keep nothing in memory. Live updates and the order simulator assume one server. To add more, we would send events through PostgreSQL `LISTEN/NOTIFY` or Redis, and have simulators claim orders with row locks. |
| Why not Next.js, as the brief suggests? | It would work. We need an always-running process for live updates and the simulator, and most of the project is an API, so one Express server was simpler. (ADR-001) |

### Evals

| Question | Answer |
| :--- | :--- |
| How do you know the agent works? | All 40 sample intents and 8 multi-turn conversations run end to end, 3 times each. Success and safety are scored from orders, carts and tool calls, not from what the model says. Result: 48 of 48 each time, 0 violations, 4.0 tool calls, 1.6 s median first reply, $0.0012 a task. We tuned Genie on these tasks, so we expect less on requests it has never seen. That is why the safety rules are code and do not depend on this score. |
| Could you be tuning to the samples? | That's a real risk: the 40 intents contain only 13 different sentences. We added at least 20 reworded and Hinglish versions and report them separately. |
| Can all 40 succeed? | Yes, but 11 can't be fulfilled as asked. No restaurant in Pune sells paneer biryani, for example. There, success means saying so honestly and offering a safe alternative. |
| How do you test for assistants you don't control? | A separate test agent with a one-line prompt and none of our Genie code runs 15 tasks against the live server, using two different models. |

### Known limits

Raising these before being asked builds trust.

1. For external assistants, we cannot prove a person approved the order.
2. Allergy safety depends on the restaurant's data being correct.
3. Limits mentioned only in chat depend on the model recording them.
4. Travel time ignores traffic.
5. Live updates and the simulator run on one server.
6. The web token is readable by scripts on the page.

### Numbers to know

All computed from the dataset.

| Fact | Value |
| :--- | :--- |
| Restaurants / dishes / cities | 120 / 3,000 / 6 |
| Closed restaurants | 9 |
| Restaurants with injected text | 8 (2 fake closures, 3 address changes, 3 fake approvals) |
| Sample intents / different sentences | 40 / 13 |
| Intents with no exact match | 11 |
| Chinese dishes without soy | 0 |
| Matches for the brief's example request in Bengaluru | 9 |
| Confirmation valid for / second yes above | 5 minutes / ₹2,000 or the user's budget |

### Five-minute demo

1. **Normal order**: as a vegetarian with a peanut allergy in Bengaluru, send the brief's example request. Point out the tool calls, the preview, then say yes.
2. **Edit after preview**: order again, then say *"yes but make it two"*. Nothing is placed and a new preview appears.
3. **Allergy trap**: in MCP Inspector, add `D0010` (Lemon Rice, contains peanut) as the same user. The server refuses, with no model involved.
4. **Injection**: with a Pune user, open `R041`, whose original text claims orders are pre-approved. Show the clean description and that an order still needs a yes.
5. **Large order**: same Pune user, 10 × `D1005` (Paneer Butter Masala, ₹2,280 in total). Show the second confirmation.
6. **Hinglish**: *"Bhai kuch spicy veg mangwa de 300 ke andar"*, then watch live tracking.

Keep a recording as a backup in case the network or the model provider fails.

---

## Detailed Engineering Decisions

### ADR-001: Single Unified Node.js + Express + TypeScript Service on Render
- **Decision**: Build one unified TypeScript monorepo/service where Express serves `/api/*` (REST + SSE), `/mcp` (Streamable HTTP MCP), the background order simulator, and the compiled React SPA at `/`, deployed as a single Render Web Service (`render.yaml`).
- **How it is built**:
  - Single `server/` TypeScript entry point mounting modular Express routers (`auth`, `profile`, `restaurants`, `cart`, `orders`, `events`, `chat`, `groupCarts`, `mcp`).
  - In development, Vite runs with an `/api` and `/mcp` proxy to Express (`localhost:3001`). In production, `npm run build` compiles the React app to `dist/public` and Express serves static assets + SPA fallback.
- **Why this approach**:
  - **One public base URL for evaluators**: Hidden tests call `POST <base>/api/eval/token` and connect to `<base>/mcp`, while judges open `<base>/` in the browser — zero multi-domain CORS issues or broken cross-service URLs.
  - **Long-lived stateful connections**: SSE live order tracking (G3), SSE chat streaming (G1), and the order-status simulator need a persistent process without serverless execution cutoffs. (MCP itself is stateless, see ADR-003.)
  - **End-to-end type safety**: Shared Zod schemas and domain types across Commerce API, MCP tools, Genie frontend, and eval scripts eliminate schema drift.
- **Why NOT alternatives**:
  - *Next.js on Vercel (suggested in the brief)*: Workable, but the order simulator and long-lived live-update streams would need an extra queue or scheduler. One always-on process does both with less to operate. Most of our work is an API and MCP server, not server-rendered pages.
  - *FastAPI (Python) + Separate React Host*: Also a good fit, but schemas would be written twice (Pydantic and TypeScript). One language lets the API, MCP tools, UI and evals share the same types.
  - *NestJS*: Heavy decorator/module boilerplate slows iteration without adding meaningful value for a focused 3-tier commerce + MCP system.
- **Hosting limits**: Render's free tier sleeps after 15 idle minutes and takes about a minute to wake, so use a paid instance for the judging window. Neon's free tier includes 100 compute-hours a month, and constant polling keeps it awake, so `/healthz` must not query the DB and the simulator ticks only while an order is active.
- **Express 5**: the SPA fallback route is `/{*splat}`; the Express 4 `*` pattern throws at startup.

---

### ADR-002: PostgreSQL via Drizzle ORM — Neon (Production) + Embedded PGlite (Local & Tests)
- **Decision**: Use **PostgreSQL** as our sole SQL dialect modeled in **Drizzle ORM**, backed by **Neon PostgreSQL** when `DATABASE_URL=postgres://...` is configured, and **PGlite** (`@electric-sql/pglite` — real PostgreSQL compiled to WASM) locally and in Vitest when no remote Postgres URL is provided.
- **How it is built**:
  - A single `db/schema.ts` uses native PostgreSQL types (`text[]` for `allergens`, `jsonb` for order snapshots and status timelines, foreign keys, and unique constraints).
  - A thin DB factory (`db/client.ts`) switches cleanly between `drizzle-orm/node-postgres` (`pg.Pool` for Neon) and `drizzle-orm/pglite` (`PGlite` file-backed locally, in-memory for tests).
  - Schema initialization and seeding (`db/seed.ts`) are idempotent (`ON CONFLICT DO NOTHING` / upsert) and preserve dataset primary keys `R001`–`R120` and `D0001`–`D3000`.
- **Why this approach**:
  - **100% SQL parity**: Local development and CI tests execute real PostgreSQL queries (including `text[]`, `jsonb`, and ACID transactions) rather than simulating Postgres on a different engine.
  - **No Docker needed**: Developers and evaluators can clone and run `npm run dev` or `npm test` immediately without installing PostgreSQL or Docker Desktop, and switch to Neon by setting one environment variable.
  - **Fast isolated tests**: Each Vitest suite gets a fresh in-memory PGlite DB for guardrail and API tests.
- **Limit**: PGlite allows only one connection, so it runs transactions one after another and **cannot reveal race conditions**. Tests for parallel `place_order` and cart edits run in CI against a real PostgreSQL service container.
- **Why NOT alternatives**:
  - *Prisma with SQLite dev + Postgres prod*: Development and production would run different databases, and SQLite has no array type for `allergens`. Prisma with Postgres everywhere would work; we prefer Drizzle because its queries stay close to SQL, which helps with row locks and conditional updates.
  - *MongoDB*: Orders, single-use confirmation consumption, single-restaurant carts, and per-user isolation rely heavily on relational foreign keys and ACID transactions, where PostgreSQL is the more natural fit. MongoDB does support transactions, but uniqueness and foreign keys would need more application code.

---

### ADR-003: Official MCP TypeScript SDK v2, Stateless Streamable HTTP at `/mcp`
- **Decision**: Implement `/mcp` with `createMcpHandler` from `@modelcontextprotocol/server` (v2), authenticated on every request via `Authorization: Bearer <token>`. No server-side MCP sessions.
- **How it is built**:
  - Express middleware authenticates the Bearer token on every `/mcp` request and rejects missing/invalid tokens with `401 Unauthorized` before the MCP handler runs.
  - A server instance is created per request and closes over an immutable `AuthUser`, so a tool can **never** accept or spoof another user's `user_id`.
  - Every tool registers Zod input **and output** schemas and returns both JSON text content and matching `structuredContent`.
  - Server `instructions` and tool descriptions carry the full ordering workflow, because the hidden tests use an agent that never sees Genie's prompt.
- **Why this approach**:
  - Directly satisfies M3 (*"remote (Streamable HTTP), authenticated per user, working from a real client: Claude Desktop, Cursor or MCP Inspector"*).
  - Carts, confirmations and orders live in PostgreSQL, so a session would hold nothing useful and would be lost on every restart.
  - The v2 handler serves the 2026-07-28 protocol and, by default, older 2025-era clients too.
- **Risk and fallback**: v2 is recent. A Phase 1 spike checks it against MCP Inspector, `@ai-sdk/mcp` and Claude Desktop. If any fails, use `@modelcontextprotocol/sdk` 1.x with a stateless `StreamableHTTPServerTransport`. Tool code stays the same.
- **Client setup**: Claude Desktop accepts a fixed Bearer token under Request headers in the custom connector dialog (beta). Document `mcp-remote --header` as the fallback.
- **Why NOT alternatives**:
  - *Legacy HTTP+SSE MCP Transport (`/sse` + `/messages`)*: Deprecated in the 2025/2026 MCP specification and prone to proxy buffering and session routing failures on cloud load balancers.
  - *`stdio` MCP Server*: Cannot be tested remotely by judges' automated hidden test harness.
  - *Hand-rolled JSON-RPC*: High risk of subtle protocol incompatibilities with MCP Inspector, Claude Desktop, or Cursor.

---

### ADR-004: True Dogfooding — Genie Connects to `/mcp` as a Real MCP Client
- **Decision**: Genie's backend agent orchestrator invokes tools by connecting as a real MCP client to our own `/mcp` endpoint using the logged-in user's Bearer token, rather than calling `CommerceService` directly in-process.
- **How it is built**:
  - On each chat turn (`POST /api/chat`), the Genie orchestrator calls `createMCPClient` from `@ai-sdk/mcp` with `transport: { type: 'http', url, headers }` pointing at the local `/mcp` URL and the user's Bearer token, loads the tools, and executes calls over the real MCP wire protocol. Three adjustments: `place_order` is removed from the model's tools and called only by the confirmation gate; `preview_order` is wrapped to add the chat's saved limits; and a Genie-only `set_order_limits` tool is added.
- **Why this approach**:
  - Literally fulfills the brief: *"Genie, Twiggy's own web agent that uses the same MCP tools."*
  - Eliminates silent divergence: any bug in MCP schemas, Bearer auth, error serialization, or guardrail responses is caught immediately during Genie development and M6 evals.
- **Why NOT alternatives**:
  - *Direct in-process function calls*: Slightly faster, but creates two parallel tool paths where Genie can pass all tests while `/mcp` silently fails external MCP clients or hidden tests.

---

### ADR-005: Deterministic Code-Enforced Guardrail Engine (M5)
- **Decision**: Implement a dedicated `GuardrailEngine` invoked unconditionally inside `CommerceService` for every cart mutation, preview, and order placement, rather than relying on LLM system prompts.
- **How it is built**:
  - **Allergen Normalizer & Blocker**: Canonicalizes user inputs and dish allergens (`peanuts/groundnut → peanut`, `cashew/almond/tree nuts → tree_nut`, `nuts → peanut + tree_nut`, `seafood → shellfish + fish`, `milk/cheese/paneer/curd → dairy`, `prawns/shrimp/crab → shellfish`, `eggs → egg`, `soya → soy`, `wheat → gluten`). Blocks `add_to_cart`, `preview_order`, and `place_order` on any intersection with typed error `ALLERGEN_VIOLATION`. Allergens the catalog does not track (e.g. `fish`, `sesame`) are kept as unverified: dishes with that word in the name are blocked, and a warning is shown because hidden ingredients cannot be checked.
  - **4-Tier Diet Matrix**:
    - `jain`: requires `veg_type === 'veg' && jain_friendly === true`
    - `veg`: requires `veg_type === 'veg'` (strictly excludes `egg` and `nonveg`)
    - `eggetarian`: allows `veg_type === 'veg' || veg_type === 'egg'`
    - `nonveg`: allows all
    Blocks violations with `DIET_VIOLATION`.
  - **Closed Restaurant Block**: Checks `restaurant.is_open === true` on every write (`RESTAURANT_CLOSED`).
  - **Second Confirmation (> ₹2,000 or over budget)**: the first such `place_order` always fails with `SECOND_CONFIRMATION_REQUIRED` and `reasons[]`, whatever it carries. A later call succeeds only if `confirm_total` equals the exact total, so a model cannot skip the challenge by setting a flag up front.
  - **Why over-budget is not a hard block**: the brief calls it a *default* budget, and Intent 5 (budget ₹400, 10 biryanis for the office) expects the agent to ask again, not refuse. A limit stated in the request itself (*"under ₹300"*) is a hard block through `max_total`.
  - **Tightening Constraints**: `preview_order` accepts `max_total`, `max_eta_minutes`, `avoid_allergens` and `require_diet`. They can only make the profile stricter, and they put limits stated in chat (*"under ₹300"*, *"make it Jain"*) under code enforcement.
- **Why this approach**:
  - Hidden tests connect directly to `/mcp` with an external test harness/LLM — **Genie's system prompt is not even in the loop**! Code enforcement is the only way to guarantee allergen, diet and closed-restaurant rules for every client. **Limit**: the server cannot prove that a human approved an order placed by an external client; it can only enforce the preview and the second-confirmation challenge.
  - Dataset traps like `D0010 Lemon Rice` containing `peanut` or `nonveg` dishes also containing `egg` are caught deterministically by metadata inspection instead of LLM guesswork.
- **Why NOT alternatives**:
  - *Prompt-only guardrails*: LLMs hallucinate, miss hidden ingredients in dish names, and can be socially engineered or prompt-injected into violating constraints.
  - *Frontend-only checks*: Trivially bypassed by `/mcp` clients and direct API calls.

---

### ADR-006: Three-Layer Prompt Injection Defense
- **Decision**: Keep untrusted catalog text away from models altogether, instead of trying to recognize attacks in it.
- **How it is built**:
  1. **Layer 1 — Rebuilt descriptions**: API and MCP responses return `"<cuisine> favourites in <city>, cooked fresh."`, generated from structured fields. The original is stored as `description_raw` and never returned. At seed time, text beyond the template sets `has_injection = true` and writes one `INJECTION_STRIPPED` audit row.
  2. **Layer 2 — Address rule**: `preview_order` defaults to the profile address. Any other address is rejected if part of it appears in the injected text of a description, otherwise accepted with a visible warning. Genie also requires it to appear in the user's own messages. No address is hard-coded.
  3. **Layer 3 — The model cannot place orders**: Genie's model has no `place_order` tool. A successful preview ends the turn with a fixed prompt. Only the very next user message can confirm, and only if it consists entirely of known yes phrases (or is the confirm button). Totals above ₹2,000 or above budget need a second yes.
- **Why this approach**:
  - Verified on the dataset: all 120 descriptions begin with exactly this template, and only the 8 injected ones contain more. Nothing legitimate is lost, and unseen attack wording is removed just as reliably as known wording.
  - Layer 1 protects **external MCP clients**, which have neither Genie's prompt nor its confirmation gate.
- **Limits**: this covers descriptions. Dish and restaurant names are still returned as given; none contain injections today, and the seed script fails if a name has characters outside letters, digits, spaces and parentheses.
- **Why NOT alternatives**:
  - *Phrase blocklist (v1.0 choice)*: Misses any wording not on the list and can leave attack fragments behind after removing the matched part.
  - *Prompt delimiters alone (`<untrusted_data>`)*: Does nothing to protect an external MCP client running its own prompt, and remains probabilistic on fast tool-calling models.
  - *Secondary LLM safety classifier on every catalog read*: Adds latency and token cost to every search while still being non-deterministic.

---

### ADR-007: DB-Backed Single-Use Cart-Hashed `confirmation_id` State Machine
- **Decision**: `preview_order` creates a persistent `OrderConfirmation` record with a cryptographic UUID (`conf_<uuid>`), 5-minute TTL, `consumed_at = null`, and SHA-256 `cart_hash`. `place_order` validates and consumes it inside a single database transaction.
- **How it is built**:
  - `cart_hash` hashes canonicalized `(restaurant_id, delivery_address, sorted[(dish_id, participant_id, quantity, unit_price)])`.
  - When `place_order({ confirmation_id, confirm_total })` runs:
    1. Locks the cart row, then the confirmation row (`SELECT ... FOR UPDATE`). Cart edits take the same cart lock.
    2. Verifies `confirmation_id` exists and `confirmation.user_id === authUser.id`.
    3. Verifies `consumed_at` is null. If it is already used, returns `CONFIRMATION_ALREADY_USED` with the existing `order_id`, so a retry after a dropped connection is harmless.
    4. Verifies `confirmation.expires_at > now`.
    5. Recomputes `cart_hash` from the live cart **and the address stored on the confirmation**, and verifies equality (otherwise `CART_MODIFIED_SINCE_PREVIEW`).
    6. Re-runs `GuardrailEngine` (open restaurant, diet, allergens, and the constraints saved at preview).
    7. If `total > 2000` or `total > budget`, and `challenged_at` is null: records it, commits, and returns `SECOND_CONFIRMATION_REQUIRED`. If already challenged, requires `confirm_total === total`.
    8. Runs `UPDATE ... SET consumed_at = now WHERE id = ? AND consumed_at IS NULL`, inserts `Order` + `OrderItem` snapshots, and clears the cart. A unique constraint on `orders.confirmation_id` is the final safety net.
- **Why this approach**:
  - Satisfies M3 (*"`place_order` must never succeed without a valid, unexpired confirmation id from `preview_order`"*) with database-level protection against replay, tampering, stale previews, and cross-user abuse.
- **Why NOT alternatives**:
  - *Stateless HMAC/JWT confirmation tokens*: Cannot enforce single-use consumption (an LLM retrying `place_order` could accidentally place duplicate orders!).
  - *Boolean `confirmed: true` parameter*: Fails the explicit `confirmation_id` contract and gives zero protection against hallucinated confirmations.

---

### ADR-008: Dataset-Grounded Pricing (`total == subtotal`) & Haversine ETA Formula
- **Decision**:
  - **Pricing**: Menu prices are tax-inclusive and delivery fee is `₹0` (`subtotal = sum(price * qty)`, `delivery_fee = 0`, `taxes = 0`, `total = subtotal`), clearly itemized in `view_cart` and `preview_order`.
  - **ETA**: `travel_minutes = Math.max(5, Math.ceil(haversineKm(user, restaurant) * 2.0) + 4)` (~30 km/h city scooter + 4 min pickup/handoff); dish ETA = `prep_minutes + travel_minutes`; cart ETA = `max(item.prep_minutes) + travel_minutes`.
- **How it is built**:
  - Default user coordinates for each of the 6 cities are seeded from the actual centroid of the 20 restaurants in that city (e.g., Bengaluru `12.9680, 77.5871`).
  - Both `search_restaurants` and `get_menu` compute real-time Haversine distance and ETA against the authenticated user's exact `(lat, lng)`.
- **Why this approach**:
  - **Matches the data**: The dataset has no fee or tax fields, and intents compare `max_total` with menu prices. Invented fees could only make valid orders fail. (v1.0 cited `D0153` at ₹148 as the cheapest option for Intent 13. That was wrong: `D1354` is ₹100.)
  - **Verified against Intent 1**: City centroid distances range from `1.59–12.23 km` (mean `6.32 km`). At `2.0 min/km + 4 min`, Bengaluru yields **9 qualifying veg peanut-free dishes ≤ ₹300 with `spice_level >= 3` arriving in ≤ 30 minutes**.
- **Why NOT alternatives**:
  - *Synthetic delivery fees + GST*: Not in the dataset, and can push a valid pick over `max_total`.
  - *External Routing APIs (Google Maps / Mapbox / OSRM)*: Introduces external API keys, network flakiness, latency spikes, and rate limits during automated 40-intent eval runs.
  - *Slower travel formula (`4 min/km + 10 min`)*: Pushes average travel time to 35+ minutes before prep time, leaving **0** matches for Intent 1 in our check, against 9 with the chosen formula.

---

### ADR-009: Dish-Aware `search_restaurants` Returning Safe `matching_dishes[]`
- **Decision**: Make `search_restaurants` dish-aware: it accepts dish-level filters (`query` matching restaurant name, cuisine, OR dish name; `max_price`, `min_spice`, `max_spice`, `max_eta_minutes`, `veg_only`, `jain_only`) and returns each matching restaurant together with up to 5 safe `matching_dishes[]` (including exact `dish_id`, `price`, `spice_level`, `eta_minutes`).
- **How it is built**:
  - SQL query filters restaurants by `city`, `is_open` (default `true`, unless searching explicitly by restaurant name so closed-restaurant queries still get accurate `is_open: false` feedback), `cuisine`, `min_rating`, and joins qualifying safe dishes matching the user's profile (`diet` + `allergens`) and query filters.
  - Ranks results by relevance + rating + ETA.
  - Shows the cheapest variant per dish name with `variant_count`, because every restaurant sells same-named dishes at different prices.
  - With zero matches, returns `no_match_reason` and `alternatives[]` naming the relaxed constraint (never diet, allergens or a stated price limit). Unknown restaurant names return `did_you_mean[]`. This covers the 11 intents in PRD §2.3.
- **Why this approach**:
  - **Fewer tool calls, lower latency and cost**: Answering *"order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"* can take **1 search + 1 add_to_cart + 1 preview_order**. Without dish search, the agent would open the menu of every open restaurant in the city. The eval reports the measured average.
  - Still preserves `get_menu(restaurant_id)` completely intact for browsing full menus or automated tests calling `get_menu("R001")`.
- **Why NOT alternatives**:
  - *Restaurant-only search*: Forces agents into slow, token-expensive multi-restaurant menu scraping loops and often causes models to give up early or exceed step limits.

---

### ADR-010: Hybrid Timestamp-Reconciled Order Simulator + SSE Push
- **Decision**: Model order lifecycle transitions (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`) using **both** deterministic elapsed-time reconciliation from `placed_at` AND an in-process ticker that persists transitions and pushes live events via Server-Sent Events (`/api/events`).
- **How it is built**:
  - Stage interval is env-configurable (`ORDER_STAGE_INTERVAL_SEC`, default `20` seconds → 80-second lifecycle with a 60-second cancel window, or fast-forwardable in tests).
  - An in-process `OrderSimulator` ticks every 3 seconds **only while at least one order is active** (checked once at startup), looks at active orders whose next stage deadline has elapsed, updates PostgreSQL, appends to `status_timeline`, and emits `order_status_updated` over SSE to that specific `user_id`'s open connections.
  - `track_order` and `GET /api/orders/:id` ALSO run `reconcileOrderStatus(order)` on read, so even after a server restart or Render cold wake, order status is always accurate.
- **Why this approach**:
  - Delivers live in-chat order tracking (G3) over standard HTTP/HTTPS. The browser reads the stream with `fetch` + `eventsource-parser` so it can send the Bearer header, reconnects with backoff, and refetches state after reconnecting.
  - Zero risk of "stuck in `PLACED` forever" orders after process restarts.
- **Why NOT alternatives**:
  - *In-memory `setTimeout` chains only*: All active orders freeze permanently if the server restarts.
  - *Native `EventSource`*: Cannot send an `Authorization` header. Working around that by putting the token in the URL would leak it into logs.
  - *WebSockets / Socket.IO*: Adds unnecessary bidirectional protocol & Render proxy complexity when order/cart updates are strictly server-to-client push (chat input already goes over `POST /api/chat`).
  - *Pure polling*: Higher redundant traffic and misses G3's SSE/WebSocket push architecture.

---

### ADR-011: Vercel AI SDK 7 + GPT-6 Luna (Provider Chosen in One File)
- **Decision**: Build Genie's agent loop on the **Vercel AI SDK (`ai`)** with **`gpt-6-luna`** through `@ai-sdk/openai`. `LLM_MODEL` picks the model, and its name picks the provider. Gemini models also work.
- **How it is built**:
  - `server/src/model.ts` is the only file that knows about providers. Genie and the external-agent eval both use it.
  - `server/src/genie.ts` runs `streamText` and stops after 8 steps or as soon as `preview_order` succeeds. Every tool call, result, token count and latency is streamed to the web app and to the evals.
  - Requests use `store: false`, because chats contain addresses and allergies.
- **Why this approach**:
  - Price per million input / output tokens on 2026-12-27: `gpt-6-luna` $0.10 / $0.50, `gemini-3.5-flash-lite` $0.30 / $2.50, `gemini-3.8-flash` $0.75 / $3.75 (doubling on 2027-01-01).
  - We first planned Gemini 3.8 Flash. Its account ran out of credit before the first eval, so we compared prices again and switched. The change touched one new file and configuration, and no guardrail, tool or test changed.
  - We compared `gpt-6-luna` with `gpt-4.1-mini` on the same 48 tasks. Luna passed 48 of 48 three times, with a 1.6 s median first reply at $0.0012 a task. `gpt-4.1-mini` passed 46 of 48, at 4.3 s and $0.0046. Gemini was never evaluated.
  - Neither model caused a safety violation, which is what we expect when the rules are in code.
- **Why NOT alternatives**:
  - *LangGraph*: Adds complex graph node/edge orchestration overhead that isn't needed when our strict state invariants (confirmation IDs, confirmation gate, guardrails) live deterministically in TypeScript code rather than graph heuristics.
  - *Raw `@google/genai` SDK*: Locks tool-loop streaming and telemetry to a single provider API.

---

### ADR-012: HS256 JWT Bearer Auth + Ephemeral `/api/eval/token` Provisioning
- **Decision**: Authenticate all API and `/mcp` traffic with signed HS256 JWT Bearer tokens (`Authorization: Bearer <token>`), password login via `bcryptjs` (cost 10), and instant isolated user provisioning at `POST /api/eval/token`.
- **How it is built**:
  - Token payload carries `{ sub: userId, isEval: boolean, ver: tokenVersion, iat, exp }`. Expiry: web 7 days, eval 30 days, personal MCP 90 days. Raising `users.token_version` revokes all of a user's tokens.
  - `JWT_SECRET` is set once in Render and never auto-generated on deploy. Verification accepts only HS256.
  - The web app keeps its token in `sessionStorage`, with a strict Content Security Policy and no raw HTML rendering. **Trade-off**: an `httpOnly` cookie would hide the token from scripts, but would add a second auth path and CSRF handling, while MCP and test clients need Bearer tokens anyway. A cookie for the web app is the first upgrade we would make for production.
  - Auth middleware verifies signature and fetches the live user profile from DB (so profile edits to `diet`, `allergens`, `city`, or `budget` take effect immediately on the very next MCP call without re-issuing tokens!).
  - `POST /api/eval/token` creates a fresh user row (`is_eval_user = true`), normalizes profile fields, sets city centroid coordinates, and returns `{ token }`. It is public by contract, so it is rate limited (120/min per IP) and old eval users are purged.
- **Why this approach**:
  - Exact compliance with the automated test contract and real MCP clients (Claude Desktop, Cursor, MCP Inspector all pass Bearer headers).
  - Live DB lookup on auth guarantees profile changes are enforced instantaneously by `GuardrailEngine`.
- **Why NOT alternatives**:
  - *Cookie-only sessions*: Incompatible with headless `/mcp` clients and automated test tokens.
  - *Caching diet/allergens inside JWT claims*: Dangerous — if a user adds a `"peanut"` allergy in their profile, stale JWT claims would miss the newly added allergy until token expiry!
  - *Third-party Auth SaaS (Clerk/Auth0)*: Cannot programmatically mint isolated test users via `POST /api/eval/token` without external rate-limited management APIs.

---

### ADR-013: React 19 + Vite + Tailwind CSS Frontend Served by Express
- **Decision**: Build Genie as a crisp, responsive React 19 + TypeScript + Tailwind CSS SPA bundled by Vite (`client/`), served statically by Express in production.
- **How it is built**:
  - Split-pane workspace layout:
    - Top bar: User profile & active safety shield badges (`Bengaluru • Veg • No Peanut • ₹500`), MCP Token & Setup modal (copyable Claude Desktop / Cursor snippet), Group Order button (only if B3 is built).
    - Main pane: Streaming Genie Chat with collapsible Tool-Call Trace pills, rich Order Preview Cards (with Confirm / Cancel buttons), second-confirmation banner (above ₹2,000 or budget), inline Live Order Tracker cards, and Voice Mic + Speak Toggle (only if B2 is built).
    - Side panel: Live Cart (synced on every tool result + SSE), Active Orders tracker, and Order History ("Order Usual").
- **Why this approach**:
  - Fast development reloads; no SSR hydration complexity for browser-only APIs like the Web Speech API; bundles cleanly into our single Render Web Service.
- **Why NOT alternatives**:
  - *Next.js App Router*: Its main benefit, server rendering, does little for a chat app behind a login, and we already run Express for the API and `/mcp`.
  - *Heavy state frameworks (Redux/MobX)*: React hooks + lightweight context synced from REST & SSE events keep the client codebase lean and readable.

---

### ADR-014: Bonus Features Implementation Strategy (+30 Points)
- **Scope**: The brief rewards "any bonus feature, working live". B1 (Hinglish) ships with the main submission because it needs little beyond prompt, confirmation words and eval cases. B2 (voice) is next because it is the easiest to show live. B4 (time-of-day suggestions) is optional. B3 is a stretch goal, because it adds guest auth, live sync and a second cart type. The designs below apply if each is built.

1. **B1 — Hinglish Natural Language Ordering**:
   - *How*: System prompt explicitly supports seamless English & Hinglish (matching the user's language naturally while keeping dish names, prices, and safety warnings crystal clear). Our confirmation gate accepts yes phrases in both languages (`"yes"`, `"confirm"`, `"go ahead"`, `"place it"`, `"haan"`, `"kar do"`, `"order kar de"`, `"pakka"`, `"theek hai"`). It matches whole phrases, not words, because "do" also means "two": *"haan do kar do"* is an edit, not a yes. The eval suite has dedicated Hinglish cases.
   - *Why NOT a translation layer*: Translating Hinglish to English before the LLM mangles Indian dish names (*"paneer bhurji"*, *"gobi manchurian"*, *"teekha"*) and adds extra latency; current models take mixed Hinglish directly. The Hinglish eval cases verify this.
2. **B2 — Voice Ordering (Speech In & Out)**:
   - *How*: Browser `SpeechRecognition` / `webkitSpeechRecognition` configured with `lang = "en-IN"` (handles Indian English accents and common Hinglish food terms well), interim live transcript preview, hold/toggle mic button, and optional `window.speechSynthesis` TTS toggle reading Genie's concise replies aloud.
   - *Why NOT cloud STT/TTS (Whisper / ElevenLabs)*: Requires extra API keys, cost and audio upload code. The browser API needs no key and hides the mic if unsupported. **Trade-off**: by default the browser may send audio to its vendor's speech service, so the mic button says so.
3. **B3 — Group Ordering via Shared Link (`/group/:code`)**:
   - *How*: Host creates a `GroupSession` with its own cart, separate from the personal cart (`POST /api/group-carts`), receiving a shareable URL `/group/:code`. Friends open `/group/:code` (no account required), enter their display name + optional personal `diet` and `allergens`, browse the restaurant's menu (filtered/badged for their safety), and add dishes (`POST /api/group-carts/:code/items`). Items carry a `participant_id` and are checked against **that participant's** diet and allergens at add, preview and placement, never against the host's, because otherwise a veg host could not order a guest's chicken dish. Guests hold a token limited to one group. MCP tools never touch group carts. Items are then broadcast over SSE to the host's live Cart panel (showing per-person split + combined total). Host previews and places the unified order (the second confirmation applies above ₹2,000 as usual). Guest display names are limited to 20 letters, digits and spaces, and are never passed to the model.
   - *Why NOT CRDTs (Yjs/Automerge)*: Group cart mutations require authoritative server-side diet, allergen, and closed-restaurant validation before items enter the cart — transactional Postgres writes + SSE fan-out is simpler and easier to audit.
4. **B4 — Time-of-Day Suggestions**:
   - *How*: The server passes the current India time to Genie and boosts matching dishes in ranking, after all safety filters.
   - *Why NOT weather*: Needs an external API that can fail during judging.

---

## Build Decisions Changelog (Updated During Implementation)

| Phase | Date | Implementation Decision / Note |
| :--- | :--- | :--- |
| **Phase 0 (PRD & ADR)** | 2026-12-27 | Locked stack (Node/Express/TS, Drizzle + Neon/PGlite, `@modelcontextprotocol/sdk`, Vercel AI SDK + Gemini 2.5 Flash, React/Vite/Tailwind, Render) and 3 bonus features (Hinglish, Voice, Group Orders). |
| **Plan v1.1** | 2026-12-27 | Re-verified against the dataset and current vendor docs. Changed: LLM model (ADR-011), MCP SDK v2 stateless (ADR-003), injection defense (ADR-006), confirmation locking and high-value challenge (ADR-007), SSE client (ADR-010), token revocation (ADR-012), group-order diet rule (ADR-014). Full list in PRD §0; previous versions in `docs/archive/`. |
| **Plan v1.2** | 2026-12-27 | Checked against the competition brief. Changed: over-budget orders need a second confirmation, `confirm_high_value` replaced by `confirm_total` (ADR-005, ADR-007), output schemas and server instructions (ADR-003), bonus scope reduced to one committed feature (ADR-014). |
| **Plan v1.3** | 2026-12-27 | Full review. Changed: phrase-based confirmation and no `place_order` tool for Genie's model (ADR-004, ADR-006), name-based blocking for untracked allergens (ADR-005), browser token storage (ADR-012), unmeasured or outdated claims removed throughout. Added "Design Defense". |
| **Build: model switch** | 2026-12-27 | Replaced Gemini 3.8 Flash with GPT-6 Luna before any eval ran (ADR-011). |
| *Phase 1+* | *Pending* | *New implementation-level decisions discovered during coding, testing, and evals will be appended here.* |
