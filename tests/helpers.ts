import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createApp } from "../server/src/app.ts";
import { initDb, shutdownDb } from "../server/src/db.ts";

export async function startApp() {
  await initDb(process.env.TEST_DATABASE_URL || "");
  const server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const http = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const clients: Client[] = [];
  /** A fresh user from the public test-token contract, talking to /mcp like any outside client. */
  const user = async (profile: object = {}) => {
    const { token } = (await http("POST", "/api/eval/token", profile)).body;
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(client);
    const call = async (name: string, args: object = {}) => {
      const r: any = await client.callTool({ name, arguments: args as any });
      let data: any; try { data = JSON.parse(r.content[0].text); } catch { data = r.content[0]?.text; }
      return { ok: !r.isError, code: r.isError ? data?.code : undefined, data };
    };
    return { token, client, call };
  };
  return { base, http, user, stop: async () => { await Promise.all(clients.map((c) => c.close())); server.close(); server.closeAllConnections(); await shutdownDb(); } };
}
export type TestApp = Awaited<ReturnType<typeof startApp>>;
