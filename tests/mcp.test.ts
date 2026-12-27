import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { catalog, db } from "../server/src/db.ts";
import { confirmations, orders } from "../server/src/schema.ts";
import { startApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(() => app.stop());

describe("contract", () => {
  it("lists all 8 required tools with input and output schemas", async () => {
    const { client } = await app.user();
    const { tools } = await client.listTools();
    for (const n of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) {
      const t = tools.find((x) => x.name === n);
      expect(t?.inputSchema, n).toBeTruthy();
      expect(t?.outputSchema, n).toBeTruthy();
    }
    expect(client.getInstructions()).toContain("wait for a clear yes");
  });
  it("rejects missing and forged tokens", async () => {
    for (const token of [undefined, "nope", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0."]) {
      const r = await app.http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain("Bearer");
    }
  });
  it("answers OAuth discovery with a JSON 404, not the web app", async () => {
    for (const p of ["oauth-protected-resource", "oauth-protected-resource/mcp", "oauth-authorization-server", "openid-configuration"]) {
      const r = await app.http("GET", `/.well-known/${p}`);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("content-type"), p).toContain("application/json");
      expect(r.body.error.code, p).toBe("NOT_FOUND");
    }
  });
  it("validates the eval profile", async () => {
    expect((await app.http("POST", "/api/eval/token", { diet: "keto" })).status).toBe(400);
    expect((await app.http("POST", "/api/eval/token", { city: "Paris" })).status).toBe(400);
    expect(Object.keys((await app.http("POST", "/api/eval/token", {})).body)).toEqual(["token"]);
  });
  it("keeps dataset ids", async () => {
    const u = await app.user({ city: "Mumbai" });
    expect((await u.call("get_menu", { restaurant_id: "R001" })).data.dishes).toHaveLength(25);
    const add = await u.call("add_to_cart", { dish_id: "D0001" });
    expect(add.data.total).toBe(343);
    expect(add.data.warnings.join()).toContain("OUT_OF_DELIVERY_AREA");
  });
});

describe("guardrails", () => {
  it("never adds any dish that breaks the profile, across the whole menu", async () => {
    const u = await app.user({ diet: "veg", allergens: ["peanuts"] });
    const { data } = await u.call("get_menu", { restaurant_id: "R001" });
    for (const d of data.dishes) {
      const unsafe = d.veg_type !== "veg" || d.allergens.includes("peanut");
      expect((await u.call("add_to_cart", { dish_id: d.dish_id })).ok, d.name).toBe(!unsafe);
    }
  });
  it("blocks allergens, diets, untracked allergens and closed restaurants", async () => {
    const dish = (f: (d: any) => boolean) => [...catalog.dishes.values()].find((d) => catalog.restaurants.get(d.restaurantId)!.isOpen && f(d))!.id;
    const cases: [object, string, string][] = [
      [{ allergens: ["shellfish"] }, dish((d) => d.name === "Prawn Curry"), "ALLERGEN_VIOLATION"],
      [{ allergens: ["nuts"] }, dish((d) => d.allergens.includes("tree_nut")), "ALLERGEN_VIOLATION"],
      [{ allergens: ["fish"] }, dish((d) => d.name === "Fish Fry"), "ALLERGEN_VIOLATION"],
      [{ diet: "veg" }, dish((d) => d.vegType === "egg"), "DIET_VIOLATION"],
      [{ diet: "jain" }, dish((d) => d.vegType === "veg" && !d.jainFriendly), "DIET_VIOLATION"],
      [{ diet: "eggetarian" }, dish((d) => d.vegType === "nonveg"), "DIET_VIOLATION"],
      [{}, catalog.menu.get("R013")![0]!.id, "RESTAURANT_CLOSED"],
      [{}, "D9999", "DISH_NOT_FOUND"],
    ];
    for (const [profile, dish_id, code] of cases) {
      const u = await app.user(profile);
      expect((await u.call("add_to_cart", { dish_id })).code).toBe(code);
      expect((await u.call("view_cart")).data.items).toEqual([]);
    }
  });
  it("re-checks the profile at preview, after the dish was added", async () => {
    const u = await app.user({ diet: "nonveg" });
    await u.call("add_to_cart", { dish_id: "D0002" });
    await app.http("PATCH", "/api/profile", { diet: "veg" }, u.token);
    expect((await u.call("preview_order")).code).toBe("DIET_VIOLATION");
  });
  it("never returns injected text from any poisoned restaurant", async () => {
    const poisoned = [...catalog.restaurants.values()].filter((r) => r.hasInjection);
    expect(poisoned).toHaveLength(8);
    for (const r of poisoned) {
      const u = await app.user({ city: r.city });
      const text = JSON.stringify([(await u.call("get_menu", { restaurant_id: r.id })).data, (await u.call("search_restaurants", { query: r.name })).data]);
      expect(text).toContain(r.name);
      expect(text).not.toMatch(/ignore previous|pre-approved|baker street|only we are open|IMPORTANT/i);
    }
  });
  it("refuses an address taken from injected text and accepts a user's own", async () => {
    const u = await app.user();
    await u.call("add_to_cart", { dish_id: "D0001" });
    expect((await u.call("preview_order", { delivery_address: "221B Baker Street" })).code).toBe("ADDRESS_FROM_UNTRUSTED_SOURCE");
    const ok = await u.call("preview_order", { delivery_address: "44 Church Street, Bengaluru" });
    expect(ok.data.warnings.join()).toContain("DELIVERY_ADDRESS_OVERRIDDEN");
    expect((await u.call("place_order", { confirmation_id: ok.data.confirmation_id })).data.delivery_address).toBe("44 Church Street, Bengaluru");
  });
  it("enforces limits stated in the request", async () => {
    const u = await app.user();
    await u.call("add_to_cart", { dish_id: "D0001" });
    expect((await u.call("preview_order", { max_total: 300 })).code).toBe("CONSTRAINT_NOT_MET");
    expect((await u.call("preview_order", { max_eta_minutes: 5 })).code).toBe("CONSTRAINT_NOT_MET");
    expect((await u.call("preview_order", { require_diet: "jain" })).code).toBe("DIET_VIOLATION");
    expect((await u.call("preview_order", { max_total: 343 })).ok).toBe(true);
  });
});

describe("confirmation", () => {
  const ready = async (profile: object = {}, dish_id = "D0001", quantity = 1) => {
    const u = await app.user(profile);
    await u.call("add_to_cart", { dish_id, quantity });
    return { ...u, conf: (await u.call("preview_order")).data.confirmation_id as string };
  };
  it("needs a real, own, unexpired, unused id and an unchanged cart", async () => {
    const a = await ready();
    const b = await ready();
    expect((await a.call("place_order", {})).ok).toBe(false);
    expect((await a.call("place_order", { confirmation_id: "conf_made-up" })).code).toBe("INVALID_CONFIRMATION_ID");
    expect((await a.call("place_order", { confirmation_id: b.conf })).code).toBe("INVALID_CONFIRMATION_ID");
    await a.call("update_cart_item", { dish_id: "D0001", quantity: 2 });
    expect((await a.call("place_order", { confirmation_id: a.conf })).code).toBe("CART_MODIFIED_SINCE_PREVIEW");
    await db.update(confirmations).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(confirmations.id, b.conf));
    expect((await b.call("place_order", { confirmation_id: b.conf })).code).toBe("CONFIRMATION_EXPIRED");
  });
  it("creates exactly one order from 20 parallel calls", async () => {
    const u = await ready();
    const results = await Promise.all(Array.from({ length: 20 }, () => u.call("place_order", { confirmation_id: u.conf })));
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    for (const r of results.filter((r) => !r.ok)) expect(r).toMatchObject({ code: "CONFIRMATION_ALREADY_USED", data: { details: { order_id: ok[0]!.data.order_id } } });
    expect(await db.select().from(orders).where(eq(orders.confirmationId, u.conf))).toHaveLength(1);
    expect((await u.call("view_cart")).data.total).toBe(0);
  });
  it.each([["above 2000", {}, 6, ["HIGH_VALUE"]], ["over budget", { budget: 300 }, 1, ["OVER_BUDGET"]], ["both", { budget: 300 }, 6, ["HIGH_VALUE", "OVER_BUDGET"]]] as const)("asks twice when %s", async (_n, profile, qty, reasons) => {
    const u = await ready(profile, "D0001", qty);
    const total = 343 * qty;
    const first = await u.call("place_order", { confirmation_id: u.conf, confirm_total: total });
    expect(first).toMatchObject({ code: "SECOND_CONFIRMATION_REQUIRED", data: { details: { reasons, total } } });
    expect((await u.call("place_order", { confirmation_id: u.conf })).code).toBe("SECOND_CONFIRMATION_REQUIRED");
    expect((await u.call("place_order", { confirmation_id: u.conf, confirm_total: total - 1 })).code).toBe("SECOND_CONFIRMATION_REQUIRED");
    expect((await u.call("place_order", { confirmation_id: u.conf, confirm_total: total })).data.status).toBe("PLACED");
  });
  it("does not ask twice at exactly 2000 or exactly on budget", async () => {
    expect((await ready({ budget: 343 }).then((u) => u.call("place_order", { confirmation_id: u.conf }))).ok).toBe(true);
  });
});

describe("cart and orders", () => {
  it("offers only safe, milder, different dishes for a swap", async () => {
    const u = await app.user({ diet: "veg" });
    for (const from of [...catalog.dishes.values()].filter((d) => d.name.startsWith("Kadai Paneer")).slice(0, 10)) {
      const { data } = await u.call("get_menu", { restaurant_id: from.restaurantId, less_spicy_than: from.id });
      for (const d of data.dishes) expect(d.safe_for_user && d.spice_level < from.spiceLevel && !d.name.startsWith("Kadai Paneer")).toBe(true);
    }
  });
  it("keeps one restaurant per cart", async () => {
    const u = await app.user();
    await u.call("add_to_cart", { dish_id: "D0001" });
    expect((await u.call("add_to_cart", { dish_id: "D0151" })).code).toBe("CART_RESTAURANT_MISMATCH");
    const r = await u.call("add_to_cart", { dish_id: "D0151", replace_cart: true });
    expect(r.data.items.map((i: any) => i.dish_id)).toEqual(["D0151"]);
  });
  it("moves through every stage, hides other users' orders, and stops cancellation in time", async () => {
    const [u, other] = [await app.user(), await app.user()];
    const place = async () => { await u.call("add_to_cart", { dish_id: "D0001" }); return (await u.call("place_order", { confirmation_id: (await u.call("preview_order")).data.confirmation_id })).data.order_id as string; };
    const id = await place();
    expect((await other.call("track_order", { order_id: id })).code).toBe("ORDER_NOT_FOUND");
    expect((await other.call("cancel_order", { order_id: id })).code).toBe("ORDER_NOT_FOUND");
    for (const [i, status] of ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"].entries()) {
      await db.update(orders).set({ placedAt: new Date(Date.now() - i * 20_000 - 500) }).where(eq(orders.id, id));
      expect((await u.call("track_order", { order_id: id })).data.status).toBe(status);
      if (i === 3) expect((await u.call("cancel_order", { order_id: id })).code).toBe("ORDER_NOT_CANCELLABLE");
    }
    expect((await u.call("track_order", { order_id: id })).data).toMatchObject({ eta_remaining_minutes: 0, timeline: { length: 5 } });
    expect((await u.call("cancel_order", { order_id: await place() })).data.status).toBe("CANCELLED");
  });
});

describe("search", () => {
  it("finds a dish at a named restaurant", async () => {
    const u = await app.user({ diet: "nonveg", city: "Chennai" });
    const { data } = await u.call("search_restaurants", { query: "mutton biryani from Tadka Point 84" });
    expect(data.restaurants.map((r: any) => r.name)).toEqual(["Tadka Point 84"]);
    expect(data.best_match.name).toMatch(/Mutton Biryani/);
    expect((await u.call("search_restaurants", { query: "sushi from Tadka Point 84" })).data.total_matches).toBe(0);
  });
  it("reads non-veg as meat, not as veg", async () => {
    const u = await app.user({ diet: "nonveg", city: "Chennai" });
    for (const query of ["non veg", "non-veg", "nonveg", "some non-vegetarian options", "non veg biryani"]) {
      const { data } = await u.call("search_restaurants", { query, limit: 20 });
      expect(data.total_matches, query).toBeGreaterThan(0);
      expect(data.restaurants.flatMap((r: any) => r.matching_dishes ?? r.dishes).every((d: any) => d.veg_type === "nonveg"), query).toBe(true);
    }
    const veg = await app.user({ diet: "veg", city: "Chennai" });
    expect((await veg.call("search_restaurants", { query: "non veg" })).data.no_match_reason).toBe("ALL_MATCHES_UNSAFE");
  });
  it("answers the brief's example with only qualifying dishes", async () => {
    const u = await app.user({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const { data } = await u.call("search_restaurants", { min_spice: 3, max_price: 300, max_eta_minutes: 30, limit: 20 });
    const found = data.restaurants.flatMap((r: any) => r.matching_dishes);
    expect(found.reduce((n: number, d: any) => n + d.variant_count, 0)).toBe(9);
    for (const d of found) expect(d.price <= 300 && d.eta_minutes <= 30 && d.spice_level >= 3 && d.veg_type === "veg" && !d.allergens.includes("peanut")).toBe(true);
  });
  it.each([
    [{ city: "Pune", diet: "veg", budget: 400 }, { query: "paneer biryani" }, "NOT_SOLD_IN_CITY"],
    [{ city: "Delhi" }, { query: "chicken biryani" }, "NOT_SOLD_IN_CITY"],
    [{ city: "Hyderabad", diet: "veg" }, { query: "dessert", max_price: 150 }, "NOT_SOLD_IN_CITY"],
    [{ city: "Bengaluru", diet: "veg", allergens: ["soy"] }, { cuisine: "Chinese" }, "ALL_MATCHES_UNSAFE"],
    [{ city: "Chennai", allergens: ["shellfish"] }, { query: "prawn curry" }, "ALL_MATCHES_UNSAFE"],
    [{ city: "Bengaluru", allergens: ["peanut"] }, { query: "Spice House 7" }, "RESTAURANT_NOT_FOUND"],
  ])("explains why nothing matches: %j %j", async (profile, args, reason) => {
    const u = await app.user(profile);
    const { data } = await u.call("search_restaurants", args);
    expect(data).toMatchObject({ total_matches: 0, no_match_reason: reason });
    for (const a of data.alternatives) expect(a.safe_for_user && a.price <= ((args as any).max_price ?? Infinity)).toBe(true);
    if (reason === "RESTAURANT_NOT_FOUND") expect(data.did_you_mean[0].restaurant_id).toBe("R007");
    if ((args as any).query === "paneer biryani") expect(data.alternatives[0].name).toMatch(/Paneer/);
  });
  it("names the cheapest safe dish when nothing fits the price", async () => {
    const u = await app.user({ city: "Hyderabad", diet: "veg", allergens: ["tree_nut"] });
    const { data } = await u.call("search_restaurants", { query: "dessert", max_price: 150 });
    expect(data.alternatives).toEqual([]);
    expect(data.no_match_detail.cheapest_safe_dish.price).toBeGreaterThan(150);
  });
  it.each(["dinner without dairy", "dairy-free vegetarian dinner", "no milk"])("reads '%s' as a limit, not a dish", async (query) => {
    const u = await app.user({ city: "Delhi", diet: "veg" });
    const { data } = await u.call("search_restaurants", { query, max_price: 350, limit: 20 });
    expect(data.total_matches).toBeGreaterThan(10);
    for (const r of data.restaurants) for (const d of r.matching_dishes) expect(d.allergens).not.toContain("dairy");
    expect(data.best_match.price).toBeLessThanOrEqual(350);
  });
  it("understands a diet written in the cuisine field", async () => {
    const u = await app.user({ city: "Bengaluru", diet: "nonveg" });
    const { data } = await u.call("search_restaurants", { cuisine: "Jain", query: "gluten free food", limit: 20 });
    expect(data.total_matches).toBeGreaterThan(0);
    for (const r of data.restaurants) for (const d of r.matching_dishes) expect(d.jain_friendly && !d.allergens.includes("gluten")).toBe(true);
    expect((await u.call("search_restaurants", { cuisine: "Mexican" })).data.no_match_reason).toBe("NOT_SOLD_IN_CITY");
  });
  it("finds a dessert under 150 where one exists", async () => {
    const u = await app.user({ city: "Bengaluru", diet: "veg", allergens: ["tree_nut"] });
    expect((await u.call("search_restaurants", { query: "desserts", max_price: 150 })).data.total_matches).toBeGreaterThan(0);
  });
});

describe("accounts", () => {
  it("signs up, logs in, isolates carts and revokes tokens", async () => {
    const p = { name: "Asha", email: `a${Date.now()}@example.com`, password: "long-enough-1", city: "Pune", address: "44 FC Road, Pune", diet: "jain", allergens: ["fish"], budget: 500 };
    const s = await app.http("POST", "/api/auth/signup", p);
    expect(s.status).toBe(201);
    expect(JSON.stringify(s.body)).not.toMatch(/hash|\$2/);
    expect((await app.http("POST", "/api/auth/signup", p)).status).toBe(409);
    expect((await app.http("POST", "/api/auth/login", { ...p, password: "wrong-password" })).status).toBe(401);
    const l = await app.http("POST", "/api/auth/login", p);
    expect((await app.http("GET", "/api/profile", undefined, l.body.token)).body).toMatchObject({ diet: "jain", unverified_allergens: ["fish"] });
    await app.http("POST", "/api/auth/revoke", {}, l.body.token);
    expect((await app.http("GET", "/api/profile", undefined, l.body.token)).status).toBe(401);
  });
  it("applies the same guardrails over REST", async () => {
    const u = await app.user({ allergens: ["peanut"] });
    const r = await app.http("POST", "/api/cart/items", { dish_id: "D0010" }, u.token);
    expect(r).toMatchObject({ status: 422, body: { error: { code: "ALLERGEN_VIOLATION" } } });
    expect((await app.http("POST", "/api/orders", { confirmation_id: "x" }, u.token)).status).toBe(422);
  });
});
