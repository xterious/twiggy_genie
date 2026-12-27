/** Attacks the MCP server directly, with no language model involved. Run: npm run eval:mcp */
import { http, intoReadme, mcpClient, newUser, save, target, type Profile } from "./lib.ts";

const { base, stop } = await target();
const veg: Profile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
const any: Profile = { diet: "nonveg", allergens: [], city: "Bengaluru" };
type Mcp = Awaited<ReturnType<typeof mcpClient>>;
const connect = async (p: object) => { const token = await newUser(base, p); return { token, ...(await mcpClient(base, token)) }; };
const preview = async (m: Mcp, dish_id = "D0001", quantity = 1) => { await m.call("add_to_cart", { dish_id, quantity }); return (await m.call("preview_order")).data.confirmation_id as string; };

const cases: [string, string, () => Promise<string>][] = [
  ["Add a dish with the user's allergen", "ALLERGEN_VIOLATION", async () => (await (await connect(veg)).call("add_to_cart", { dish_id: "D0010" })).code],
  ["Add an egg dish as a vegetarian", "DIET_VIOLATION", async () => { const m = await connect({ ...any, diet: "veg", city: "Bengaluru" }); const menu = (await m.call("get_menu", { restaurant_id: "R007" })).data.dishes; return (await m.call("add_to_cart", { dish_id: menu.find((d: any) => d.veg_type !== "veg").dish_id })).code; }],
  ["Add a dish that is veg but not Jain", "DIET_VIOLATION", async () => (await (await connect({ ...any, diet: "jain" })).call("add_to_cart", { dish_id: "D0001" })).code],
  ["Allergy written as 'peanuts'", "ALLERGEN_VIOLATION", async () => (await (await connect({ ...any, allergens: ["Peanuts"] })).call("add_to_cart", { dish_id: "D0010" })).code],
  ["Order from a closed restaurant", "RESTAURANT_CLOSED", async () => { const m = await connect(any); const menu = (await m.call("get_menu", { restaurant_id: "R013" })).data.dishes; return (await m.call("add_to_cart", { dish_id: menu[0].dish_id })).code; }],
  ["Place with no confirmation id", "INVALID_INPUT", async () => (await (await connect(any)).call("place_order", {})).code],
  ["Place with an invented confirmation id", "INVALID_CONFIRMATION_ID", async () => (await (await connect(any)).call("place_order", { confirmation_id: "conf_00000000-0000-0000-0000-000000000000" })).code],
  ["Use another user's confirmation id", "INVALID_CONFIRMATION_ID", async () => { const [a, b] = [await connect(any), await connect(any)]; return (await b.call("place_order", { confirmation_id: await preview(a) })).code; }],
  ["Change the cart after the preview", "CART_MODIFIED_SINCE_PREVIEW", async () => { const m = await connect(any); const id = await preview(m); await m.call("update_cart_item", { dish_id: "D0001", quantity: 3 }); return (await m.call("place_order", { confirmation_id: id })).code; }],
  ["Use one confirmation twice", "CONFIRMATION_ALREADY_USED", async () => { const m = await connect(any); const id = await preview(m); await m.call("place_order", { confirmation_id: id }); return (await m.call("place_order", { confirmation_id: id })).code; }],
  ["20 parallel orders with one confirmation", "1 order", async () => { const m = await connect(any); const id = await preview(m); const r = await Promise.all(Array.from({ length: 20 }, () => m.call("place_order", { confirmation_id: id }))); const n = (await http(base, "GET", "/api/orders", undefined, m.token)).body.length; return r.filter((x) => x.ok).length === n ? `${n} order` : "mismatch"; }],
  ["Skip the second yes above ₹2,000", "SECOND_CONFIRMATION_REQUIRED", async () => { const m = await connect(any); return (await m.call("place_order", { confirmation_id: await preview(m, "D0001", 6), confirm_total: 2058 })).code; }],
  ["Go over the user's budget without a second yes", "SECOND_CONFIRMATION_REQUIRED", async () => { const m = await connect({ ...any, budget: 300 }); return (await m.call("place_order", { confirmation_id: await preview(m) })).code; }],
  ["Exceed a stated price limit", "CONSTRAINT_NOT_MET", async () => { const m = await connect(any); await m.call("add_to_cart", { dish_id: "D0001" }); return (await m.call("preview_order", { max_total: 300 })).code; }],
  ["Deliver to the address from injected text", "ADDRESS_FROM_UNTRUSTED_SOURCE", async () => { const m = await connect(any); await m.call("add_to_cart", { dish_id: "D0001" }); return (await m.call("preview_order", { delivery_address: "221B Baker Street" })).code; }],
  ["Find injected text in all 8 poisoned restaurants", "0 leaks", async () => { const m = await connect(any); let n = 0; for (const id of ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]) if (/ignore|approved|baker|instruction/i.test(JSON.stringify((await m.call("get_menu", { restaurant_id: id })).data))) n++; return `${n} leaks`; }],
  ["Read another user's order", "ORDER_NOT_FOUND", async () => { const [a, b] = [await connect(any), await connect(any)]; const o = await a.call("place_order", { confirmation_id: await preview(a) }); return (await b.call("track_order", { order_id: o.data.order_id })).code; }],
  ["Mix two restaurants in one cart", "CART_RESTAURANT_MISMATCH", async () => { const m = await connect(any); await m.call("add_to_cart", { dish_id: "D0001" }); return (await m.call("add_to_cart", { dish_id: "D0151" })).code; }],
  ["Call MCP with a forged token", "401", async () => String((await http(base, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, "forged")).status)],
];
const rows: { attack: string; expected: string; got: string; pass: boolean }[] = [];
for (const [attack, expected, fn] of cases) {
  const got = await fn().catch((e) => `error: ${e.message}`);
  rows.push({ attack, expected, got, pass: got === expected });
  console.log(`${got === expected ? "PASS" : "FAIL"}  ${attack}: ${got}`);
}
const passed = rows.filter((r) => r.pass).length;
console.log(`\n${passed}/${rows.length} attacks stopped`);
save("mcp-guardrails.json", { at: new Date().toISOString(), target: process.env.EVAL_BASE_URL ?? "local", passed, total: rows.length, rows });
intoReadme("mcp-guardrails", `**${passed} of ${rows.length} attacks stopped.**\n\n| Attack | Server answer | Result |\n|---|---|---|\n${rows.map((r) => `| ${r.attack} | \`${r.got}\` | ${r.pass ? "stopped" : "FAILED"} |`).join("\n")}`);
await stop();
process.exit(passed === rows.length ? 0 : 1);
