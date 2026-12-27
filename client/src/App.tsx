import { useCallback, useEffect, useState } from "react";
import { api, getToken, live, setToken, whenExpired, type CartView, type OrderView, type Profile } from "./api.ts";
import { Chat } from "./Chat.tsx";
import { Welcome } from "./Welcome.tsx";
import { Connect, ProfileForm } from "./Settings.tsx";
import { SidePanel } from "./SidePanel.tsx";

export function App() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(!!getToken());
  const [cart, setCart] = useState<CartView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [view, setView] = useState<"chat" | "cart">("chat");
  const [dialog, setDialog] = useState<"profile" | "connect" | null>(null);

  const signOut = useCallback(() => { setToken(null); setProfile(null); setCart(null); setOrders([]); setDialog(null); setView("chat"); }, []);
  const load = useCallback(() => api<Profile>("GET", "/api/profile").then(setProfile).catch(signOut).finally(() => setLoading(false)), [signOut]);
  useEffect(() => { whenExpired(signOut); if (getToken()) void load(); }, [load, signOut]);

  const signedIn = !!profile;
  useEffect(() => {
    if (!signedIn) return;
    const refresh = () => { api<CartView>("GET", "/api/cart").then(setCart).catch(() => {}); api<OrderView[]>("GET", "/api/orders").then(setOrders).catch(() => {}); };
    return live(refresh, (type, data) => {
      if (type === "cart") setCart(data);
      if (type === "order") setOrders((o) => (o.some((x) => x.order_id === data.order_id) ? o.map((x) => (x.order_id === data.order_id ? data : x)) : [data, ...o]));
    });
  }, [signedIn]);

  if (loading) return <p className="grid h-full place-items-center" role="status">Loading…</p>;
  if (!profile) return <Welcome onSignedIn={(t) => { setToken(t); setLoading(true); void load(); }} />;

  const count = cart?.items.reduce((s, i) => s + i.quantity, 0) ?? 0;
  const safety = [profile.diet === "nonveg" ? null : profile.diet, ...profile.allergens.map((a) => `no ${a.replace("_", " ")}`), profile.budget ? `₹${profile.budget} budget` : null].filter(Boolean);
  return (
    <div className="mx-auto flex h-full max-w-6xl flex-col">
      <header className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 px-4 py-3">
        <img src="/icon.svg" alt="" className="size-9 sm:row-span-2" />
        <h1 className="text-lg leading-tight font-bold">Twiggy Genie</h1>
        <nav className="flex gap-1 text-sm font-semibold sm:row-span-2">
          <button className="rounded-lg px-3 py-2 hover:bg-leaf-100" onClick={() => setDialog("profile")}>Profile</button>
          <button className="hidden rounded-lg px-3 py-2 hover:bg-leaf-100 sm:block" onClick={() => setDialog("connect")}>Connect MCP</button>
          <button className="rounded-lg px-3 py-2 hover:bg-leaf-100" onClick={signOut}>Log out</button>
        </nav>
        <p className="col-span-3 mt-1.5 text-sm text-leaf-700 sm:col-span-1 sm:col-start-2 sm:mt-0">{profile.city}{safety.length ? ` · ${safety.join(" · ")}` : ""}</p>
      </header>
      <div className="flex gap-2 px-4 pb-2 lg:hidden" role="group" aria-label="Switch view">
        {(["chat", "cart"] as const).map((v) => (
          <button key={v} aria-pressed={view === v} onClick={() => setView(v)} className={`flex-1 rounded-lg py-2 font-semibold ${view === v ? "bg-leaf-700 text-white" : "bg-leaf-100"}`}>{v === "chat" ? "Chat" : `Cart and orders${count ? ` (${count})` : ""}`}</button>
        ))}
      </div>
      <main className="grid min-h-0 flex-1 gap-4 px-4 pb-4 lg:grid-cols-[1fr_22rem]">
        <div className={`min-h-0 ${view === "chat" ? "" : "hidden"} lg:block`}><Chat name={profile.name} hasOrders={orders.length > 0} /></div>
        <div className={`min-h-0 overflow-y-auto ${view === "cart" ? "" : "hidden"} lg:block`}><SidePanel cart={cart} orders={orders} setCart={setCart} /></div>
      </main>
      {dialog === "profile" && <ProfileForm profile={profile} onClose={() => setDialog(null)} onSaved={(p) => { setProfile(p); setDialog(null); api<CartView>("GET", "/api/cart").then(setCart).catch(() => {}); }} />}
      {dialog === "connect" && <Connect onClose={() => setDialog(null)} />}
    </div>
  );
}
