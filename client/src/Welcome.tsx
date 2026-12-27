import { useState, type FormEvent } from "react";
import { CITIES, DIETS, api } from "./api.ts";

export const readList = (v: FormDataEntryValue | null) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export const readBudget = (v: FormDataEntryValue | null) => (String(v ?? "").trim() ? Number(v) : null);

export function PreferenceFields({ p }: { p?: { city: string; diet: string; allergens: string[]; budget: number | null; address: string } }) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block font-medium">City<select name="city" className="field" defaultValue={p?.city}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="block font-medium">Diet<select name="diet" className="field" defaultValue={p?.diet}>{DIETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      </div>
      <label className="block font-medium">Delivery address<input name="address" required minLength={3} maxLength={200} className="field" autoComplete="street-address" defaultValue={p?.address} /></label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block font-medium">Allergies<input name="allergens" className="field" placeholder="peanut, dairy" defaultValue={p?.allergens.join(", ")} /></label>
        <label className="block font-medium">Usual budget (₹)<input name="budget" type="number" min={1} max={100000} step={1} className="field" placeholder="Optional" defaultValue={p?.budget ?? ""} /></label>
      </div>
    </>
  );
}

export function Welcome({ onSignedIn }: { onSignedIn: (token: string) => void }) {
  const [mode, setMode] = useState<"signup" | "login">("signup");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (path: string, body: object) => {
    setBusy(true); setError("");
    try { onSignedIn((await api<{ token: string }>("POST", path, body)).token); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const base = { email: f.get("email"), password: f.get("password") };
    void run(`/api/auth/${mode}`, mode === "login" ? base : { ...base, name: f.get("name"), city: f.get("city"), address: f.get("address"), diet: f.get("diet"), allergens: readList(f.get("allergens")), budget: readBudget(f.get("budget")) });
  };
  return (
    <div className="mx-auto grid min-h-full max-w-5xl items-center gap-10 px-5 py-10 lg:grid-cols-2">
      <section>
        <img src="/icon.svg" alt="" className="size-14" />
        <h1 className="mt-5 text-4xl font-bold tracking-tight text-balance">Say what you feel like eating. Genie orders it safely.</h1>
        <p className="mt-4 max-w-md text-lg text-leaf-700">Genie knows your diet, allergies and budget. Nothing is ordered until you see the total and say yes.</p>
        <button className="btn-quiet mt-6" disabled={busy} onClick={() => run("/api/eval/token", { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 })}>Try it without an account</button>
        <p className="mt-2 text-sm text-leaf-700">Uses a test profile: vegetarian, peanut allergy, ₹500 budget, Bengaluru.</p>
      </section>
      <form onSubmit={submit} className="space-y-4 rounded-2xl bg-white p-6 shadow-sm">
        <h2 className="text-xl font-bold">{mode === "signup" ? "Create your account" : "Log in"}</h2>
        {mode === "signup" && <label className="block font-medium">Name<input name="name" required maxLength={60} className="field" autoComplete="name" /></label>}
        <label className="block font-medium">Email<input name="email" type="email" required className="field" autoComplete="email" /></label>
        <label className="block font-medium">Password<input name="password" type="password" required minLength={mode === "signup" ? 8 : 1} maxLength={72} className="field" autoComplete={mode === "signup" ? "new-password" : "current-password"} />{mode === "signup" && <span className="text-sm font-normal text-leaf-700">At least 8 characters</span>}</label>
        {mode === "signup" && <PreferenceFields />}
        {error && <p role="alert" className="text-chilli">{error}</p>}
        <button className="btn-main w-full" disabled={busy}>{busy ? "One moment…" : mode === "signup" ? "Create account" : "Log in"}</button>
        <p className="text-center text-sm">{mode === "signup" ? "Already have an account?" : "New here?"}{" "}
          <button type="button" className="font-semibold underline" onClick={() => { setMode(mode === "signup" ? "login" : "signup"); setError(""); }}>{mode === "signup" ? "Log in" : "Create an account"}</button></p>
      </form>
    </div>
  );
}
