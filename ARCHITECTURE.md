# Architecture

One Node process serves the web app, the REST API, the MCP server and Genie. Postgres holds all state.

```mermaid
flowchart LR
  Web[Web app] -->|REST, live updates| API
  Web -->|chat| Genie
  Ext[Claude Desktop, Cursor, Inspector] -->|MCP + token| MCP
  Genie[Genie agent] -->|MCP + the user's token| MCP
  Genie --> LLM[GPT-6 Luna]
  API[REST API] --> Shop
  MCP[MCP server] --> Shop
  Shop[Commerce service + guardrails] --> DB[(Postgres)]
```

Every path to an order goes through the same commerce service. A rule added there holds for the web app, for Genie and for any outside agent.

## Where the code is

| File | Holds |
|---|---|
| `server/src/guardrails.ts` | Allergen and diet checks, what counts as a yes, delivery time, address check |
| `server/src/commerce.ts` | Search, menu, cart, preview, placement, tracking, simulator |
| `server/src/mcp.ts` | The MCP tools and the instructions every client receives |
| `server/src/genie.ts` | The agent loop, its prompt, and the confirmation step |
| `server/src/model.ts` | Which model and provider Genie uses |
| `server/src/auth.ts` | Accounts, test tokens, JWT |
| `server/src/db.ts`, `schema.ts` | Tables, first-start data load, in-memory catalog |
| `client/src` | React web app |
| `evals`, `tests` | Evals and tests |

## Placing an order

```mermaid
sequenceDiagram
  participant U as User
  participant A as Agent
  participant S as Twiggy
  A->>S: preview_order (with the user's limits)
  S->>S: Check open, diet, allergens, limits
  S-->>A: total and confirmation_id
  A->>U: Shows the total, asks for a yes
  U->>A: yes
  A->>S: place_order(confirmation_id)
  S->>S: Lock cart and confirmation, check all of it again
  alt above ₹2,000 or over budget
    S-->>A: SECOND_CONFIRMATION_REQUIRED
    A->>U: Asks again with the exact amount
    U->>A: yes
    A->>S: place_order(confirmation_id, confirm_total)
  end
  S-->>A: order
```

A confirmation id belongs to one user, lasts 5 minutes, works once, and is tied to a hash of the restaurant, address, dishes, quantities and prices. If the cart changes, the id stops working. Row locks and a unique constraint mean that 20 calls at the same moment create one order.

The id is in code because a prompt is a request and a transaction is a rule. A model that is confused, or tricked by text it has read, still cannot place an order that the user has not seen.

**Limit of this design.** For an outside client, the server can prove that a preview happened and that nothing changed. It cannot prove that a person said yes, because it only sees the client's calls. Inside Genie we close that gap.

## Genie

- Genie is a client of our own MCP server, using the user's token. It has no private access to orders.
- **The model never receives `place_order`.** After a preview, only the very next message can approve it. Code checks that message, then calls `place_order`. Any other message cancels the pending approval.
- The yes check matches whole phrases, not words. In Hinglish "do" means both "do it" and "two", so "haan do kar do" (yes, make it two) must not place the old order.
- Code writes the preview text, so the total shown is always the total charged.
- Limits the user states are saved with `set_order_limits`. Code adds them to every search and every preview, even if the model forgets.
- If the model guesses a cuisine that the user never mentioned and finds nothing, code searches again without it.
- Genie acts when there is something to search for. It asks one question when there is nothing to search for, when "it" refers to nothing, or when two readings give different orders.
- A turn stops after 8 steps or as soon as a preview succeeds.

## Guardrails

| Risk | What the code does |
|---|---|
| Allergen or diet | One function checks dishes in search, menu, cart, preview and placement |
| Instructions hidden in restaurant text | 8 restaurants have them. The raw text is never returned. The description is rebuilt from cuisine and city |
| Address taken from hidden text | Refused by the server. Genie also refuses any address the user did not type |
| Large or over-budget order | The first `place_order` is always refused, so the agent has to go back to the user |
| Closed restaurant | Refused when adding, previewing and placing |
| Another user's data | The user comes only from the token. Other people's orders look like they do not exist |

## Data

```mermaid
erDiagram
  users ||--o| carts : has
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : "added as"
  restaurants ||--o{ dishes : sells
  restaurants |o--o{ carts : "one per cart"
  users ||--o{ confirmations : previews
  confirmations ||--o| orders : "used once by"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  orders ||--o{ order_items : "copies name and price"
  users ||--o{ chat_sessions : has
```

- `users` holds the diet, allergens, budget and address. `confirmations` holds the cart hash, total, expiry and time used. `orders.confirmation_id` is unique, so the database itself refuses a second order from one confirmation.
- `security_audit_logs` records the restaurants whose descriptions contain injected text.
- The catalog (120 restaurants, 3,000 dishes) loads into Postgres on first start and is cached in memory, because it never changes. Search then takes about a millisecond.
- Users, carts, confirmations, orders and chats are always read from Postgres.
- Order status is worked out from the time since the order was placed. A restart cannot lose or delay a delivery.
- Delivery time is preparation time plus travel time from the distance between the restaurant and the city centre.

## Trade-offs: what we would change at scale

- Live updates use events inside one process. More than one instance would need Postgres `LISTEN/NOTIFY` or Redis.
- Search is in memory. A larger catalog would need a search index.
- Users have no exact location, so everyone in a city has the same travel time to a restaurant.
