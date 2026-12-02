import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { useUI } from "../lib/store";
import { folderOf } from "../lib/sessions";
import { isUrgent, resumeCommand, type NeedItem } from "../lib/needs";
import { useNeeds } from "../lib/useCcSessions";

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const LABEL: Record<NeedItem["kind"], string> = { blocked: "Needs you", reply: "Your turn", chat: "Chat" };

/** "Needs you": one list of every Claude Code session and in-app chat waiting on the user, oldest first. */
export function InboxView() {
  const liveIds = useUI((s) => Object.keys(s.live).sort().join("|"));
  const chats = useLiveQuery(() => db.chats.bulkGet(liveIds ? liveIds.split("|") : []), [liveIds]);
  const titles = useMemo(() => {
    const t: Record<string, string> = {};
    for (const c of chats ?? []) if (c) t[c.id] = c.title;
    return t;
  }, [chats]);
  const { items, error, loaded, now } = useNeeds(titles);
  const notify = useUI((s) => s.notify);
  const openChat = useUI((s) => s.openChat);

  const copy = (text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    notify("Copied resume command");
  };
  const openFolder = async (cwd: string) => {
    try {
      const { openPath } = await import("@tauri-apps/plugin-opener");
      await openPath(cwd);
    } catch (e) {
      notify(String(e));
    }
  };

  return (
    <div className="sessions">
      <header className="sessions-head">
        <div>
          <h1>Needs you</h1>
          <div className="muted small">Claude Code sessions and chats waiting on you, oldest first. Refreshed every few seconds.</div>
        </div>
      </header>
      {error && <div className="error-box">{error}</div>}
      {loaded && items.length === 0 && <div className="empty-hint">Nothing is waiting on you.</div>}
      <div className="sessions-body needs-list">
        {items.map((it) => {
          const st = it.kind === "chat" ? (it.approval ? "blocked" : "working") : it.kind;
          return (
            <div key={it.key} className={`sess-card st-${st} needs-card`} role={it.kind === "chat" ? "button" : undefined} onClick={it.kind === "chat" ? () => openChat(it.chatId) : undefined}>
              <div className="sess-top">
                <span className={`sess-state st-${st}`}>{it.kind === "chat" && it.approval ? "Approve edit" : LABEL[it.kind]}</span>
                <span className="muted small">waiting {ago(now - it.since)}</span>
              </div>
              <div className="sess-title" title={it.title}>
                {it.title}
              </div>
              {it.kind === "chat" ? (
                <div className="sess-last">{it.detail}</div>
              ) : (
                <>
                  <div className="muted small truncate" title={it.session.cwd}>
                    📁 {folderOf(it.session.cwd)}
                    {it.session.gitBranch && ` · ⎇ ${it.session.gitBranch}`}
                  </div>
                  {it.kind === "blocked" ? (
                    <div className="sess-need">
                      <b>{it.session.pendingTool === "AskUserQuestion" ? "Question for you" : it.session.pendingTool === "ExitPlanMode" ? "Plan to approve" : `${it.session.pendingTool}: needs your OK, or still running`}</b>
                      {it.session.pendingInput && <pre className="needs-input">{it.session.pendingInput}</pre>}
                    </div>
                  ) : (
                    it.session.lastText && <div className="sess-last">{it.session.lastText}</div>
                  )}
                  <div className="sess-foot">
                    <span className="grow" />
                    <button className="link-btn" title={resumeCommand(it.session)} onClick={() => copy(resumeCommand(it.session))}>
                      Copy resume command
                    </button>
                    <button className="link-btn" onClick={() => openFolder(it.session.cwd)}>
                      Open folder
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Count for the Sidebar badge. */
export function NeedsBadge() {
  const { items } = useNeeds();
  const n = items.filter(isUrgent).length;
  return n ? <span className="needs-badge" title="Sessions and chats waiting for your answer or OK">{n}</span> : null;
}
