import { useState } from "react";
import { api, rupee, type CartView, type OrderView } from "./api.ts";

const STAGES = [["PLACED", "Placed"], ["ACCEPTED", "Accepted"], ["PREPARING", "Preparing"], ["OUT_FOR_DELIVERY", "On the way"], ["DELIVERED", "Delivered"]] as const;
export const VegMark = ({ type }: { type: string }) => (
  <span title={type === "nonveg" ? "Non-vegetarian" : type === "egg" ? "Contains egg" : "Vegetarian"} className={`inline-grid size-3.5 shrink-0 place-items-center border-2 ${type === "nonveg" ? "border-chilli" : type === "egg" ? "border-turmeric-dark" : "border-leaf-600"}`}>
    <span className={`size-1.5 rounded-full ${type === "nonveg" ? "bg-chilli" : type === "egg" ? "bg-turmeric-dark" : "bg-leaf-600"}`} />
  </span>
);

export function SidePanel({ cart, orders, setCart }: { cart: CartView | null; orders: OrderView[]; setCart: (c: CartView) => void }) {
  const [error, setError] = useState("");
  const act = async (fn: () => Promise<unknown>) => { setError(""); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const setQty = (id: string, quantity: number) => act(async () => setCart(await api<CartView>("PATCH", `/api/cart/items/${id}`, { quantity })));
  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-white p-4 shadow-sm" aria-label="Cart">
        <div className="flex items-baseline justify-between"><h2 className="text-lg font-bold">Your cart</h2>
          {!!cart?.items.length && <button className="text-sm font-semibold underline" onClick={() => act(async () => setCart(await api<CartView>("DELETE", "/api/cart")))}>Empty</button>}</div>
        {!cart?.items.length ? <p className="mt-2 text-leaf-700">Nothing here yet. Tell Genie what you want.</p> : (
          <>
            <p className="text-sm text-leaf-700">{cart.restaurant!.name}, about {cart.eta_minutes} min</p>
            <ul className="mt-3 space-y-3">
              {cart.items.map((i) => (
                <li key={i.dish_id} className="flex items-center gap-2">
                  <VegMark type={i.veg_type} />
                  <span className="min-w-0 flex-1 leading-tight">{i.name}<span className="block text-sm text-leaf-700">{rupee(i.line_total)}</span></span>
                  <span className="flex items-center rounded-lg border border-leaf-200">
                    <button className="size-9" aria-label={`One less ${i.name}`} onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>
                    <span className="min-w-6 text-center tabular-nums">{i.quantity}</span>
                    <button className="size-9" aria-label={`One more ${i.name}`} disabled={i.quantity >= 50} onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button>
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-4 flex justify-between border-t border-leaf-100 pt-3 text-lg font-bold"><span>Total</span><span className="tabular-nums">{rupee(cart.total)}</span></p>
            {cart.exceeds_budget && <p className="mt-1 text-sm font-medium text-chilli">{rupee(cart.over_budget_by)} over your usual budget</p>}
          </>
        )}
        {error && <p role="alert" className="mt-2 text-sm text-chilli">{error}</p>}
      </section>
      {orders.slice(0, 5).map((o) => <Order key={o.order_id} o={o} onCancel={() => act(() => api("POST", `/api/orders/${o.order_id}/cancel`))} />)}
    </div>
  );
}

function Order({ o, onCancel }: { o: OrderView; onCancel: () => void }) {
  const at = STAGES.findIndex(([s]) => s === o.status);
  const active = !["DELIVERED", "CANCELLED"].includes(o.status);
  return (
    <section className="rounded-2xl bg-white p-4 shadow-sm" aria-label={`Order ${o.order_id}`}>
      <div className="flex justify-between gap-2"><h3 className="font-bold">{o.restaurant.name}</h3><span className="font-semibold tabular-nums">{rupee(o.total)}</span></div>
      <p className="text-sm text-leaf-700">{o.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}</p>
      {o.status === "CANCELLED" ? <p className="mt-2 font-semibold text-chilli">Cancelled</p> : (
        <>
          <div className="mt-3 grid grid-cols-5 gap-1" aria-hidden>{STAGES.map(([s], i) => <span key={s} className={`h-1.5 rounded-full transition-colors duration-500 ${i <= at ? "bg-leaf-600" : "bg-leaf-100"}`} />)}</div>
          <p className="mt-2 text-sm" role="status"><strong>{STAGES[at]![1]}</strong>{active && `, about ${o.eta_remaining_minutes} min left`}</p>
        </>
      )}
      <p className="mt-1 flex items-center justify-between text-xs text-leaf-700"><span>{o.order_id}{o.simulated && active ? " · sped-up demo delivery" : ""}</span>{o.cancellable && <button className="text-sm font-semibold text-chilli underline" onClick={onCancel}>Cancel</button>}</p>
    </section>
  );
}
