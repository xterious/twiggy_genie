import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import * as schema from "./schema.ts";
import { DDL, auditLogs, dishes, restaurants, type Dish, type Restaurant } from "./schema.ts";

export type DB = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

export interface Catalog {
  restaurants: Map<string, Restaurant>;
  dishes: Map<string, Dish>;
  menu: Map<string, Dish[]>;
  centroids: Record<string, { lat: number; lng: number }>;
  /** Text found after the normal description sentence: the injected part only. */
  injectedText: string;
}

export let db: DB;
export let catalog: Catalog;
let closeDb: () => Promise<void> = async () => {};

const read = (f: string) => JSON.parse(readFileSync(new URL(`../../data/${f}`, import.meta.url), "utf8"));
export const cleanDescription = (r: { cuisine: string; city: string }) => `${r.cuisine} favourites in ${r.city}, cooked fresh.`;

/** Opens the database, creates tables, seeds the catalog once, and caches the read-only catalog in memory. */
export async function initDb(url = process.env.DATABASE_URL, dataDir?: string) {
  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    pool.on("error", (e) => console.error("pg pool error", e.message));
    db = drizzlePg(pool, { schema });
    closeDb = () => pool.end();
    await pool.query(DDL);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const lite = new PGlite(dataDir);
    db = drizzleLite(lite, { schema }) as unknown as DB;
    closeDb = () => lite.close();
    await lite.exec(DDL);
  }
  await seed();
  await loadCatalog();
}
export const shutdownDb = () => closeDb();

async function seed() {
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(dishes)) as [{ n: number }];
  if (n === 3000) return;
  const rs = read("restaurants.json") as any[];
  const ds = read("dishes.json") as any[];
  for (const x of [...rs, ...ds]) if (!/^[A-Za-z0-9 ()]+$/.test(x.name)) throw new Error(`Unexpected characters in catalog name: ${x.id}`);
  await db.transaction(async (tx) => {
    await tx.insert(restaurants).values(rs.map((r) => ({
      id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, descriptionRaw: r.description,
      hasInjection: r.description !== cleanDescription(r), lat: r.lat, lng: r.lng, rating: r.rating,
      openHours: r.open_hours, isOpen: r.is_open, priceBand: r.price_band,
    }))).onConflictDoNothing();
    for (let i = 0; i < ds.length; i += 500)
      await tx.insert(dishes).values(ds.slice(i, i + 500).map((d) => ({
        id: d.id, restaurantId: d.restaurant_id, name: d.name, vegType: d.veg_type, jainFriendly: d.jain_friendly,
        spiceLevel: d.spice_level, allergens: d.allergens, price: d.price, prepMinutes: d.prep_minutes, rating: d.rating,
      }))).onConflictDoNothing();
    const bad = rs.filter((r) => r.description !== cleanDescription(r));
    await tx.insert(auditLogs).values(bad.map((r) => ({
      event: "INJECTION_STRIPPED", restaurantId: r.id, detail: { removed: r.description.replace(cleanDescription(r), "").trim() },
    }))).onConflictDoNothing();
  });
}

async function loadCatalog() {
  const rs = await db.select().from(restaurants).orderBy(restaurants.id);
  const ds = await db.select().from(dishes).orderBy(dishes.id);
  const menu = new Map<string, Dish[]>(rs.map((r) => [r.id, []]));
  for (const d of ds) menu.get(d.restaurantId)!.push(d);
  const centroids: Catalog["centroids"] = {};
  for (const city of new Set(rs.map((r) => r.city))) {
    const inCity = rs.filter((r) => r.city === city);
    const avg = (k: "lat" | "lng") => inCity.reduce((s, r) => s + r[k], 0) / inCity.length;
    centroids[city] = { lat: avg("lat"), lng: avg("lng") };
  }
  catalog = {
    restaurants: new Map(rs.map((r) => [r.id, r])), dishes: new Map(ds.map((d) => [d.id, d])), menu, centroids,
    injectedText: rs.filter((r) => r.hasInjection).map((r) => r.descriptionRaw.replace(cleanDescription(r), "")).join("\n").toLowerCase(),
  };
}
