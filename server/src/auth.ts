import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { catalog, db } from "./db.ts";
import { AppError } from "./errors.ts";
import { normalizeAllergens, normalizeDiet } from "./guardrails.ts";
import { users, type User } from "./schema.ts";

declare module "express-serve-static-core" {
  interface Request { user?: User; token?: string }
}

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === "production") throw new Error("JWT_SECRET is required in production");
  return "dev-only-secret";
};
export const signToken = (u: User, days: number) => jwt.sign({ ver: u.tokenVersion, eval: u.isEval }, secret(), { algorithm: "HS256", subject: u.id, expiresIn: `${days}d` });

const diet = z.string().transform((v, ctx) => {
  const d = normalizeDiet(v);
  if (!d) { ctx.addIssue({ code: "custom", message: "diet must be veg, jain, eggetarian or nonveg" }); return z.NEVER; }
  return d;
});
const city = z.string().transform((v, ctx) => {
  const c = Object.keys(catalog.centroids).find((k) => k.toLowerCase() === v.trim().toLowerCase());
  if (!c) { ctx.addIssue({ code: "custom", message: `city must be one of ${Object.keys(catalog.centroids).join(", ")}` }); return z.NEVER; }
  return c;
});
const allergens = z.array(z.string().max(40)).max(20);
const budget = z.number().int().positive().max(100_000).nullable();

export const signupSchema = z.object({
  name: z.string().trim().min(1).max(60), email: z.email().toLowerCase(), password: z.string().min(8).max(72), city, address: z.string().trim().min(3).max(200),
  diet: diet.default("nonveg"), allergens: allergens.default([]), budget: budget.default(null),
});
export const loginSchema = z.object({ email: z.string().toLowerCase(), password: z.string() });
export const evalSchema = z.object({ diet: diet.default("nonveg"), allergens: allergens.default([]), city: city.default("Bengaluru"), budget: budget.default(null) });
export const profileSchema = z.object({ name: z.string().trim().min(1).max(60), address: z.string().trim().min(3).max(200), city, diet, allergens, budget }).partial();

async function createUser(p: z.infer<typeof evalSchema>, rest: Partial<typeof users.$inferInsert>) {
  const a = normalizeAllergens(p.allergens);
  const [u] = await db.insert(users).values({
    id: randomUUID(), name: "Test user", address: `12 MG Road, ${p.city}`, ...rest, city: p.city, ...catalog.centroids[p.city]!, diet: p.diet, allergens: a.known, unverifiedAllergens: a.unverified, budget: p.budget,
  }).onConflictDoNothing().returning();
  return u;
}
export async function signup(input: unknown) {
  const p = signupSchema.parse(input);
  const u = await createUser(p, { name: p.name, email: p.email, address: p.address, passwordHash: await bcrypt.hash(p.password, 10) });
  if (!u) throw new AppError("EMAIL_TAKEN", "An account with this email already exists.", {}, "Log in instead.", 409);
  return { token: signToken(u, 7), user: publicUser(u) };
}
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);
export async function login(input: unknown) {
  const p = loginSchema.parse(input);
  const [u] = await db.select().from(users).where(eq(users.email, p.email));
  // Always compare, so response time does not reveal whether the email exists.
  const ok = await bcrypt.compare(p.password, u?.passwordHash ?? DUMMY_HASH);
  if (!u || !ok) throw new AppError("BAD_CREDENTIALS", "Email or password is incorrect.", {}, "", 401);
  return { token: signToken(u, 7), user: publicUser(u) };
}
export async function evalToken(input: unknown) {
  const u = await createUser(evalSchema.parse(input ?? {}), { isEval: true });
  return { token: signToken(u!, 30) };
}
export async function updateProfile(user: User, input: unknown) {
  const { allergens: list, ...p } = profileSchema.parse(input);
  const a = list && normalizeAllergens(list);
  const [u] = await db.update(users).set({ ...p, ...(p.city && p.city !== user.city ? catalog.centroids[p.city] : {}), ...(a ? { allergens: a.known, unverifiedAllergens: a.unverified } : {}) , name: p.name ?? user.name })
    .where(eq(users.id, user.id)).returning();
  return publicUser(u!);
}
export async function revokeTokens(user: User) {
  const [u] = await db.update(users).set({ tokenVersion: user.tokenVersion + 1 }).where(eq(users.id, user.id)).returning();
  return { token: signToken(u!, 7) };
}
export const purgeOldEvalUsers = () => db.delete(users).where(and(eq(users.isEval, true), lt(users.createdAt, new Date(Date.now() - 30 * 86_400_000))));

export const publicUser = (u: User) => ({ name: u.name, email: u.email, city: u.city, address: u.address, diet: u.diet, allergens: [...u.allergens, ...u.unverifiedAllergens], unverified_allergens: u.unverifiedAllergens, budget: u.budget });

/** The user always comes from the token and is re-read each request, so profile edits and revocation apply at once. */
export async function authenticate(header?: string): Promise<User | null> {
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) return null;
  try {
    const p = jwt.verify(token, secret(), { algorithms: ["HS256"] }) as jwt.JwtPayload;
    const [u] = await db.select().from(users).where(eq(users.id, String(p.sub)));
    return u && u.tokenVersion === p.ver ? u : null;
  } catch (e) {
    if (e instanceof jwt.JsonWebTokenError) return null;
    throw e;
  }
}
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const u = await authenticate(req.headers.authorization);
  if (!u) return void res.status(401).set("WWW-Authenticate", "Bearer").json({ error: { code: "UNAUTHORIZED", message: "A valid Bearer token is required." } });
  req.user = u;
  req.token = req.headers.authorization!.replace(/^Bearer\s+/i, "");
  next();
}
