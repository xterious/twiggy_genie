import { existsSync } from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { ZodError, z } from "zod";
import * as auth from "./auth.ts";
import * as shop from "./commerce.ts";
import { AppError } from "./errors.ts";
import { subscribe } from "./events.ts";
import { chatRouter } from "./genie.ts";
import { mcpHandler } from "./mcp.ts";

const limiter = (limit: number) => rateLimit({ windowMs: 60_000, limit, standardHeaders: true, legacyHeaders: false, skip: () => process.env.NODE_ENV === "test", message: { error: { code: "RATE_LIMITED", message: "Too many requests. Try again in a minute." } } });
const bool = z.enum(["true", "false"]).transform((v) => v === "true").optional();
const num = z.coerce.number().optional();
const searchQuery = z.object({ query: z.string().max(100).optional(), city: z.string().optional(), cuisine: z.string().optional(), veg_only: bool, jain_only: bool, max_price: num, min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num, only_open: bool, limit: num });
const quantity = z.number().int().min(0).max(50);

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: { directives: { "script-src": ["'self'"], "style-src": ["'self'", "'unsafe-inline'"], "connect-src": ["'self'"], "img-src": ["'self'", "data:"], "upgrade-insecure-requests": null } } }));
  app.use(express.json({ limit: "200kb" }));

  app.get("/healthz", (_q, s) => void s.json({ ok: true }));
  app.post("/api/auth/signup", limiter(20), async (q, s) => void s.status(201).json(await auth.signup(q.body)));
  app.post("/api/auth/login", limiter(10), async (q, s) => void s.json(await auth.login(q.body)));
  app.post("/api/eval/token", limiter(120), async (q, s) => void s.json(await auth.evalToken(q.body)));

  app.all("/mcp", auth.requireAuth, (q, s) => {
    (q as any).auth = { token: q.token!, clientId: q.user!.id, scopes: [], extra: { user: q.user! } };
    return mcpHandler(q as any, s as any, q.body);
  });

  const api = express.Router();
  api.use(auth.requireAuth);
  api.get("/profile", (q, s) => void s.json(auth.publicUser(q.user!)));
  api.patch("/profile", async (q, s) => void s.json(await auth.updateProfile(q.user!, q.body)));
  api.post("/auth/token", (q, s) => void s.json({ token: auth.signToken(q.user!, 90) }));
  api.post("/auth/revoke", async (q, s) => void s.json(await auth.revokeTokens(q.user!)));
  api.get("/restaurants", (q, s) => void s.json(shop.search(q.user!, searchQuery.parse(q.query))));
  api.get("/restaurants/:id/menu", (q, s) => void s.json(shop.getMenu(q.user!, { restaurant_id: q.params.id, ...z.object({ safe_only: bool, max_price: num, min_spice: num, max_spice: num, query: z.string().optional() }).parse(q.query) })));
  api.get("/cart", async (q, s) => void s.json(await shop.viewCart(q.user!)));
  api.post("/cart/items", async (q, s) => void s.json(await shop.addToCart(q.user!, z.object({ dish_id: z.string(), quantity: quantity.min(1).default(1), replace_cart: z.boolean().optional() }).parse(q.body))));
  api.patch("/cart/items/:dishId", async (q, s) => void s.json(await shop.updateCartItem(q.user!, { dish_id: q.params.dishId, quantity: z.object({ quantity }).parse(q.body).quantity })));
  api.delete("/cart", async (q, s) => void s.json(await shop.clearCart(q.user!)));
  api.post("/orders/preview", async (q, s) => void s.json(await shop.previewOrder(q.user!, z.object({ delivery_address: z.string().max(200).optional(), max_total: z.number().positive().optional(), max_eta_minutes: z.number().positive().optional() }).parse(q.body ?? {}))));
  api.post("/orders", async (q, s) => void s.status(201).json(await shop.placeOrder(q.user!, z.object({ confirmation_id: z.string(), confirm_total: z.number().int().optional() }).parse(q.body))));
  api.get("/orders", async (q, s) => void s.json(await shop.listOrders(q.user!)));
  api.get("/orders/:id", async (q, s) => void s.json(await shop.trackOrder(q.user!, q.params.id)));
  api.post("/orders/:id/cancel", async (q, s) => void s.json(await shop.cancelOrder(q.user!, q.params.id)));
  api.get("/events", (q, s) => {
    s.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    s.write(": connected\n\n");
    const off = subscribe(q.user!.id, (e) => void s.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`));
    const beat = setInterval(() => s.write(": ping\n\n"), 20_000);
    q.on("close", () => { off(); clearInterval(beat); });
  });
  api.use("/chat", limiter(90), chatRouter);
  api.use((_q, s) => void s.status(404).json({ error: { code: "NOT_FOUND", message: "No such endpoint." } }));
  app.use("/api", api);
  // MCP clients look for OAuth metadata here after a 401. Without this they would get the web app's HTML with a 200.
  app.use("/.well-known", (_q, s) => void s.status(404).json({ error: { code: "NOT_FOUND", message: "No such endpoint. /mcp takes a Bearer token, not OAuth." } }));

  const dist = path.resolve(import.meta.dirname, "../../dist");
  if (existsSync(dist)) {
    app.use(express.static(dist, { maxAge: "1h", index: false }));
    app.get("/{*splat}", (_q, s) => void s.sendFile(path.join(dist, "index.html")));
  }
  app.use((e: unknown, _q: Request, s: Response, _n: NextFunction) => {
    if (s.headersSent) return void s.end();
    if (e instanceof AppError) return void s.status(e.status).json({ error: e.toJSON() });
    if (e instanceof ZodError) return void s.status(400).json({ error: { code: "INVALID_INPUT", message: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    if ((e as any)?.type?.startsWith?.("entity.")) return void s.status(400).json({ error: { code: "INVALID_INPUT", message: "Request body is not valid JSON." } });
    console.error(e);
    s.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong." } });
  });
  return app;
}
