import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, setToken, type Profile } from "./api.ts";
import { PreferenceFields, readBudget, readList } from "./Welcome.tsx";

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (!ref.current?.open) ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="dialog-title" className="m-auto w-[min(34rem,92vw)] rounded-2xl p-6 text-leaf-900 backdrop:bg-leaf-900/50">
      <div className="mb-4 flex items-center justify-between"><h2 id="dialog-title" className="text-xl font-bold">{title}</h2><button className="rounded-lg px-3 py-1.5 font-semibold hover:bg-leaf-100" onClick={onClose}>Close</button></div>
      {children}
    </dialog>
  );
}

export function ProfileForm({ profile, onClose, onSaved }: { profile: Profile; onClose: () => void; onSaved: (p: Profile) => void }) {
  const [error, setError] = useState("");
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try { onSaved(await api<Profile>("PATCH", "/api/profile", { city: f.get("city"), address: f.get("address"), diet: f.get("diet"), allergens: readList(f.get("allergens")), budget: readBudget(f.get("budget")) })); } catch (x) { setError((x as Error).message); }
  };
  return (
    <Dialog title="Your profile" onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <PreferenceFields p={profile} />
        <p className="text-sm text-leaf-700">Dishes that break your diet or allergies cannot be added to the cart, even if you ask Genie.</p>
        {error && <p role="alert" className="text-chilli">{error}</p>}
        <button className="btn-main w-full">Save profile</button>
      </form>
    </Dialog>
  );
}

export function Connect({ onClose }: { onClose: () => void }) {
  const [token, setNew] = useState("");
  const [note, setNote] = useState("");
  const url = `${location.origin}/mcp`;
  const attempt = (fn: () => Promise<void>) => () => void fn().catch((e) => setNote((e as Error).message));
  const copy = (text: string, what: string) => attempt(async () => { await navigator.clipboard.writeText(text); setNote(`${what} copied`); });
  return (
    <Dialog title="Connect an MCP client" onClose={onClose}>
      <div className="space-y-4">
        <p>Use your Twiggy account from Claude Desktop, Cursor or MCP Inspector. Choose Streamable HTTP and send the token as a Bearer header.</p>
        <label className="block font-medium">Server address<span className="flex gap-2"><input readOnly value={url} className="field font-mono text-sm" /><button className="btn-quiet mt-1" onClick={copy(url, "Address")}>Copy</button></span></label>
        {token ? <label className="block font-medium">Access token<span className="flex gap-2"><input readOnly value={token} className="field font-mono text-sm" /><button className="btn-quiet mt-1" onClick={copy(token, "Token")}>Copy</button></span><span className="text-sm font-normal text-leaf-700">Works for 90 days. Anyone with it can order as you.</span></label>
          : <button className="btn-main" onClick={attempt(async () => setNew((await api<{ token: string }>("POST", "/api/auth/token")).token))}>Create access token</button>}
        <button className="block text-sm font-semibold underline" onClick={attempt(async () => { setToken((await api<{ token: string }>("POST", "/api/auth/revoke")).token); setNew(""); setNote("All earlier tokens are cancelled"); })}>Cancel all earlier tokens</button>
        <p role="status" className="text-sm text-leaf-700">{note}</p>
      </div>
    </Dialog>
  );
}
