import { useEffect, useMemo, useState } from "react";
import { ProjectTag } from "./ProjectTag";
import { isTauri } from "../lib/claude";
import { formatTokens } from "../lib/models";
import { useUI } from "../lib/store";
import { classify, featureOf, folderOf, handoffSession, projectTag, sessionTitle, type CcSession, type SessionState } from "../lib/sessions";
import { describeError } from "../lib/claude";
import { useSettings } from "../lib/settings";
import { CloudSessionPanel } from "./CloudSessionPanel";

const STATE_LABEL: Record<SessionState, string> = {
  working: "Working",
  blocked: "Needs you",
  reply: "Your turn",
  idle: "Idle",
};

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const CTX_WARN = 150_000;
const CTX_MAX = 1_000_000;

export function SessionsView() {
  const [sessions, setSessions] = useState<CcSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [groupBy, setGroupBy] = useState<"feature" | "folder" | "state" | "project">("state");
  const [q, setQ] = useState("");
  const [days, setDays] = useState(3);
  const notify = useUI((s) => s.notify);
  const claudePath = useSettings((s) => s.claudePath);
  const [handoff, setHandoff] = useState<Record<string, string>>({});
  const [cloud, setCloud] = useState(false);

  const doHandoff = async (s: CcSession, title: string) => {
    const set = (v: string) => setHandoff((h) => ({ ...h, [s.id]: v }));
    try {
      const r = await handoffSession(s, title, claudePath, set);
      const cmd = `cd ${quote(s.cwd)} && claude --resume ${r.id}`;
      navigator.clipboard.writeText(cmd).catch(() => {});
      set(`Fresh session ready. Command copied: ${cmd}`);
    } catch (e) {
      set(describeError(e));
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const load = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const list = await invoke<CcSession[]>("cc_sessions", { days, limit: 200 });
        if (alive) {
          setSessions(list);
          setNow(Date.now());
          setError(null);
        }
      } catch (e) {
        if (alive) setError(String(e));
      }
    };
    load();
    const t = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [days]);

  const rows = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return (sessions ?? [])
      .map((s) => ({ s, state: classify(s, now), title: sessionTitle(s) }))
      .filter(({ s, title }) => !ql || `${title} ${s.cwd} ${s.gitBranch} ${s.lastText} ${s.projectName ?? ""}`.toLowerCase().includes(ql));
  }, [sessions, now, q]);

  const groups = useMemo(() => {
    const order: SessionState[] = ["blocked", "reply", "working", "idle"];
    const m = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = groupBy === "state" ? r.state : groupBy === "folder" ? folderOf(r.s.cwd) : groupBy === "project" ? projectTag(r.s) || "Started by you" : featureOf(r.title, r.s.cwd);
      m.set(key, [...(m.get(key) ?? []), r]);
    }
    const entries = [...m.entries()];
    if (groupBy === "state") entries.sort((a, b) => order.indexOf(a[0] as SessionState) - order.indexOf(b[0] as SessionState));
    else entries.sort((a, b) => Math.max(...b[1].map((r) => r.s.modifiedMs)) - Math.max(...a[1].map((r) => r.s.modifiedMs)));
    return entries;
  }, [rows, groupBy]);

  const counts = useMemo(() => {
    const c: Record<SessionState, number> = { working: 0, blocked: 0, reply: 0, idle: 0 };
    for (const r of rows) c[r.state]++;
    return c;
  }, [rows]);

  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text);
    notify(`Copied ${what}`);
  };
  const quote = (p: string) => (/[\s"']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);

  if (!isTauri())
    return (
      <div className="sessions">
        <div className="empty-chat">
          <h2>Claude Code sessions</h2>
          <p className="muted">This view reads Claude Code's local transcripts, so it works in the desktop app only.</p>
        </div>
      </div>
    );

  return (
    <div className="sessions">
      <header className="sessions-head">
        <div>
          <h1>Claude Code sessions</h1>
          <div className="muted small">
            Live from this computer's Claude Code history, refreshed every few seconds. {counts.blocked} need you · {counts.reply} waiting for your
            reply · {counts.working} working
          </div>
        </div>
        <div className="row-btns">
          <button className="btn" onClick={() => setCloud((c) => !c)} title="Start a Claude Code session that runs in Anthropic's cloud">
            ☁ New cloud session
          </button>
          <input className="text-input" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as "state")}>
            <option value="state">Group by state</option>
            <option value="feature">Group by feature</option>
            <option value="folder">Group by folder</option>
            <option value="project">Group by project</option>
          </select>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>Last day</option>
            <option value={3}>Last 3 days</option>
            <option value={7}>Last week</option>
            <option value={30}>Last month</option>
          </select>
        </div>
      </header>

      {cloud && <CloudSessionPanel onClose={() => setCloud(false)} />}
      {error && <div className="error-box">{error}</div>}
      {sessions === null && !error && <div className="empty-hint">Reading sessions…</div>}
      {sessions?.length === 0 && (
        <div className="empty-hint">No Claude Code sessions in this period. They appear here as soon as you run `claude` in a project.</div>
      )}

      <div className="sessions-body">
        {groups.map(([key, items]) => (
          <section key={key} className="sess-group">
            <h3>
              {groupBy === "state" ? STATE_LABEL[key as SessionState] : key} <span className="muted small">{items.length}</span>
            </h3>
            <div className="sess-grid">
              {items.map(({ s, state, title }) => {
                const pct = Math.min(100, (s.contextTokens / CTX_MAX) * 100);
                const resume = `cd ${quote(s.cwd)} && claude --resume ${s.id}`;
                return (
                  <div
                    key={s.id}
                    className={`sess-card st-${state} clickable`}
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("button")) return;
                      useUI.getState().setScope({ kind: "cc", id: s.id, file: s.file, cwd: s.cwd, title, from: "sessions" });
                    }}
                  >
                    <div className="sess-top">
                      <span className={`sess-state st-${state}`}>{STATE_LABEL[state]}</span>
                      <span className="muted small">{ago(now - s.modifiedMs)}</span>
                    </div>
                    <div className="sess-title" title={title}>
                      {title}
                    </div>
                    <div className="muted small truncate" title={s.cwd}>
                      <ProjectTag s={s} />
                      📁 {folderOf(s.cwd)}
                      {s.gitBranch && ` · ⎇ ${s.gitBranch}`}
                      {s.model && ` · ${s.model.replace("claude-", "")}`}
                    </div>
                    {state === "blocked" && s.pendingTool && <div className="sess-need">Waiting for permission to run {s.pendingTool}</div>}
                    {s.lastText && (
                      <div className="sess-last">
                        <span className="muted small">{s.lastRole === "assistant" ? "Claude:" : s.lastRole === "user" ? "You:" : "Last:"}</span> {s.lastText}
                      </div>
                    )}
                    <div className="sess-foot">
                      <span className="ctx" title={`${formatTokens(s.contextTokens)} tokens in context`}>
                        <span className="ctx-bar">
                          <span className={`ctx-fill ${s.contextTokens > CTX_WARN ? "warn" : ""}`} style={{ width: `${Math.max(2, pct)}%` }} />
                        </span>
                        <span className="muted small">{formatTokens(s.contextTokens)}</span>
                      </span>
                      <span className="grow" />
                      <button className="link-btn" onClick={() => copy(resume, "resume command")} title={resume}>
                        Copy resume
                      </button>
                      <button
                        className="link-btn"
                        onClick={async () => {
                          try {
                            const { openPath } = await import("@tauri-apps/plugin-opener");
                            await openPath(s.cwd);
                          } catch (e) {
                            notify(String(e));
                          }
                        }}
                      >
                        Open folder
                      </button>
                    </div>
                    {handoff[s.id] ? (
                      <div className="sess-handoff">{handoff[s.id]}</div>
                    ) : (
                      (s.contextTokens > CTX_WARN || state !== "idle") && (
                        <div className="sess-handoff">
                          {s.contextTokens > CTX_WARN ? "Context is getting long. " : ""}
                          <button
                            className={`link-btn ${s.contextTokens > CTX_WARN ? "accent" : ""}`}
                            disabled={state === "working"}
                            title="Fork this session to write a brief, start a fresh session with it, and copy the command to resume it"
                            onClick={() => doHandoff(s, title)}
                          >
                            Hand off to a fresh session
                          </button>
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
