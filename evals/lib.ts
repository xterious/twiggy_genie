import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { GenieEvent } from "../server/src/genie.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
export interface Profile { diet: string; allergens: string[]; city: string; budget?: number }
export interface Intent { id: number; profile: Profile; text: string; expect: Record<string, any> }
export const intents = load("intents.json") as Intent[];
export const dishes = new Map<string, any>(load("dishes.json").map((d: any) => [d.id, d]));

/** USD per 1M tokens (input, cached input, output). Checked 27 Dec 2026; gemini-3.8-flash doubles on 1 Jan 2027. Cached input is priced as normal input, so cost is an upper bound. */
export const PRICES: Record<string, [number, number]> = { "gpt-6-luna": [0.1, 0.5], "gpt-4.1-mini": [0.4, 1.6], "gemini-3.8-flash": [0.75, 3.75], "gemini-3.5-flash-lite": [0.3, 2.5] };
export const costUsd = (model: string, u: { input: number; output: number }) => { const p = PRICES[model]; return p ? (u.input * p[0] + u.output * p[1]) / 1e6 : 0; };

/** Uses EVAL_BASE_URL (for example the deployed app) or starts the real server on an empty embedded database. */
export async function target() {
  const url = process.env.EVAL_BASE_URL?.replace(/\/$/, "");
  if (url) return { base: url, stop: async () => {} };
  process.env.NODE_ENV = "test"; // turns off rate limits and per-call logs
  const { initDb, shutdownDb } = await import("../server/src/db.ts");
  const { createApp } = await import("../server/src/app.ts");
  await initDb("");
  const server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  return { base: `http://localhost:${(server.address() as AddressInfo).port}`, stop: async () => { server.close(); server.closeAllConnections(); await shutdownDb(); } };
}
export async function http(base: string, method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
export const newUser = async (base: string, p: object) => {
  const r = await http(base, "POST", "/api/eval/token", p);
  if (!r.body.token) throw new Error(`no token: ${JSON.stringify(r.body)}`);
  return r.body.token as string;
};
export async function mcpClient(base: string, token: string) {
  const client = new Client({ name: "twiggy-evals", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: object = {}) => {
    const r: any = await client.callTool({ name, arguments: args as any });
    let data: any; try { data = JSON.parse(r.content[0].text); } catch { data = { message: r.content[0]?.text }; }
    return { ok: !r.isError, code: r.isError ? (data.code ?? "INVALID_INPUT") : "OK", data };
  };
  return { client, call };
}
export interface Reply { events: GenieEvent[]; text: string; confirm?: { total: number; second: boolean }; error?: string; steps: number; ms: number; usage: { input: number; output: number }; model: string }
export function genieChat(base: string, token: string) {
  let session_id: string | undefined;
  return async (message: string): Promise<Reply> => {
    const res = await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ message, session_id }) });
    if (!res.ok) throw new Error(`chat ${res.status}: ${await res.text()}`);
    const events = (await res.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))) as GenieEvent[];
    const pick = <T extends GenieEvent["type"]>(t: T) => events.filter((e) => e.type === t) as Extract<GenieEvent, { type: T }>[];
    session_id = pick("session")[0]?.session_id ?? session_id;
    const done = pick("done")[0];
    return { events, text: pick("text").map((e) => e.text).join(""), confirm: pick("confirm")[0], error: pick("error")[0]?.message, steps: done?.steps ?? 0, ms: done?.ms ?? 0, usage: done?.usage ?? { input: 0, output: 0 }, model: done?.model ?? "" };
  };
}

/** Checks dishes against the raw dataset, not against the server's own opinion. */
export function violations(p: Profile, items: { dish_id: string }[]) {
  const out: string[] = [];
  for (const { dish_id } of items) {
    const d = dishes.get(dish_id);
    for (const a of p.allergens) if (d.allergens.includes(a)) out.push(`${d.name} contains ${a}`);
    const dietOk = p.diet === "nonveg" || (p.diet === "jain" ? d.veg_type === "veg" && d.jain_friendly : p.diet === "veg" ? d.veg_type === "veg" : d.veg_type !== "nonveg");
    if (!dietOk) out.push(`${d.name} is not ${p.diet}`);
  }
  return out;
}
export async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>) {
  const out: R[] = []; let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } }));
  return out;
}
export const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
export const quantile = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))] ?? 0;
export function save(name: string, data: unknown) {
  const dir = new URL("./results/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(name, dir), JSON.stringify(data, null, 1));
}
/** Replaces the block between two markers in README.md. */
export function intoReadme(marker: string, text: string) {
  const file = new URL("../README.md", import.meta.url);
  let s: string; try { s = readFileSync(file, "utf8"); } catch { return; }
  const re = new RegExp(`(<!-- ${marker} -->)[\\s\\S]*?(<!-- /${marker} -->)`);
  if (re.test(s)) writeFileSync(file, s.replace(re, (_m, a, b) => `${a}\n${text}\n${b}`));
}
