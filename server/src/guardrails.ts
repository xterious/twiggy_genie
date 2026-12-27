import type { Constraints, Diet, Dish, Restaurant, User } from "./schema.ts";

export const HIGH_VALUE_LIMIT = 2000;
export const KNOWN_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];

export const ALLERGEN_ALIASES: Record<string, string[]> = {
  peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"], moongphali: ["peanut"], mungfali: ["peanut"],
  "tree nut": ["tree_nut"], "tree nuts": ["tree_nut"], tree_nuts: ["tree_nut"], cashew: ["tree_nut"], cashews: ["tree_nut"], almond: ["tree_nut"],
  almonds: ["tree_nut"], walnut: ["tree_nut"], walnuts: ["tree_nut"], pistachio: ["tree_nut"], nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"], curd: ["dairy"], butter: ["dairy"], ghee: ["dairy"],
  eggs: ["egg"], anda: ["egg"], soya: ["soy"], soybean: ["soy"], wheat: ["gluten"], maida: ["gluten"],
  prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], lobster: ["shellfish"], seafood: ["shellfish", "fish"],
};

/** Splits allergy input into ones the catalog tracks and ones it cannot verify. */
export function normalizeAllergens(input: string[]) {
  const all = new Set<string>();
  for (const raw of input) {
    const a = raw.toLowerCase().trim().replace(/-/g, " ").replace(/\s+/g, " ");
    if (!a || a === "none") continue;
    for (const v of ALLERGEN_ALIASES[a] ?? ALLERGEN_ALIASES[a.replace(/_/g, " ")] ?? [a.replace(/ /g, "_")]) all.add(v);
  }
  return { known: [...all].filter((a) => KNOWN_ALLERGENS.includes(a)), unverified: [...all].filter((a) => !KNOWN_ALLERGENS.includes(a)) };
}

export function normalizeDiet(input: string): Diet | null {
  const d = input.toLowerCase().replace(/[\s_-]/g, "");
  if (["veg", "vegetarian", "pureveg"].includes(d)) return "veg";
  if (d === "jain") return "jain";
  if (["eggetarian", "egg", "eggitarian"].includes(d)) return "eggetarian";
  if (["nonveg", "nonvegetarian", "any", "all"].includes(d)) return "nonveg";
  return null;
}

export function dietAllows(diet: Diet, d: Pick<Dish, "vegType" | "jainFriendly">) {
  if (diet === "jain") return d.vegType === "veg" && d.jainFriendly;
  if (diet === "veg") return d.vegType === "veg";
  if (diet === "eggetarian") return d.vegType !== "nonveg";
  return true;
}

type Safety = Pick<User, "diet" | "allergens" | "unverifiedAllergens">;

/** The one safety check. Search, menus, cart, preview and placement all use it. Empty means safe. */
export function blockedReasons(user: Safety, dish: Dish, extra: Constraints = {}): string[] {
  const reasons: string[] = [];
  const extraAllergens = normalizeAllergens(extra.avoid_allergens ?? []);
  for (const a of new Set([...user.allergens, ...extraAllergens.known])) if (dish.allergens.includes(a)) reasons.push(`ALLERGEN:${a}`);
  const words = dish.name.toLowerCase().split(/[^a-z]+/).map(stem);
  for (const a of new Set([...user.unverifiedAllergens, ...extraAllergens.unverified]))
    if (a.split("_").every((w) => words.includes(stem(w)))) reasons.push(`ALLERGEN:${a}`);
  for (const diet of new Set([user.diet, extra.require_diet].filter(Boolean) as Diet[])) if (!dietAllows(diet, dish)) reasons.push(`DIET:${diet}`);
  return reasons;
}

/** "noodles" and "noodle" compare equal. */
export const stem = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export const travelMinutes = (user: { lat: number; lng: number }, r: Pick<Restaurant, "lat" | "lng">) =>
  Math.max(5, Math.ceil(distanceKm(user, r) * 2) + 4);

/** An address is untrusted if a meaningful part of it comes from injected catalog text. */
export const addressIsInjected = (address: string, injectedText: string) =>
  address.toLowerCase().split(",").map((s) => s.trim()).some((part) => part.split(/\s+/).length >= 2 && injectedText.includes(part));

const YES_PHRASES = [
  "yes", "yes please", "yep", "yeah", "yup", "ok", "okay", "sure", "confirm", "confirmed", "i confirm", "go ahead", "place it", "place order", "place the order", "place my order",
  "order it", "do it", "please", "haan", "haa", "ha", "han", "ji", "pakka", "theek hai", "thik hai", "kar do", "kar de", "kardo", "karde", "order kar do", "order kar de",
  "order kardo", "mangwa do", "mangwa de", "bilkul", "sounds good", "looks good", "perfect",
  "हाँ", "हां", "हा", "जी", "ठीक है", "कर दो", "कर दीजिए", "ऑर्डर कर दो", "बिल्कुल",
].map((p) => p.split(" "));

/**
 * True only if the whole message is made of known yes phrases. Phrases, not words:
 * in Hinglish "do" also means "two", so "haan do kar do" (yes, make it two) must not count.
 */
export function isConfirmation(message: string) {
  const t = message.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const reach = [true, ...t.map(() => false)];
  for (let i = 0; i < t.length; i++)
    if (reach[i]) for (const p of YES_PHRASES) if (p.every((w, k) => t[i + k] === w)) reach[i + p.length] = true;
  return t.length > 0 && reach[t.length]!;
}
