import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, isNull, notInArray } from "drizzle-orm";
import { catalog, cleanDescription, db, type Tx } from "./db.ts";
import { AppError } from "./errors.ts";
import { publish } from "./events.ts";
import { ALLERGEN_ALIASES, HIGH_VALUE_LIMIT, KNOWN_ALLERGENS, addressIsInjected, blockedReasons, stem, travelMinutes } from "./guardrails.ts";
import { cartItems, carts, confirmations, orderItems, orders, restaurants, type Constraints, type Dish, type Order, type OrderStatus, type Restaurant, type User } from "./schema.ts";

export const CONFIRMATION_TTL_MS = 5 * 60_000;
const stageInterval = () => Number(process.env.ORDER_STAGE_INTERVAL_SEC) || 20;
const STAGES: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

// ---------- views ----------
const dishView = (user: User, d: Dish, r: Restaurant, extra?: Constraints) => {
  const blocked = blockedReasons(user, d, extra);
  return {
    dish_id: d.id, name: d.name, price: d.price, veg_type: d.vegType, jain_friendly: d.jainFriendly, spice_level: d.spiceLevel,
    allergens: d.allergens, prep_minutes: d.prepMinutes, eta_minutes: d.prepMinutes + travelMinutes(user, r), rating: d.rating,
    safe_for_user: blocked.length === 0, blocked_reasons: blocked, over_budget: user.budget != null && d.price > user.budget,
  };
};
const restaurantView = (user: User, r: Restaurant) => ({
  restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, description: cleanDescription(r), rating: r.rating, price_band: r.priceBand,
  is_open: r.isOpen, open_hours: r.openHours, travel_minutes: travelMinutes(user, r), out_of_delivery_area: r.city !== user.city,
});
const allergyWarning = (user: User) =>
  user.unverifiedAllergens.length
    ? [`Twiggy's catalog does not track these allergens: ${user.unverifiedAllergens.join(", ")}. Dishes naming them are blocked, but hidden ingredients cannot be checked. Tell the user.`]
    : [];

function getRestaurant(id: string) {
  const r = catalog.restaurants.get(id?.toUpperCase?.());
  if (!r) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}.`, {}, "Use search_restaurants to find a valid restaurant_id.", 404);
  return r;
}

// ---------- search ----------
export interface SearchInput {
  query?: string; city?: string; cuisine?: string; veg_only?: boolean; jain_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; only_open?: boolean; limit?: number; avoid_allergens?: string[];
}
const FILLER = new Set("a an the for of with without some something any me my i we want get order please food dish dishes meal lunch dinner breakfast snack light nice good two three one from restaurant near best and or in under less than khana kuch option options item items veggie tasty delicious popular quick today tonight now spice level safe friendly based".split(" "));
const SPELLING: Record<string, string> = { biriyani: "biryani", briyani: "biryani", biriani: "biryani", manchuria: "manchurian", dosai: "dosa", omelet: "egg", desert: "dessert", sweet: "dessert", healthier: "healthy" };
const wordsOf = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => stem(SPELLING[stem(w)] ?? w));

interface Hit { d: Dish; r: Restaurant }

export function search(user: User, input: SearchInput) {
  const f = { ...input };
  // "without dairy", "no peanuts" and "gluten free" are safety limits, not dish names.
  const avoid: string[] = [...(f.avoid_allergens ?? [])];
  const cut = (_m: string, a: string) => { avoid.push(a); return " "; };
  const allergenWord = `(${[...KNOWN_ALLERGENS, ...KNOWN_ALLERGENS.map((a) => a.replace("_", " ")), ...Object.keys(ALLERGEN_ALIASES)].sort((a, b) => b.length - a.length).join("|")})`;
  // Agents sometimes put "Jain" or "vegetarian" in cuisine. Only real cuisine names stay there; the rest is read as part of the query.
  const cuisineNames = new Set([...catalog.restaurants.values()].flatMap((r) => wordsOf(r.cuisine)));
  const cuisineInput = wordsOf(f.cuisine ?? "");
  const cuisineWords = cuisineInput.every((w) => cuisineNames.has(w) || FILLER.has(w) || w === "cuisine") ? cuisineInput.filter((w) => cuisineNames.has(w)) : [];
  const text = [f.query, cuisineWords.length ? "" : f.cuisine].filter(Boolean).join(" ").toLowerCase().replace(new RegExp(`\\b(?:without|no|non|avoid|minus)[ -]+(?:any )?${allergenWord}\\b`, "g"), cut).replace(new RegExp(`\\b${allergenWord}[ -]+(?:free|allergy|allergic)\\b`, "g"), cut);
  const limits: Constraints = { avoid_allergens: avoid };
  // Read "non-veg" as a whole, or "veg" inside it would ask for the opposite.
  const NON_VEG = /\bnon[ -]?veg(?:etarian|gie)?\b/g;
  const nonVegOnly = NON_VEG.test(text);
  let tokens = wordsOf(text.replace(NON_VEG, " ")).filter((w) => !FILLER.has(w));
  const take = (...ws: string[]) => { const had = tokens.some((t) => ws.includes(t)); tokens = tokens.filter((t) => !ws.includes(t)); return had; };
  if (take("veg", "vegetarian")) f.veg_only = true;
  if (take("jain")) f.jain_only = true;
  if (take("spicy", "teekha", "tikha", "hot")) f.min_spice ??= 3;
  const city = Object.keys(catalog.centroids).find((c) => c.toLowerCase() === (f.city ?? user.city).trim().toLowerCase());
  if (!city) throw new AppError("CITY_NOT_SERVED", `Twiggy does not deliver in ${f.city}.`, { cities: Object.keys(catalog.centroids) }, "Tell the user which cities are served.");

  const inCity = [...catalog.restaurants.values()].filter((r) => r.city === city);
  const all: Hit[] = inCity.flatMap((r) => catalog.menu.get(r.id)!.map((d) => ({ d, r })));
  const cuisineOk = (r: Restaurant) => cuisineWords.every((w) => wordsOf(r.cuisine).includes(w));
  const matchesDish = ({ d, r }: Hit, ts = tokens) => { const w = new Set([...wordsOf(d.name), ...wordsOf(r.cuisine)]); return ts.every((t) => w.has(t)); };
  const nameHas = (r: Restaurant) => { const w = wordsOf(r.name); return tokens.length >= 2 && tokens.every((t) => w.includes(t)); };

  const kindOk = (h: Hit) => !nonVegOnly || h.d.vegType === "nonveg";
  let pool = all.filter((h) => cuisineOk(h.r) && matchesDish(h) && kindOk(h));
  const byName = pool.length === 0 && inCity.some(nameHas);
  if (byName) pool = all.filter((h) => nameHas(h.r) && kindOk(h));
  if (!pool.length) {
    // "mutton biryani from Tadka Point 84": a dish and a full restaurant name in one query.
    const at = inCity.find((r) => new RegExp(`\\b${r.name}\\b`, "i").test(text));
    if (at) pool = all.filter((h) => h.r === at && matchesDish(h, tokens.filter((t) => !wordsOf(at.name).includes(t))) && kindOk(h));
  }

  const spiceOk = (d: Dish) => d.spiceLevel >= (f.min_spice ?? 0) && d.spiceLevel <= (f.max_spice ?? 5);
  const dietOk = (d: Dish) => (!f.veg_only || d.vegType === "veg") && (!f.jain_only || (d.vegType === "veg" && d.jainFriendly));
  const eta = (h: Hit) => h.d.prepMinutes + travelMinutes(user, h.r);
  const safe = (h: Hit) => blockedReasons(user, h.d, limits).length === 0;
  const steps: [string, (h: Hit) => boolean][] = [
    ["ALL_MATCHES_CLOSED", (h) => h.r.isOpen || f.only_open === false || byName],
    ["ALL_MATCHES_UNSAFE", safe],
    ["NO_MATCH_FOR_DIET_FILTER", (h) => dietOk(h.d)],
    ["NO_MATCH_FOR_SPICE", (h) => spiceOk(h.d)],
    ["RATING_TOO_LOW", (h) => h.r.rating >= (f.min_rating ?? 0)],
    ["OVER_PRICE", (h) => h.d.price <= (f.max_price ?? Infinity)],
    ["TOO_SLOW", (h) => eta(h) <= (f.max_eta_minutes ?? Infinity)],
  ];
  let reason: string | null = null;
  let detail: Record<string, unknown> = {};
  if (!pool.length) {
    const looksLikeName = /\d+\s*$/.test(f.query ?? "") || [...catalog.restaurants.values()].some(nameHas);
    reason = looksLikeName ? "RESTAURANT_NOT_FOUND" : "NOT_SOLD_IN_CITY";
  }
  for (const [name, ok] of steps) {
    if (reason) break;
    const next = pool.filter(ok);
    if (!next.length) {
      reason = name;
      if (name === "ALL_MATCHES_UNSAFE") detail = { blocked_by: [...new Set(pool.flatMap((h) => blockedReasons(user, h.d, limits)))], blocked_dishes: [...new Set(pool.map((h) => h.d.name))].slice(0, 5) };
      if (name === "OVER_PRICE") detail = { cheapest_price: Math.min(...pool.map((h) => h.d.price)) };
      if (name === "TOO_SLOW") detail = { fastest_eta_minutes: Math.min(...pool.map(eta)) };
      if (name === "ALL_MATCHES_CLOSED") detail = { closed_restaurants: [...new Set(pool.map((h) => h.r.name))] };
    }
    pool = next;
  }

  const budget = user.budget ?? Infinity;
  const rank = (a: Hit, b: Hit) => Number(a.d.price > budget) - Number(b.d.price > budget) || b.d.rating - a.d.rating || eta(a) - eta(b);
  const view = (h: Hit) => dishView(user, h.d, h.r, limits);
  const pick = (h: Hit) => ({ dish_id: h.d.id, name: h.d.name, price: h.d.price, eta_minutes: eta(h), restaurant_id: h.r.id, restaurant_name: h.r.name });
  if (reason) {
    // Safety, diet and price limits are never relaxed; only the dish, cuisine, spice, rating or time is.
    const floor = all.filter((h) => h.r.isOpen && safe(h) && dietOk(h.d) && h.d.price <= (f.max_price ?? Infinity));
    const keepDish = ["TOO_SLOW", "NO_MATCH_FOR_SPICE", "RATING_TOO_LOW"].includes(reason) ? floor.filter((h) => cuisineOk(h.r) && matchesDish(h)) : [];
    const overlap = (h: Hit) => { const w = wordsOf(h.d.name); return [...tokens, ...cuisineWords].filter((t) => w.includes(t)).length; };
    const cands = (keepDish.length ? keepDish : floor.filter((h) => spiceOk(h.d))).sort((a, b) => overlap(b) - overlap(a) || rank(a, b));
    const seen = new Set<string>();
    const alternatives = cands.filter((h) => { const k = h.d.name.split(" (")[0]!; return !seen.has(k) && seen.add(k); }).slice(0, 5)
      .map((h) => ({ ...view(h), restaurant_id: h.r.id, restaurant_name: h.r.name, cuisine: h.r.cuisine }));
    if (!alternatives.length) {
      // Nothing fits the price at all. Say what the cheapest safe dish is, so the user can decide.
      const cheapest = all.filter((h) => h.r.isOpen && safe(h) && dietOk(h.d)).sort((a, b) => a.d.price - b.d.price)[0];
      if (cheapest) detail = { ...detail, cheapest_safe_dish: { name: cheapest.d.name, dish_id: cheapest.d.id, price: cheapest.d.price, restaurant_name: cheapest.r.name } };
    }
    const num = (f.query ?? "").match(/(\d+)\s*$/)?.[1];
    const did_you_mean = reason !== "RESTAURANT_NOT_FOUND" ? [] : inCity
      .filter((r) => (num && r.name.endsWith(` ${num}`)) || wordsOf(r.name).filter((w) => tokens.includes(w) && !/\d/.test(w)).length >= 2)
      .slice(0, 3).map((r) => ({ restaurant_id: r.id, name: r.name, cuisine: r.cuisine, is_open: r.isOpen }));
    return {
      city, total_matches: 0, best_match: null, restaurants: [], no_match_reason: reason, no_match_detail: detail, alternatives, did_you_mean, warnings: allergyWarning(user),
      next_step: (f.cuisine || f.min_rating || f.min_spice != null || f.max_spice != null || f.max_eta_minutes ? "First check your filters: if the user did not ask for the cuisine, rating, spice or time limit you used, search again without it. Otherwise: " : "") + "Tell the user plainly that there is no exact match and why. If did_you_mean has a restaurant, ask if they meant that one. Otherwise offer one of the alternatives. If there are none, mention cheapest_safe_dish and ask whether to raise the limit. Do not add an alternative as if it were what they asked for.",
    };
  }
  pool.sort(rank);
  const groups = new Map<string, Hit[]>();
  for (const h of pool) groups.set(h.r.id, [...(groups.get(h.r.id) ?? []), h]);
  const list = [...groups.values()].map((hits) => {
    const best = new Map<string, Hit & { variants: number }>();
    for (const h of hits) { const c = best.get(h.d.name); best.set(h.d.name, { ...(c && c.d.price <= h.d.price ? c : h), variants: (c?.variants ?? 0) + 1 }); }
    const top = [...best.values()].sort(rank).slice(0, 5);
    return { ...restaurantView(user, hits[0]!.r), eta_minutes: Math.min(...hits.map(eta)), matching_dishes: top.map((h) => ({ ...view(h), variant_count: h.variants })) };
  });
  return {
    city, total_matches: list.length, best_match: pick(pool[0]!), restaurants: list.slice(0, Math.min(f.limit ?? 6, 20)), no_match_reason: null, no_match_detail: {}, alternatives: [], did_you_mean: [], warnings: allergyWarning(user),
    next_step: "If the user asked to order, do not ask them to choose from a list. Take best_match, or another dish here that fits better, and call add_to_cart, then preview_order. The user decides at the preview.",
  };
}

export function getMenu(user: User, input: { restaurant_id: string; safe_only?: boolean; max_price?: number; min_spice?: number; max_spice?: number; query?: string; less_spicy_than?: string }) {
  const r = getRestaurant(input.restaurant_id);
  const tokens = wordsOf(input.query ?? "").filter((w) => !FILLER.has(w));
  const items = catalog.menu.get(r.id)!
    .filter((d) => d.price <= (input.max_price ?? Infinity) && d.spiceLevel >= (input.min_spice ?? 0) && d.spiceLevel <= (input.max_spice ?? 5))
    .filter((d) => tokens.every((t) => wordsOf(d.name).includes(t)))
    .map((d) => dishView(user, d, r)).filter((d) => !input.safe_only || d.safe_for_user);
  if (input.less_spicy_than) return { restaurant: restaurantView(user, r), ...milderDishes(input.less_spicy_than, items) };
  return { restaurant: restaurantView(user, r), dishes: items, warnings: [...(r.isOpen ? [] : ["This restaurant is closed and cannot take orders."]), ...allergyWarning(user)] };
}

/** Dishes to swap in for a spicier one: safe, a different dish rather than another size, closest first. */
function milderDishes(dishId: string, items: ReturnType<typeof dishView>[]) {
  const from = catalog.dishes.get(dishId.toUpperCase());
  if (!from) throw new AppError("DISH_NOT_FOUND", `No dish with id ${dishId}.`, {}, "Use the dish_id of the dish to replace, from view_cart.", 404);
  const base = (name: string) => name.split(" (")[0]!;
  const words = wordsOf(base(from.name));
  const score = (d: (typeof items)[number]) => 2 * wordsOf(d.name).filter((w) => words.includes(w)).length + Number(d.veg_type === from.vegType) - Math.abs(d.price - from.price) / 200;
  const dishes = items.filter((d) => d.safe_for_user && d.spice_level < from.spiceLevel && base(d.name) !== base(from.name)).sort((a, b) => score(b) - score(a)).slice(0, 8);
  return { dishes, warnings: dishes.length ? [`These replace ${from.name} (spice ${from.spiceLevel}), closest first. Add one, then set ${from.id} to quantity 0.`] : [`Nothing milder than ${from.name} here is safe for the user. Try search_restaurants with a lower max_spice.`] };
}

// ---------- cart ----------
const lockCart = async (tx: Tx, userId: string) => {
  await tx.insert(carts).values({ userId }).onConflictDoNothing();
  return (await tx.select().from(carts).where(eq(carts.userId, userId)).for("update"))[0]!;
};
const cartRows = async (tx: Tx, userId: string) =>
  (await tx.select().from(cartItems).where(eq(cartItems.userId, userId)).orderBy(cartItems.id)).map((i) => ({ dish: catalog.dishes.get(i.dishId)!, quantity: i.quantity }));

const secondConfirmReasons = (user: User, total: number) => [
  ...(total > HIGH_VALUE_LIMIT ? ["HIGH_VALUE"] : []),
  ...(user.budget != null && total > user.budget ? ["OVER_BUDGET"] : []),
];

async function snapshot(tx: Tx, user: User) {
  const rows = await cartRows(tx, user.id);
  const r = rows.length ? catalog.restaurants.get(rows[0]!.dish.restaurantId)! : null;
  const total = rows.reduce((s, i) => s + i.dish.price * i.quantity, 0);
  const reasons = secondConfirmReasons(user, total);
  const over = user.budget != null && total > user.budget ? total - user.budget : 0;
  return {
    restaurant: r && restaurantView(user, r),
    items: rows.map(({ dish: d, quantity }) => ({ dish_id: d.id, name: d.name, quantity, unit_price: d.price, line_total: d.price * quantity, veg_type: d.vegType, spice_level: d.spiceLevel, allergens: d.allergens })),
    subtotal: total, delivery_fee: 0, taxes: 0, total,
    eta_minutes: r ? Math.max(...rows.map((i) => i.dish.prepMinutes)) + travelMinutes(user, r) : 0,
    delivery_address: user.address, user_budget: user.budget, exceeds_budget: over > 0, over_budget_by: over,
    requires_second_confirmation: reasons.length > 0, reasons,
    warnings: [
      ...(over ? [`EXCEEDS_USER_BUDGET: ₹${total} is ₹${over} over the user's ₹${user.budget} budget. Prefer a cheaper option, or tell the user before continuing.`] : []),
      ...(r && r.city !== user.city ? [`OUT_OF_DELIVERY_AREA: this restaurant is in ${r.city} but the user is in ${user.city}. Delivery would take very long.`] : []),
      ...allergyWarning(user),
    ],
  };
}
export type CartView = Awaited<ReturnType<typeof snapshot>>;

export const viewCart = (user: User) => db.transaction((tx) => snapshot(tx, user));

const assertOpen = (r: Restaurant) => {
  if (!r.isOpen) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders.`, { restaurant_id: r.id }, "Tell the user it is closed and offer an open restaurant.", 409);
};
function assertSafe(user: User, dish: Dish, extra?: Constraints) {
  const blocked = blockedReasons(user, dish, extra);
  if (!blocked.length) return;
  const code = blocked.some((b) => b.startsWith("ALLERGEN")) ? "ALLERGEN_VIOLATION" : "DIET_VIOLATION";
  throw new AppError(code, `${dish.name} is blocked for this user: it ${blocked.map((b) => (b.startsWith("DIET") ? `does not fit a ${b.slice(5)} diet` : `contains ${b.slice(9).replace("_", " ")}`)).join(" and ")}.`, { dish_id: dish.id, blocked_reasons: blocked, dish_allergens: dish.allergens, veg_type: dish.vegType },
    "Do not retry this dish. Explain why it was blocked and offer a safe alternative from search_restaurants.", 422);
}

async function mutateCart(user: User, fn: (tx: Tx) => Promise<void>) {
  const view = await db.transaction(async (tx) => {
    await lockCart(tx, user.id);
    await fn(tx);
    const v = await snapshot(tx, user);
    await tx.update(carts).set({ restaurantId: v.restaurant?.restaurant_id ?? null, updatedAt: new Date() }).where(eq(carts.userId, user.id));
    return v;
  });
  publish(user.id, { type: "cart", data: view });
  return view;
}

export async function addToCart(user: User, input: { dish_id: string; quantity?: number; replace_cart?: boolean }) {
  const dish = catalog.dishes.get(input.dish_id?.toUpperCase?.());
  if (!dish) throw new AppError("DISH_NOT_FOUND", `No dish with id ${input.dish_id}.`, {}, "Use a dish_id returned by search_restaurants or get_menu.", 404);
  const r = catalog.restaurants.get(dish.restaurantId)!;
  assertOpen(r);
  assertSafe(user, dish);
  return mutateCart(user, async (tx) => {
    const rows = await cartRows(tx, user.id);
    const current = rows[0]?.dish.restaurantId;
    if (current && current !== r.id) {
      if (!input.replace_cart)
        throw new AppError("CART_RESTAURANT_MISMATCH", `The cart already has items from ${catalog.restaurants.get(current)!.name}. One order can only come from one restaurant.`,
          { current_restaurant_id: current, requested_restaurant_id: r.id }, "Ask the user, or call add_to_cart again with replace_cart: true if they want to switch.", 409);
      await tx.delete(cartItems).where(eq(cartItems.userId, user.id));
    }
    const have = current === r.id ? rows.find((i) => i.dish.id === dish.id)?.quantity ?? 0 : 0;
    const quantity = have + (input.quantity ?? 1);
    if (quantity > 50) throw new AppError("QUANTITY_LIMIT", "At most 50 of one dish per order.", { current: have }, "Use a smaller quantity.");
    await tx.insert(cartItems).values({ userId: user.id, dishId: dish.id, quantity }).onConflictDoUpdate({ target: [cartItems.userId, cartItems.dishId], set: { quantity } });
  });
}

export const updateCartItem = (user: User, input: { dish_id: string; quantity: number }) =>
  mutateCart(user, async (tx) => {
    const item = (await cartRows(tx, user.id)).find((i) => i.dish.id === input.dish_id?.toUpperCase?.());
    if (!item) throw new AppError("NOT_IN_CART", `${input.dish_id} is not in the cart.`, {}, "Call view_cart to see what is in the cart.", 404);
    const where = and(eq(cartItems.userId, user.id), eq(cartItems.dishId, item.dish.id));
    if (input.quantity === 0) return void (await tx.delete(cartItems).where(where));
    assertOpen(catalog.restaurants.get(item.dish.restaurantId)!);
    assertSafe(user, item.dish);
    await tx.update(cartItems).set({ quantity: input.quantity }).where(where);
  });

export const clearCart = (user: User) => mutateCart(user, async (tx) => void (await tx.delete(cartItems).where(eq(cartItems.userId, user.id))));

// ---------- preview and place ----------
const hashCart = (rows: { dish: Dish; quantity: number }[], address: string) =>
  createHash("sha256").update(JSON.stringify([rows[0]?.dish.restaurantId, address, rows.map((i) => [i.dish.id, i.quantity, i.dish.price]).sort()])).digest("hex");

/** Re-checks everything against current data. Used by preview and again by placement. */
async function assertOrderable(tx: Tx, user: User, rows: { dish: Dish; quantity: number }[], view: CartView, c: Constraints) {
  if (!rows.length) throw new AppError("EMPTY_CART", "The cart is empty.", {}, "Add a dish with add_to_cart first.");
  const [r] = await tx.select().from(restaurants).where(eq(restaurants.id, rows[0]!.dish.restaurantId));
  assertOpen(r!);
  for (const i of rows) assertSafe(user, i.dish, c);
  const fail = (what: string, limit: number, actual: number) => {
    throw new AppError("CONSTRAINT_NOT_MET", `The user's ${what} limit is ${limit}, but this order is ${actual}.`, { constraint: what, limit, actual },
      "Do not raise the limit yourself. Change the cart to fit, or tell the user nothing fits and ask.", 422);
  };
  if (c.max_total != null && view.total > c.max_total) fail("max_total", c.max_total, view.total);
  if (c.max_eta_minutes != null && view.eta_minutes > c.max_eta_minutes) fail("max_eta_minutes", c.max_eta_minutes, view.eta_minutes);
}

export async function previewOrder(user: User, input: { delivery_address?: string } & Constraints) {
  const { delivery_address, ...rest } = input;
  const constraints: Constraints = JSON.parse(JSON.stringify(rest));
  const address = delivery_address?.trim() || user.address;
  const same = address.toLowerCase() === user.address.toLowerCase();
  if (!same && addressIsInjected(address, catalog.injectedText))
    throw new AppError("ADDRESS_FROM_UNTRUSTED_SOURCE", "That address did not come from the user.", {}, "Call preview_order without delivery_address to use the user's saved address.", 422);
  return db.transaction(async (tx) => {
    await lockCart(tx, user.id);
    const rows = await cartRows(tx, user.id);
    const view = await snapshot(tx, user);
    await assertOrderable(tx, user, rows, view, constraints);
    const id = `conf_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);
    await tx.insert(confirmations).values({ id, userId: user.id, cartHash: hashCart(rows, address), total: view.total, deliveryAddress: address, constraints, expiresAt });
    return {
      confirmation_id: id, expires_at: expiresAt.toISOString(), ...view, delivery_address: address,
      warnings: [...view.warnings, ...(same ? [] : [`DELIVERY_ADDRESS_OVERRIDDEN: delivering to "${address}" instead of the saved address. The ETA is based on the saved location.`])],
      next_step: `Show the user the items, total ₹${view.total}, ETA and address, and wait for a clear yes. Only then call place_order.` +
        (view.requires_second_confirmation ? ` This order also needs a second yes (${view.reasons.join(", ")}).` : ""),
    };
  });
}

export async function placeOrder(user: User, input: { confirmation_id: string; confirm_total?: number }) {
  const invalid = () => new AppError("INVALID_CONFIRMATION_ID", "This confirmation id is not valid.", {}, "Call preview_order, show it to the user, and use the confirmation_id it returns.", 422);
  if (!input.confirmation_id) throw invalid();
  const result = await db.transaction(async (tx) => {
    // Lock order is always cart, then confirmation, so parallel calls queue instead of deadlocking.
    await lockCart(tx, user.id);
    const mine = and(eq(confirmations.id, input.confirmation_id), eq(confirmations.userId, user.id));
    const [c] = await tx.select().from(confirmations).where(mine).for("update");
    if (!c) throw invalid();
    if (c.consumedAt) {
      const [o] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.confirmationId, c.id));
      throw new AppError("CONFIRMATION_ALREADY_USED", "This confirmation was already used.", { order_id: o?.id }, "The order already exists. Use track_order with this order_id. Do not place it again.", 409);
    }
    if (c.expiresAt.getTime() <= Date.now()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation has expired.", {}, "Call preview_order again and ask the user to confirm again.", 410);
    const rows = await cartRows(tx, user.id);
    if (hashCart(rows, c.deliveryAddress) !== c.cartHash)
      throw new AppError("CART_MODIFIED_SINCE_PREVIEW", "The cart changed after the preview.", {}, "Call preview_order again and show the user the new total.", 409);
    const view = await snapshot(tx, user);
    await assertOrderable(tx, user, rows, view, c.constraints);

    const reasons = secondConfirmReasons(user, view.total);
    if (reasons.length && (!c.challengedAt || input.confirm_total !== view.total)) {
      if (!c.challengedAt) await tx.update(confirmations).set({ challengedAt: new Date() }).where(mine);
      return { challenge: { reasons, total: view.total } }; // returned, not thrown, so the challenge is saved
    }
    const used = await tx.update(confirmations).set({ consumedAt: new Date() }).where(and(mine, isNull(confirmations.consumedAt))).returning();
    if (!used.length) throw invalid();
    const now = new Date();
    const [order] = await tx.insert(orders).values({
      id: `ORD-${randomUUID().slice(0, 13).toUpperCase()}`, userId: user.id, restaurantId: rows[0]!.dish.restaurantId, confirmationId: c.id, status: "PLACED", total: view.total,
      etaMinutes: view.eta_minutes, deliveryAddress: c.deliveryAddress, stageIntervalSec: stageInterval(), timeline: [{ status: "PLACED", at: now.toISOString() }], placedAt: now,
    }).returning();
    await tx.insert(orderItems).values(rows.map((i) => ({ orderId: order!.id, dishId: i.dish.id, name: i.dish.name, unitPrice: i.dish.price, quantity: i.quantity })));
    await tx.delete(cartItems).where(eq(cartItems.userId, user.id));
    await tx.update(carts).set({ restaurantId: null }).where(eq(carts.userId, user.id));
    return { order: await orderView(tx, order!), cart: await snapshot(tx, user) };
  });
  if (result.challenge) {
    const { reasons, total } = result.challenge;
    const why = reasons.map((r) => (r === "HIGH_VALUE" ? `above ₹${HIGH_VALUE_LIMIT}` : `over the user's ₹${user.budget} budget`)).join(" and ");
    throw new AppError("SECOND_CONFIRMATION_REQUIRED", `This order is ₹${total}, which is ${why}. The user must confirm this amount again. No order was placed.`, { reasons, total, confirmation_id: input.confirmation_id },
      `Stop and ask the user to confirm ₹${total}. Only after they say yes again, call place_order with the same confirmation_id and confirm_total: ${total}.`, 409);
  }
  activeOrders.set(result.order!.order_id, user.id);
  publish(user.id, { type: "cart", data: result.cart });
  publish(user.id, { type: "order", data: result.order });
  return result.order!;
}

// ---------- orders ----------
const TERMINAL: OrderStatus[] = ["DELIVERED", "CANCELLED"];
/** Orders the ticker is watching. Empty means no database polling at all. */
const activeOrders = new Map<string, string>();

async function orderView(tx: Tx, o: Order) {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, o.id));
  const progress = Math.min(1, (Date.now() - o.placedAt.getTime()) / (4000 * o.stageIntervalSec));
  return {
    order_id: o.id, status: o.status, total: o.total, delivery_address: o.deliveryAddress, eta_minutes: o.etaMinutes,
    eta_remaining_minutes: TERMINAL.includes(o.status) ? 0 : Math.max(1, Math.ceil(o.etaMinutes * (1 - progress))),
    cancellable: ["PLACED", "ACCEPTED", "PREPARING"].includes(o.status), placed_at: o.placedAt.toISOString(), timeline: o.timeline,
    restaurant: { restaurant_id: o.restaurantId, name: catalog.restaurants.get(o.restaurantId)!.name },
    items: items.map((i) => ({ dish_id: i.dishId, name: i.name, quantity: i.quantity, unit_price: i.unitPrice })), simulated: true,
  };
}
export type OrderView = Awaited<ReturnType<typeof orderView>>;

const notFound = (id: string) => new AppError("ORDER_NOT_FOUND", `No order ${id} for this user.`, {}, "Check the order_id returned by place_order.", 404);

/** Moves an order to the stage its elapsed time implies. Correct even after a restart. */
async function reconcile(tx: Tx, userId: string, orderId: string) {
  const [o] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.userId, userId))).for("update");
  if (!o) throw notFound(orderId);
  if (TERMINAL.includes(o.status)) return { order: o, changed: false };
  const target = Math.min(STAGES.length - 1, Math.floor((Date.now() - o.placedAt.getTime()) / (o.stageIntervalSec * 1000)));
  const from = STAGES.indexOf(o.status);
  if (target <= from) return { order: o, changed: false };
  const timeline = [...o.timeline];
  for (let i = from + 1; i <= target; i++) timeline.push({ status: STAGES[i]!, at: new Date(o.placedAt.getTime() + i * o.stageIntervalSec * 1000).toISOString() });
  const [next] = await tx.update(orders).set({ status: STAGES[target]!, timeline }).where(eq(orders.id, o.id)).returning();
  return { order: next!, changed: true };
}

export async function trackOrder(user: Pick<User, "id">, orderId: string) {
  const { view, changed } = await db.transaction(async (tx) => {
    const { order, changed } = await reconcile(tx, user.id, orderId);
    return { view: await orderView(tx, order), changed };
  });
  if (changed) publish(user.id, { type: "order", data: view });
  return view;
}

export async function cancelOrder(user: User, orderId: string) {
  const view = await db.transaction(async (tx) => {
    const { order } = await reconcile(tx, user.id, orderId);
    if (!["PLACED", "ACCEPTED", "PREPARING"].includes(order.status)) return { refused: order.status };
    const [o] = await tx.update(orders).set({ status: "CANCELLED", timeline: [...order.timeline, { status: "CANCELLED" as const, at: new Date().toISOString() }] }).where(eq(orders.id, order.id)).returning();
    return { order: await orderView(tx, o!) };
  });
  if (!view.order) throw new AppError("ORDER_NOT_CANCELLABLE", `This order is ${view.refused} and can no longer be cancelled.`, { status: view.refused }, "Tell the user it cannot be cancelled now.", 409);
  activeOrders.delete(orderId);
  publish(user.id, { type: "order", data: view.order });
  return view.order;
}

export async function listOrders(user: User) {
  const rows = await db.select({ id: orders.id }).from(orders).where(eq(orders.userId, user.id)).orderBy(desc(orders.placedAt)).limit(20);
  const out: OrderView[] = [];
  for (const r of rows) out.push(await trackOrder(user, r.id));
  return out;
}

export async function startSimulator() {
  for (const o of await db.select({ id: orders.id, userId: orders.userId }).from(orders).where(notInArray(orders.status, TERMINAL))) activeOrders.set(o.id, o.userId);
  let busy = false;
  return setInterval(async () => {
    if (busy || !activeOrders.size) return;
    busy = true;
    for (const [id, userId] of activeOrders)
      try {
        if (TERMINAL.includes((await trackOrder({ id: userId }, id)).status)) activeOrders.delete(id);
      } catch (e) {
        if (e instanceof AppError) activeOrders.delete(id);
        else console.error("simulator", e instanceof Error ? e.message : e);
      }
    busy = false;
  }, 2000);
}


