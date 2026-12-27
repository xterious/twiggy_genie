import { EventSourceParserStream } from "eventsource-parser/stream";
import type { CartView, OrderView } from "../../server/src/commerce.ts";
import type { GenieEvent } from "../../server/src/genie.ts";
export type { CartView, OrderView, GenieEvent };
export interface Profile { name: string; email: string | null; city: string; address: string; diet: string; allergens: string[]; unverified_allergens: string[]; budget: number | null }

const KEY = "twiggy_token";
export const getToken = () => sessionStorage.getItem(KEY);
export const setToken = (t: string | null) => (t ? sessionStorage.setItem(KEY, t) : sessionStorage.removeItem(KEY));
export const rupee = (n: number) => `₹${n.toLocaleString("en-IN")}`;
export const CITIES = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"];
export const DIETS: [string, string][] = [["nonveg", "I eat everything"], ["eggetarian", "Eggetarian"], ["veg", "Vegetarian"], ["jain", "Jain"]];

let onExpired = () => {};
export const whenExpired = (fn: () => void) => { onExpired = fn; };

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const token = getToken();
  const res = await fetch(path, { method, signal, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    .catch((e) => { if (signal?.aborted) throw e; throw new Error("Could not reach Twiggy. Check your connection and try again."); });
  if (res.ok) return res;
  const err = (await res.json().catch(() => null))?.error;
  if (res.status === 401 && token) onExpired();
  throw new Error(err?.message ?? "Something went wrong. Please try again.");
}
export const api = async <T,>(method: string, path: string, body?: unknown): Promise<T> => (await request(method, path, body)).json();

const events = (res: Response) => res.body!.pipeThrough(new TextDecoderStream() as any).pipeThrough(new EventSourceParserStream()).getReader();

export async function chat(body: object, onEvent: (e: GenieEvent) => void) {
  const r = events(await request("POST", "/api/chat", body));
  for (let x = await r.read(); !x.done; x = await r.read()) onEvent(JSON.parse((x.value as any).data));
}

/** Live cart and order updates. Uses fetch because EventSource cannot send the login header. */
export function live(onOpen: () => void, onEvent: (type: string, data: any) => void) {
  const stop = new AbortController();
  void (async () => {
    for (let wait = 1000; !stop.signal.aborted; wait = Math.min(wait * 2, 15_000)) {
      try {
        const r = events(await request("GET", "/api/events", undefined, stop.signal));
        wait = 1000;
        onOpen();
        for (let x = await r.read(); !x.done; x = await r.read()) onEvent((x.value as any).event, JSON.parse((x.value as any).data));
      } catch { /* reconnect below */ }
      await new Promise((f) => setTimeout(f, wait));
    }
  })();
  return () => stop.abort();
}
