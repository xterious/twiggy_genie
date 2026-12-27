import { useEffect, useRef, useState, type FormEvent } from "react";
import Markdown from "react-markdown";
import { chat, rupee, type GenieEvent } from "./api.ts";

type ToolStep = { id: string; name: string; input: any; done?: boolean; ok?: boolean; output?: any };
type Message = { role: "user" | "genie"; text: string; tools: ToolStep[]; error?: string; confirm?: { id: string; total: number; second: boolean }; ms?: number };

const STARTERS = ["Order something spicy and veg under ₹300, delivered in 30 minutes", "Order a masala dosa for me", "Kuch meetha chahiye, 200 ke andar", "What is good for a light dinner?"];

/** Turns a tool call into a sentence a person can follow. */
function describe({ name, input: i = {}, done, ok, output: o = {} }: ToolStep): string {
  if (done && !ok) return `${name === "place_order" && o.code === "SECOND_CONFIRMATION_REQUIRED" ? "Needs a second yes" : "Blocked"}: ${o.message ?? "that did not work"}`;
  const limits = [i.max_price && `under ${rupee(i.max_price)}`, i.max_eta_minutes && `within ${i.max_eta_minutes} min`, i.min_spice && "spicy", i.max_spice != null && "mild"].filter(Boolean).join(", ");
  switch (name) {
    case "search_restaurants": return `Searched for ${[i.query, i.cuisine].filter(Boolean).join(" ") || "food"}${limits ? ` (${limits})` : ""}${done ? `: ${o.total_matches ? `${o.total_matches} restaurants` : "no exact match"}` : "…"}`;
    case "get_menu": return done ? `Read the menu of ${o.restaurant?.name}` : "Reading the menu…";
    case "add_to_cart": return done ? `Added ${o.items?.find((x: any) => x.dish_id === i.dish_id)?.name ?? "a dish"} to the cart` : "Adding to the cart…";
    case "update_cart_item": return i.quantity === 0 ? "Removed a dish" : `Set the quantity to ${i.quantity}`;
    case "clear_cart": return "Emptied the cart";
    case "view_cart": return "Checked the cart";
    case "set_order_limits": return `Saved your limits${i.max_total ? `: ${rupee(i.max_total)} at most` : ""}${i.max_eta_minutes ? `, within ${i.max_eta_minutes} min` : ""}`;
    case "preview_order": return done ? `Checked safety, budget and total: ${rupee(o.total)}` : "Checking the order…";
    case "place_order": return done ? `Placed order ${o.order_id}` : "Placing the order…";
    case "track_order": return done ? "Checked the order status" : "Checking the order status…";
    case "cancel_order": return "Cancelled the order";
    case "get_user_profile": return "Read your profile";
    default: return name;
  }
}

function Trace({ tools, ms }: { tools: ToolStep[]; ms?: number }) {
  if (!tools.length) return null;
  return (
    <ul className="mb-3 space-y-1 border-l-2 border-leaf-200 pl-3 text-sm">
      {tools.map((t) => (
        <li key={t.id}>
          <details>
            <summary className={`cursor-pointer ${t.done && !t.ok ? "text-chilli" : "text-leaf-700"}`}>{describe(t)}</summary>
            <pre className="mt-1 max-h-56 overflow-auto rounded-lg bg-leaf-50 p-2 text-xs whitespace-pre-wrap">{`${t.name} ${JSON.stringify(t.input, null, 1)}\n\n${t.done ? JSON.stringify(t.output, null, 1).slice(0, 6000) : "running"}`}</pre>
          </details>
        </li>
      ))}
      {ms != null && <li className="text-xs text-leaf-700">{(ms / 1000).toFixed(1)} s</li>}
    </ul>
  );
}

export function Chat({ name, hasOrders }: { name: string; hasOrders: boolean }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const session = useRef<string>(undefined);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [messages]);

  const send = async (message: string, confirmation_id?: string) => {
    if (busy || !message.trim()) return;
    setBusy(true); setDraft("");
    setMessages((m) => [...m, { role: "user", text: message, tools: [] }, { role: "genie", text: "", tools: [] }]);
    const patch = (fn: (g: Message) => Message) => setMessages((m) => [...m.slice(0, -1), fn(m[m.length - 1]!)]);
    const on = (e: GenieEvent) => {
      if (e.type === "session") session.current = e.session_id;
      if (e.type === "text") patch((g) => ({ ...g, text: g.text + e.text }));
      if (e.type === "tool_call") patch((g) => ({ ...g, tools: [...g.tools, { id: e.id, name: e.name, input: e.input }] }));
      if (e.type === "tool_result") patch((g) => ({ ...g, tools: g.tools.map((t) => (t.id === e.id ? { ...t, done: true, ok: e.ok, output: e.output } : t)) }));
      if (e.type === "confirm") patch((g) => ({ ...g, confirm: { id: e.confirmation_id, total: e.total, second: e.second } }));
      if (e.type === "error") patch((g) => ({ ...g, error: e.message }));
      if (e.type === "done") patch((g) => ({ ...g, ms: e.ms }));
    };
    try { await chat({ message, session_id: session.current, confirmation_id }, on); } catch (e) { patch((g) => ({ ...g, error: (e as Error).message })); }
    setBusy(false);
    input.current?.focus();
  };
  const submit = (e: FormEvent) => { e.preventDefault(); void send(draft); };

  return (
    <section className="flex h-full flex-col overflow-hidden rounded-2xl bg-white shadow-sm" aria-label="Chat with Genie">
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6" aria-live="polite" aria-busy={busy}>
        {!messages.length && (
          <div className="mx-auto max-w-lg pt-6">
            <h2 className="text-2xl font-bold text-balance">{name === "Test user" ? "What would you like to eat?" : `What would you like to eat, ${name}?`}</h2>
            <p className="mt-2 text-leaf-700">Ask in English or Hinglish. I will show you the total before anything is ordered.</p>
            <div className="mt-5 grid gap-2">{[...STARTERS, ...(hasOrders ? ["Where is my order?"] : [])].map((s) => <button key={s} className="rounded-xl border border-leaf-200 px-4 py-3 text-left hover:bg-leaf-50" onClick={() => send(s)}>{s}</button>)}</div>
          </div>
        )}
        <div className="space-y-5">
          {messages.map((m, i) => m.role === "user" ? (
            <p key={i} className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-leaf-700 px-4 py-2.5 whitespace-pre-wrap text-white">{m.text}</p>
          ) : (
            <div key={i} className="flex gap-3">
              <img src="/genie.svg" alt="" className="size-8 shrink-0" />
              <div className="min-w-0 max-w-[92%] flex-1 pt-1">
                <Trace tools={m.tools} ms={m.ms} />
                <div className="prose-chat"><Markdown skipHtml disallowedElements={["img", "a"]} unwrapDisallowed>{m.text}</Markdown></div>
                {m.error && <p role="alert" className="mt-2 text-chilli">{m.error}</p>}
                {busy && i === messages.length - 1 && !m.text && <span className="dot" role="status" aria-label="Genie is thinking" />}
                {m.confirm && i === messages.length - 1 && !busy && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button className="btn-main" onClick={() => send(m.confirm!.second ? `Yes, I confirm ${rupee(m.confirm!.total)}` : "Yes, place it", m.confirm!.id)}>{m.confirm.second ? `Yes, confirm ${rupee(m.confirm.total)}` : `Place order for ${rupee(m.confirm.total)}`}</button>
                    <button className="btn-quiet" onClick={() => { setDraft("Change it: "); input.current?.focus(); }}>Change something</button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
        <div ref={end} />
      </div>
      <form onSubmit={submit} className="flex gap-2 border-t border-leaf-100 p-3">
        <input ref={input} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={1000} className="field mt-0 min-w-0 flex-1" placeholder="Tell Genie what you want" aria-label="Message to Genie" autoFocus />
        <button className="btn-main" disabled={busy || !draft.trim()}>Send</button>
      </form>
    </section>
  );
}
