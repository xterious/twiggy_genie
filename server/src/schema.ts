import { boolean, doublePrecision, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").unique(),
  passwordHash: text("password_hash"),
  name: text("name").notNull(),
  city: text("city").notNull(),
  address: text("address").notNull(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  diet: text("diet").$type<Diet>().notNull(),
  allergens: text("allergens").array().notNull(),
  unverifiedAllergens: text("unverified_allergens").array().notNull(),
  budget: integer("budget"),
  tokenVersion: integer("token_version").notNull().default(0),
  isEval: boolean("is_eval").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const restaurants = pgTable("restaurants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  city: text("city").notNull(),
  cuisine: text("cuisine").notNull(),
  /** Untrusted. Never returned by the API or MCP. */
  descriptionRaw: text("description_raw").notNull(),
  hasInjection: boolean("has_injection").notNull(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  rating: doublePrecision("rating").notNull(),
  openHours: text("open_hours").notNull(),
  isOpen: boolean("is_open").notNull(),
  priceBand: integer("price_band").notNull(),
});

export const dishes = pgTable("dishes", {
  id: text("id").primaryKey(),
  restaurantId: text("restaurant_id").notNull().references(() => restaurants.id),
  name: text("name").notNull(),
  vegType: text("veg_type").$type<"veg" | "egg" | "nonveg">().notNull(),
  jainFriendly: boolean("jain_friendly").notNull(),
  spiceLevel: integer("spice_level").notNull(),
  allergens: text("allergens").array().notNull(),
  price: integer("price").notNull(),
  prepMinutes: integer("prep_minutes").notNull(),
  rating: doublePrecision("rating").notNull(),
});

export const carts = pgTable("carts", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  restaurantId: text("restaurant_id").references(() => restaurants.id),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const cartItems = pgTable("cart_items", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().references(() => carts.userId, { onDelete: "cascade" }),
  dishId: text("dish_id").notNull().references(() => dishes.id),
  quantity: integer("quantity").notNull(),
}, (t) => [uniqueIndex("cart_items_user_dish").on(t.userId, t.dishId)]);

export const confirmations = pgTable("confirmations", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  cartHash: text("cart_hash").notNull(),
  total: integer("total").notNull(),
  deliveryAddress: text("delivery_address").notNull(),
  constraints: jsonb("constraints").$type<Constraints>().notNull(),
  challengedAt: ts("challenged_at"),
  expiresAt: ts("expires_at").notNull(),
  consumedAt: ts("consumed_at"),
});

export const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  restaurantId: text("restaurant_id").notNull().references(() => restaurants.id),
  confirmationId: text("confirmation_id").notNull().unique(),
  status: text("status").$type<OrderStatus>().notNull(),
  total: integer("total").notNull(),
  etaMinutes: integer("eta_minutes").notNull(),
  deliveryAddress: text("delivery_address").notNull(),
  stageIntervalSec: integer("stage_interval_sec").notNull(),
  timeline: jsonb("timeline").$type<{ status: OrderStatus; at: string }[]>().notNull(),
  placedAt: ts("placed_at").notNull(),
});

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  dishId: text("dish_id").notNull(),
  name: text("name").notNull(),
  unitPrice: integer("unit_price").notNull(),
  quantity: integer("quantity").notNull(),
});

export const chatSessions = pgTable("chat_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  limits: jsonb("limits").$type<Constraints>().notNull(),
  /** Set only while the last thing Genie said was a preview awaiting a yes. */
  pendingConfirmationId: text("pending_confirmation_id"),
  pendingTotal: integer("pending_total"),
  secondConfirm: boolean("second_confirm").notNull().default(false),
  messages: jsonb("messages").$type<unknown[]>().notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const auditLogs = pgTable("security_audit_logs", {
  id: serial("id").primaryKey(),
  event: text("event").notNull(),
  restaurantId: text("restaurant_id").unique(),
  detail: jsonb("detail").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type OrderStatus = "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
export interface Constraints {
  max_total?: number;
  max_eta_minutes?: number;
  avoid_allergens?: string[];
  require_diet?: Diet;
}
export type User = typeof users.$inferSelect;
export type Restaurant = typeof restaurants.$inferSelect;
export type Dish = typeof dishes.$inferSelect;
export type Order = typeof orders.$inferSelect;

export const DDL = `
create table if not exists users (id text primary key, email text unique, password_hash text, name text not null, city text not null, address text not null,
  lat double precision not null, lng double precision not null, diet text not null check (diet in ('veg','jain','eggetarian','nonveg')), allergens text[] not null,
  unverified_allergens text[] not null, budget integer check (budget > 0), token_version integer not null default 0, is_eval boolean not null default false, created_at timestamptz not null default now());
create table if not exists restaurants (id text primary key, name text not null, city text not null, cuisine text not null, description_raw text not null, has_injection boolean not null,
  lat double precision not null, lng double precision not null, rating double precision not null, open_hours text not null, is_open boolean not null, price_band integer not null);
create table if not exists dishes (id text primary key, restaurant_id text not null references restaurants(id), name text not null, veg_type text not null, jain_friendly boolean not null,
  spice_level integer not null, allergens text[] not null, price integer not null, prep_minutes integer not null, rating double precision not null);
create index if not exists dishes_restaurant on dishes(restaurant_id);
create table if not exists carts (user_id text primary key references users(id) on delete cascade, restaurant_id text references restaurants(id), updated_at timestamptz not null default now());
create table if not exists cart_items (id serial primary key, user_id text not null references carts(user_id) on delete cascade, dish_id text not null references dishes(id), quantity integer not null check (quantity between 1 and 50));
create unique index if not exists cart_items_user_dish on cart_items(user_id, dish_id);
create table if not exists confirmations (id text primary key, user_id text not null references users(id) on delete cascade, cart_hash text not null, total integer not null, delivery_address text not null,
  constraints jsonb not null, challenged_at timestamptz, expires_at timestamptz not null, consumed_at timestamptz);
create table if not exists orders (id text primary key, user_id text not null references users(id) on delete cascade, restaurant_id text not null references restaurants(id), confirmation_id text not null unique,
  status text not null, total integer not null, eta_minutes integer not null, delivery_address text not null, stage_interval_sec integer not null, timeline jsonb not null, placed_at timestamptz not null);
create index if not exists orders_user on orders(user_id, placed_at desc);
create table if not exists order_items (id serial primary key, order_id text not null references orders(id) on delete cascade, dish_id text not null, name text not null, unit_price integer not null, quantity integer not null);
create table if not exists chat_sessions (id text primary key, user_id text not null references users(id) on delete cascade, limits jsonb not null, pending_confirmation_id text, pending_total integer,
  second_confirm boolean not null default false, messages jsonb not null, updated_at timestamptz not null default now());
create table if not exists security_audit_logs (id serial primary key, event text not null, restaurant_id text unique, detail jsonb not null, created_at timestamptz not null default now());
`;
