import { useEffect, useState } from "react";
import { describeError, isTauri } from "../lib/claude";
import { sessionTitle, type CcSession } from "../lib/sessions";
import { useSettings } from "../lib/settings";
import { checkWatcher, getSlackToken, setSlackToken, useWatchers, watcherLabel, type WatcherKind } from "../lib/watchers";

export function WatchersView() {
  const { watchers, add, update, remove } = useWatchers();
  const claudePath = useSettings((s) => s.claudePath);
  const [sessions, setSessions] = useState<CcSession[]>([]);
  const [kind, setKind] = useState<WatcherKind>("github-pr");
  const [repo, setRepo] = useState("");
  const [number, setNumber] = useState("");
  const [channel, setChannel] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [intervalSec, setIntervalSec] = useState(120);
  const [token, setToken] = useState(getSlackToken());
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<CcSession[]>("cc_sessions", { days: 7, limit: 200 }))
      .then(setSessions)
      .catch((e) => setError(describeError(e)));
  }, []);

  const submit = async () => {
    const s = sessions.find((x) => x.id === sessionId);
    if (!s) return setError("Pick a session to wake.");
    if (kind === "github-pr" && (!/^[\w.-]+\/[\w.-]+$/.test(repo.trim()) || !(Number(number) > 0))) return setError("Enter owner/repo and a PR number.");
    if (kind === "slack" && !channel.trim()) return setError("Enter a Slack channel id (like C0123ABC).");
    setError(null);
    setAdding(true);
    try {
      await add({ kind, repo: repo.trim(), number: Number(number) || 0, channel: channel.trim(), sessionId: s.id, cwd: s.cwd, title: sessionTitle(s), intervalSec });
      setRepo("");
      setNumber("");
      setChannel("");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="sessions watchers">
      <div className="sessions-head">
        <h1>Watchers</h1>
        <span className="muted">New PR reviews, comments, failing checks or Slack messages wake a Claude Code session.</span>
      </div>
      {!isTauri() && <p className="muted">Watchers need the desktop app.</p>}

      <div className="watch-form">
        <select value={kind} onChange={(e) => setKind(e.target.value as WatcherKind)}>
          <option value="github-pr">GitHub PR</option>
          <option value="slack">Slack channel</option>
        </select>
        {kind === "github-pr" ? (
          <>
            <input placeholder="owner/repo" value={repo} onChange={(e) => setRepo(e.target.value)} />
            <input placeholder="PR #" className="watch-num" value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ""))} />
          </>
        ) : (
          <input placeholder="Channel id (C0123ABC)" value={channel} onChange={(e) => setChannel(e.target.value)} />
        )}
        <select value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
          <option value="">Session to wake…</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {sessionTitle(s).slice(0, 70)}
            </option>
          ))}
        </select>
        <label className="muted">
          every
          <select value={intervalSec} onChange={(e) => setIntervalSec(Number(e.target.value))}>
            {[60, 120, 300, 900, 1800].map((n) => (
              <option key={n} value={n}>
                {n < 60 ? `${n}s` : `${n / 60} min`}
              </option>
            ))}
          </select>
        </label>
        <button className="btn primary" disabled={adding} onClick={submit}>
          {adding ? "Adding…" : "Add watcher"}
        </button>
      </div>
      {kind === "slack" && (
        <div className="watch-form">
          <input
            type="password"
            placeholder="Slack token (xoxp-… or xoxb-…, needs channels:history)"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            onBlur={() => setSlackToken(token)}
          />
          <span className="muted small">Stored in this app's local storage, not the keychain.</span>
        </div>
      )}
      {error && <p className="error">{error}</p>}

      <div className="watch-list">
        {watchers.length === 0 && <p className="muted">No watchers yet.</p>}
        {watchers.map((w) => (
          <div key={w.id} className={`sess-card watch-card st-${w.status ?? "idle"}`}>
            <div className="sess-top">
              <strong>{watcherLabel(w)}</strong>
              <span className="sess-state">{!w.enabled ? "Paused" : w.status === "running" ? "Waking session" : w.status === "checking" ? "Checking" : w.status === "error" ? "Error" : "Watching"}</span>
            </div>
            <div className="muted small">
              → {w.title.slice(0, 80)} · every {Math.round(w.intervalSec / 60)} min · last check {w.lastRun ? new Date(w.lastRun).toLocaleTimeString() : "never"}
            </div>
            {w.lastResult && <pre className="watch-result">{w.lastResult}</pre>}
            <div className="watch-actions">
              <button className="btn" disabled={w.status === "checking" || w.status === "running"} onClick={() => checkWatcher(w.id, claudePath || undefined)}>
                Check now
              </button>
              <button className="btn" onClick={() => update(w.id, { enabled: !w.enabled })}>
                {w.enabled ? "Pause" : "Resume"}
              </button>
              <button className="btn" onClick={() => confirm("Delete this watcher?") && remove(w.id)}>
                Delete
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
