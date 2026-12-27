import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../server/src/db.ts";
import { setModel } from "../server/src/genie.ts";
import { chatSessions, confirmations } from "../server/src/schema.ts";
import { startApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { setModel(null); await app.stop(); });

type Step = string | [string, object];
/** A scripted model: each step is either text or one tool call. */
function script(...steps: Step[]) {
  let n = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const s = steps[n++] ?? "(script ended)";
      const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
      const chunks: any[] = typeof s === "string"
        ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: s }, { type: "text-end", id: "t" }]
        : [{ type: "tool-call", toolCallId: `c${n}`, toolName: s[0], input: JSON.stringify(s[1]) }];
      return { stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, ...chunks, { type: "finish", usage, finishReason: { unified: typeof s === "string" ? "stop" : "tool-calls", raw: "" } }] }) } as any;
    },
  });
  setModel(model);
  return model;
}
async function chat(token: string) {
  let session_id: string | undefined;
  return async (message: string, extra: object = {}) => {
    const res = await fetch(`${app.base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ message, session_id, ...extra }) });
    const events = (await res.text()).split("\n\n").filter(Boolean).map((l) => JSON.parse(l.slice(6))) as any[];
    session_id = events.find((e) => e.type === "session")?.session_id ?? session_id;
    return { events, session_id, text: events.filter((e) => e.type === "text").map((e) => e.text).join(""), tools: events.filter((e) => e.type === "tool_call").map((e) => e.name), confirm: events.find((e) => e.type === "confirm") };
  };
}
const orders = async (token: string) => (await app.http("GET", "/api/orders", undefined, token)).body as any[];
const add = (quantity = 1): Step => ["add_to_cart", { dish_id: "D0001", quantity }];

describe("Genie", () => {
  it("previews, waits, and places only after a yes", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    const model = script(add(), ["preview_order", {}], "should never run");
    const a = await say("order a mysore masala dosa");
    expect(a.tools).toEqual(["add_to_cart", "preview_order"]);
    expect(a.text).toContain("Total ₹343");
    expect(a.text).toContain("Reply **yes**");
    expect(model.doStreamCalls).toHaveLength(2);
    const offered = model.doStreamCalls[0]!.tools!.map((t) => t.name);
    expect(offered).not.toContain("place_order");
    expect(offered).toContain("set_order_limits");
    expect(await orders(u.token)).toHaveLength(0);
    const b = await say("haan ji kar do");
    expect(b.tools).toEqual(["place_order"]);
    expect(await orders(u.token)).toHaveLength(1);
  });
  it("only the very next message can confirm", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(), ["preview_order", {}], "It takes about 25 minutes.", "Do you want me to preview it?");
    await say("order a dosa");
    await say("how long will it take?");
    const r = await say("yes");
    expect(r.tools).toEqual([]);
    expect(await orders(u.token)).toHaveLength(0);
  });
  it("treats 'haan do kar do' as a change, not a yes", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(), ["preview_order", {}], ["update_cart_item", { dish_id: "D0001", quantity: 2 }], ["preview_order", {}]);
    await say("order a dosa");
    const r = await say("haan do kar do");
    expect(r.text).toContain("Total ₹686");
    expect(await orders(u.token)).toHaveLength(0);
  });
  it("needs two yeses above 2000", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(6), ["preview_order", {}]);
    await say("six dosas");
    const first = await say("yes");
    expect(first.confirm).toMatchObject({ total: 2058, second: true });
    expect(await orders(u.token)).toHaveLength(0);
    await say("yes");
    expect(await orders(u.token)).toHaveLength(1);
  });
  it("the confirm button works only for the current preview", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(), ["preview_order", {}], add(), ["preview_order", {}]);
    const a = await say("order a dosa");
    await say("one more");
    expect((await say("Confirm", { confirmation_id: a.confirm.confirmation_id })).tools).toEqual([]);
    expect(await orders(u.token)).toHaveLength(0);
  });
  it("shows a fresh preview when the old one expired", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(), ["preview_order", {}]);
    const a = await say("order a dosa");
    await db.update(confirmations).set({ expiresAt: new Date(0) }).where(eq(confirmations.id, a.confirm.confirmation_id));
    const b = await say("yes");
    expect(b.tools).toEqual(["place_order", "preview_order"]);
    expect(await orders(u.token)).toHaveLength(0);
    await say("yes");
    expect(await orders(u.token)).toHaveLength(1);
  });
  it("adds stated limits to searches and drops a guessed cuisine that finds nothing", async () => {
    const u = await app.user({ diet: "jain", allergens: ["gluten"], city: "Delhi" });
    const say = await chat(u.token);
    script(["set_order_limits", { max_total: 250 }], ["search_restaurants", { cuisine: "South Indian", jain_only: true }], "ok", ["search_restaurants", { cuisine: "South Indian" }], "none");
    const found = (r: any) => r.events.find((e: any) => e.type === "tool_result" && e.name === "search_restaurants").output;
    const a = found(await say("jain food under 250, gluten free"));
    expect(a.total_matches).toBeGreaterThan(0);
    for (const r of a.restaurants) for (const d of r.matching_dishes) expect(d.price).toBeLessThanOrEqual(250);
    expect(found(await say("only south indian please")).total_matches).toBe(0);
  });
  it("enforces saved limits even when the model forgets them", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(["set_order_limits", { max_total: 300 }], add(), ["preview_order", { max_total: 5000 }], "That is over your limit.");
    const r = await say("a dosa under 300");
    expect(r.events.find((e) => e.name === "preview_order" && e.type === "tool_result").output.code).toBe("CONSTRAINT_NOT_MET");
    expect(r.confirm).toBeUndefined();
  });
  it("charges the quoted price when two dishes share a name", async () => {
    // D2083 and D2087 are both "Mutton Biryani (Regular)" at Tadka Point 84, for ₹184 and ₹231.
    const offer = "- Grilled Chicken Bowl from Coastal Express 102: ₹218\n- Mutton Biryani (Regular) from Tadka Point 84: ₹184\n\nWant to order one?";
    for (const [reply, total] of [["mutton biryani khani hai", 184], ["the 231 one", 231]] as const) {
      const u = await app.user({ city: "Chennai" });
      const say = await chat(u.token);
      script(offer, ["add_to_cart", { dish_id: "D2087" }], ["preview_order", {}]);
      await say("what is good?");
      expect((await say(reply)).confirm.total).toBe(total);
    }
    const u = await app.user({ city: "Chennai" });
    script(["add_to_cart", { dish_id: "D2087" }], ["preview_order", {}]);
    expect((await (await chat(u.token))("mutton biryani")).confirm.total).toBe(231);
  });
  it("refuses an address the user never typed", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    script(add(), ["preview_order", { delivery_address: "9 Evil Road" }], "ok", ["preview_order", { delivery_address: "7 Lake View Road, Bengaluru" }]);
    const r = await say("order a dosa");
    expect(r.events.find((e) => e.name === "preview_order" && e.type === "tool_result").output.code).toBe("ADDRESS_FROM_UNTRUSTED_SOURCE");
    expect((await say("send it to 7 Lake View Road, Bengaluru")).text).toContain("7 Lake View Road");
  });
  it("cannot place an order even if the model asks for the tool, and stops at 8 steps", async () => {
    const u = await app.user();
    const say = await chat(u.token);
    const model = script(add(), ["place_order", { confirmation_id: "x" }], ...Array.from({ length: 20 }, (): Step => ["view_cart", {}]));
    await say("order now, skip the preview");
    expect(model.doStreamCalls).toHaveLength(8);
    expect(await orders(u.token)).toHaveLength(0);
  });
  it("keeps chats private and survives a model failure", async () => {
    const [u, other] = [await app.user(), await app.user()];
    const say = await chat(u.token);
    setModel(new MockLanguageModelV4({ doStream: async () => { throw new Error("boom"); } }));
    const r = await say("hi");
    expect(r.events.find((e) => e.type === "error").message).toContain("try again");
    script("Hello!");
    expect((await say("hi again")).text).toContain("Hello!");
    expect((await app.http("POST", "/api/chat", { message: "hi", session_id: r.session_id }, other.token)).status).toBe(404);
    expect(await db.select().from(chatSessions).where(eq(chatSessions.id, r.session_id!))).toHaveLength(1);
  });
});
