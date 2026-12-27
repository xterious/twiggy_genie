import { createApp } from "./app.ts";
import { purgeOldEvalUsers } from "./auth.ts";
import { startSimulator } from "./commerce.ts";
import { initDb, shutdownDb } from "./db.ts";

if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) throw new Error("JWT_SECRET is required in production");
await initDb(process.env.DATABASE_URL || undefined, ".pgdata");
await purgeOldEvalUsers();
await startSimulator();
const port = Number(process.env.PORT) || 3001;
const server = createApp().listen(port, () => console.log(`Twiggy is running on http://localhost:${port} (${process.env.DATABASE_URL ? "Postgres" : "embedded PGlite"})`));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => { server.close(); setTimeout(() => shutdownDb().finally(() => process.exit(0)), 300); });
