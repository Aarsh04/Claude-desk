import { useCallback, useEffect, useState } from "react";
import { isTauri } from "../lib/claude";

interface Lock {
  resource: string;
  holder: string;
  cwd: string;
  note: string;
  claimedMs: number;
  expiresMs: number;
}
interface ResourceStatus {
  resource: string;
  lock: Lock | null;
  port: number | null;
  portListening: boolean | null;
  adbOnline: boolean | null;
}

const ago = (ms: number) => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export function LocksView() {
  const [items, setItems] = useState<ResourceStatus[]>([]);
  const [error, setError] = useState("");
  const [forceable, setForceable] = useState<string | null>(null);
  const [holder, setHolder] = useState(() => localStorage.getItem("desk-lock-holder") ?? "");
  const [note, setNote] = useState("");
  const [extra, setExtra] = useState("");

  const refresh = useCallback(async () => {
    try {
      setItems(await call<ResourceStatus[]>("locks_list"));
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [refresh]);

  const claim = async (resource: string) => {
    if (!holder.trim()) return setError("Enter who is claiming (session title or id) first.");
    try {
      localStorage.setItem("desk-lock-holder", holder);
    } catch {}
    try {
      await call("lock_claim", { resource, holder, note, ttlMinutes: 120 });
      setError("");
    } catch (e) {
      setError(String(e));
    }
    refresh();
  };
  const release = async (resource: string, force = false) => {
    try {
      await call("lock_release", { resource, holder: holder.trim() || null, force });
      setError("");
      setForceable(null);
    } catch (e) {
      setError(String(e));
      setForceable(resource);
    }
    refresh();
  };

  if (!isTauri())
    return (
      <div className="sessions">
        <div className="empty-chat">
          <h2>Locks</h2>
          <p className="muted">Locks probe local ports and adb, so they work in the desktop app only.</p>
        </div>
      </div>
    );

  return (
    <div className="sessions locks">
      <header className="sessions-head">
        <div>
          <h1>Locks</h1>
          <div className="muted small">
            Shared emulators and proxies. Sessions can also run <code>desk-lock claim emulator-5554 "title"</code>. Refreshed every 3s.
          </div>
        </div>
      </header>
      <div className="locks-form">
        <input placeholder="Holder (session title or id)" value={holder} onChange={(e) => setHolder(e.target.value)} />
        <input placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <input placeholder="Other resource name" value={extra} onChange={(e) => setExtra(e.target.value)} />
        <button className="btn" disabled={!extra.trim()} onClick={() => claim(extra.trim()).then(() => setExtra(""))}>
          Claim other
        </button>
      </div>
      {error && <div className="locks-error">{error}</div>}
      <div className="locks-grid">
        {items.map((r) => (
          <div key={r.resource} className={`lock-card ${r.lock ? "held" : "free"}`}>
            <div className="lock-title">
              <strong>{r.resource}</strong>
              <span className="lock-badge">{r.lock ? "held" : "free"}</span>
            </div>
            {r.lock ? (
              <div className="small">
                <div>
                  <b>{r.lock.holder}</b> · {ago(r.lock.claimedMs)} ago · expires in {ago(2 * Date.now() - r.lock.expiresMs)}
                </div>
                {r.lock.note && <div className="muted">{r.lock.note}</div>}
                {r.lock.cwd && <div className="muted mono">{r.lock.cwd}</div>}
              </div>
            ) : (
              <div className="small muted">Nobody holds this.</div>
            )}
            <div className="small muted">
              {r.port != null && <>port {r.port}: {r.portListening ? "listening" : "closed"}</>}
              {r.adbOnline != null && <> · adb: {r.adbOnline ? "online" : "not listed"}</>}
            </div>
            <div className="lock-actions">
              {r.lock ? (
                <button className="btn" onClick={() => release(r.resource)}>
                  Release
                </button>
              ) : null}
              {r.lock && forceable === r.resource && (
                <button className="btn" onClick={() => release(r.resource, true)}>
                  Force release
                </button>
              )}
              {r.lock ? null : (
                <button className="btn primary" onClick={() => claim(r.resource)}>
                  Claim
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
