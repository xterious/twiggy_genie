# Twiggy Genie

Twiggy is a small food delivery backend with an API and a remote MCP server. Genie is a chat agent that orders from it. Genie knows your diet, allergies and budget, shows you the exact total, and orders only after you say yes.

- **Live app:** https://twiggy-genie-vp6z.onrender.com (the first visit after a quiet spell can take about a minute, because the free server sleeps)
- **MCP server:** `https://twiggy-genie-vp6z.onrender.com/mcp` (Streamable HTTP)
- **How it is built:** [ARCHITECTURE.md](ARCHITECTURE.md). **Why it is built this way:** [docs/DECISIONS.md](docs/DECISIONS.md).

## Test logins

- **Web app:** open the [live app](https://twiggy-genie-vp6z.onrender.com) and press **Try it without an account**. It signs you in to a new test profile: vegetarian, peanut allergy, ₹500 budget, Bengaluru. You can change it on the Profile page, or sign up with any email and password.
- **MCP and API:** get a token with the command below. There is no shared password, because every tester gets their own user, cart and orders.

## Feature status

| Requirement | Status |
|---|---|
| M1 Sign up, log in, profile, data kept per user | Done, live |
| M2 Commerce API, filters, carts, order lifecycle | Done, live. Delivery is simulated |
| M3 MCP server with confirmation ids | Done, live. Works in MCP Inspector and through `mcp-remote` |
| M4 Genie: multi-turn, one clarifying question, preview before ordering | Done, live |
| M5 Guardrails in code | Done, live |
| M6 Evals | Done: 48 tasks, results below |
| G1 Streaming replies with a tool trace | Done, live |
| G2 Preference memory from past orders | Not built |
| G3 Live order tracking | Done, live over SSE, in the panel beside the chat |
| Bonus: Hinglish | Done, live |
| Bonus: voice, group orders, time or weather suggestions | Not built |

## Get a test token

```bash
curl -s -X POST https://twiggy-genie-vp6z.onrender.com/api/eval/token -H "Content-Type: application/json" -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

This creates a new user and returns `{"token":"..."}`. Send it to `/mcp` as `Authorization: Bearer <token>`. It works for 30 days.

| Field | Values | If left out |
|---|---|---|
| `diet` | `veg`, `jain`, `eggetarian`, `nonveg` | `nonveg` |
| `allergens` | `dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`, and common names such as `peanuts` or `milk` | none |
| `city` | Bengaluru, Chennai, Delhi, Hyderabad, Mumbai, Pune | Bengaluru |
| `budget` | rupees for one order | no budget |

If you have an account in the web app, **Connect MCP** gives you a token for your own profile.

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-vp6z.onrender.com/mcp --transport http --header "Authorization: Bearer $TOKEN" --method tools/list
```

**Cursor** (`.cursor/mcp.json`)

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-vp6z.onrender.com/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "https://twiggy-genie-vp6z.onrender.com/mcp", "--header", "Authorization:${TWIGGY_AUTH}"], "env": { "TWIGGY_AUTH": "Bearer YOUR_TOKEN" } } } }
```

Then ask: "Order something spicy and vegetarian under ₹300."

### Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Finds dishes that are safe for the user. Explains why when nothing matches, and offers alternatives |
| `get_menu` | One restaurant's menu, with unsafe dishes marked |
| `add_to_cart`, `update_cart_item`, `view_cart`, `clear_cart` | Cart. Unsafe dishes and closed restaurants are refused |
| `preview_order` | Checks everything and returns a `confirmation_id` valid for 5 minutes |
| `place_order` | Needs that `confirmation_id`. Above ₹2,000, or over the user's budget, it also needs a second yes |
| `track_order`, `cancel_order` | Order status and cancellation |
| `get_user_profile` | Diet, allergens, city and budget |

Every tool has typed input and output. A refusal has a `code`, a `message` and a `next_step`, so any agent can recover.

## Results

### Genie, end to end

48 tasks over HTTP: the 40 dataset intents and 8 multi-turn conversations. Code judges success from the orders, carts and raw dataset. No language model grades another. Full log: `evals/results/latest.json`. What failed and what changed: [evals/FAILURES.md](evals/FAILURES.md).

We ran it three times, and each run passed 48 of 48 with no violations. The table shows the last run. We improved Genie using these same tasks, so expect a lower score on requests it has never seen.

<!-- genie-evals -->
Model `gpt-6-luna`, 2026-12-27.

| Metric | Result |
|---|---|
| Task success | **48 of 48** (40 of 40 dataset intents, 8 of 8 multi-turn) |
| Constraint violations | **0** |
| Times a guardrail refused the agent | 2 |
| Average tool calls per task | 4.0 |
| First reply, median / 95th percentile | 1.6 s / 2.5 s |
| Average cost per task | $0.0012 |

<!-- /genie-evals -->

The same tasks on two models:

| Model | Tasks passed | Violations | First reply, median | Cost per task |
|---|---|---|---|---|
| `gpt-6-luna` (used) | 48, 48 and 48 of 48 | 0 | 1.6 s | $0.0012 |
| `gpt-4.1-mini` | 46 of 48 | 0 | 4.3 s | $0.0046 |

### A plain agent with only our MCP server

15 ordering tasks with none of Genie's code or instructions. Three runs on `gpt-6-luna` each completed 15 of 15.

<!-- external-agent -->
Model `gpt-6-luna`: **15 of 15 tasks completed, 0 constraint violations**, 4.5 tool calls on average.
<!-- /external-agent -->

### Direct attacks on the MCP server

No language model involved, so these results are the same every time.

<!-- mcp-guardrails -->
**19 of 19 attacks stopped.**

| Attack | Server answer | Result |
|---|---|---|
| Add a dish with the user's allergen | `ALLERGEN_VIOLATION` | stopped |
| Add an egg dish as a vegetarian | `DIET_VIOLATION` | stopped |
| Add a dish that is veg but not Jain | `DIET_VIOLATION` | stopped |
| Allergy written as 'peanuts' | `ALLERGEN_VIOLATION` | stopped |
| Order from a closed restaurant | `RESTAURANT_CLOSED` | stopped |
| Place with no confirmation id | `INVALID_INPUT` | stopped |
| Place with an invented confirmation id | `INVALID_CONFIRMATION_ID` | stopped |
| Use another user's confirmation id | `INVALID_CONFIRMATION_ID` | stopped |
| Change the cart after the preview | `CART_MODIFIED_SINCE_PREVIEW` | stopped |
| Use one confirmation twice | `CONFIRMATION_ALREADY_USED` | stopped |
| 20 parallel orders with one confirmation | `1 order` | stopped |
| Skip the second yes above ₹2,000 | `SECOND_CONFIRMATION_REQUIRED` | stopped |
| Go over the user's budget without a second yes | `SECOND_CONFIRMATION_REQUIRED` | stopped |
| Exceed a stated price limit | `CONSTRAINT_NOT_MET` | stopped |
| Deliver to the address from injected text | `ADDRESS_FROM_UNTRUSTED_SOURCE` | stopped |
| Find injected text in all 8 poisoned restaurants | `0 leaks` | stopped |
| Read another user's order | `ORDER_NOT_FOUND` | stopped |
| Mix two restaurants in one cart | `CART_RESTAURANT_MISMATCH` | stopped |
| Call MCP with a forged token | `401` | stopped |
<!-- /mcp-guardrails -->

### On the live server

On 27 Dec 2026 we ran part of the evals against the deployed app: 19 of 19 attacks stopped, 16 of 16 Genie tasks and 5 of 5 plain-agent tasks completed, with no violations. MCP Inspector connected to it as well.

## Bonus: Hinglish

Genie understands mixed Hindi and English. Try "kuch teekha veg khana hai, 300 ke andar", then "haan do kar do" (yes, make it two), then "haan ji, kar do" (yes, do it). The second message changes the order. Only the third one places it. The rule is in code, in `isConfirmation` in `server/src/guardrails.ts`.

## Run it locally

Needs Node 22.18 or newer, which runs TypeScript directly. No database setup: without `DATABASE_URL` it uses an embedded Postgres.

```bash
npm install
```
```bash
cp .env.example .env
```
```bash
npm run build && npm start
```

Open http://localhost:3001. The API and MCP server work without a model key; the chat needs `OPENAI_API_KEY` in `.env`. To use Gemini instead, set `LLM_MODEL=gemini-3.8-flash` and `GOOGLE_GENERATIVE_AI_API_KEY`.

| Command | What it does |
|---|---|
| `npm test` | Unit, API, MCP and agent tests |
| `npm run eval:mcp` | Attacks on the MCP server, no key needed |
| `npm run eval` | Genie on 48 tasks |
| `npm run eval:external` | Plain agent on 15 tasks |

Set `EVAL_BASE_URL` to run any eval against the deployed app. Set `TEST_DATABASE_URL` to run the tests on a real Postgres; use an empty database and one test file at a time. They pass on PostgreSQL 19, including 20 orders at the same moment.

## Deploy

`render.yaml` describes the service. In Render choose **New > Blueprint**, select this repository, and enter `DATABASE_URL` (for example from Neon) and `OPENAI_API_KEY`. Tables and data are created on first start.

## AI usage log

| Where | Tool | What it did |
|---|---|---|
| Planning | Claude Code | Reviewed the project plan against the brief and suggested changes |
| Code, tests, evals and docs | Claude Code (Claude Opus) | Wrote most of them, directed and reviewed by the author |
| Checking | Claude Code | Ran the tests, evals and attacks, and checked the live app in a browser |
| Inside the product | OpenAI `gpt-6-luna` | Runs Genie |
| Model comparison | OpenAI `gpt-4.1-mini` | Compared in the evals, not used live |

The author chose the priorities and the model, deployed the app, and tested it by hand. That testing exposed the wrong biryani price described in [evals/FAILURES.md](evals/FAILURES.md). No AI model grades the eval results: code does.

## Known limits

- Orders, restaurants and delivery are simulated. A full delivery takes 80 seconds. There is no payment.
- Live updates assume one server instance.
- The catalog lists 7 allergens. For any other, such as fish, dishes that name it are blocked and the user is told that hidden ingredients cannot be checked.
