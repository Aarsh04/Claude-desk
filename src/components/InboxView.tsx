import { useEffect, useMemo, useState } from "react";
import { ProjectTag } from "./ProjectTag";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { useUI } from "../lib/store";
import { folderOf } from "../lib/sessions";
import { isUrgent, resumeCommand, type NeedItem } from "../lib/needs";
import { useDismissed, useNeeds } from "../lib/useCcSessions";
import { useSettings } from "../lib/settings";
import { answerApproval, useOrchestra, type Approval } from "../lib/orchestraRun";
import { isPush } from "../lib/orchestra";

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
  const approvals = useOrchestra((s) => s.approvals);
  const notify = useUI((s) => s.notify);
  const openChat = useUI((s) => s.openChat);
  const setScope = useUI((s) => s.setScope);
  const dismiss = useDismissed((s) => s.dismiss);
  const claudePath = useSettings((s) => s.claudePath);
  const openTerminal = async (cwd: string, sessionId: string) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("cc_open_terminal", { cwd, sessionId, customPath: claudePath || null });
    } catch (e) {
      notify(String(e));
    }
  };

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
          <div className="muted small">Claude Code sessions and chats waiting on you, oldest first. Click one to read it and reply. Finished sessions drop off after 3 hours.</div>
        </div>
      </header>
      {error && <div className="error-box">{error}</div>}
      {loaded && items.length === 0 && approvals.length === 0 && <div className="empty-hint">Nothing is waiting on you.</div>}
      <div className="sessions-body needs-list">
        {approvals.map((a) => (
          <ApprovalCard key={a.id} a={a} now={now} />
        ))}
        {items.map((it) => {
          const st = it.kind === "chat" ? (it.approval ? "blocked" : "working") : it.kind;
          return (
            <div
              key={it.key}
              className={`sess-card st-${st} needs-card`}
              role="button"
              title="Open"
              onClick={() =>
                it.kind === "chat"
                  ? openChat(it.chatId)
                  : setScope({ kind: "cc", id: it.session.id, file: it.session.file, cwd: it.session.cwd, title: it.title, from: "needs" })
              }
            >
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
                    <ProjectTag s={it.session} />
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
                  <div className="sess-foot" onClick={(e) => e.stopPropagation()}>
                    <span className="grow" />
                    <button className="link-btn" onClick={() => openTerminal(it.session.cwd, it.session.id)}>
                      Open in Terminal
                    </button>
                    {it.kind === "reply" && (
                      <button className="link-btn" title="Hide until this session changes" onClick={() => dismiss(it.session.id, it.session.modifiedMs)}>
                        Dismiss
                      </button>
                    )}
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

function preview(a: Approval): string {
  const i = a.input ?? {};
  if (a.tool === "Bash") return String(i.command ?? "");
  const one = i.file_path ?? i.path ?? i.url ?? i.pattern;
  return typeof one === "string" ? one : JSON.stringify(i, null, 2).slice(0, 600);
}

interface ReviewInfo {
  branch: string;
  head: string;
  base: string;
  commits: string[];
  files: string[];
  uncommitted: string[];
}

const UNCOMMIT_KEY = "claude-desk.uncommitted";
const loadUncommitted = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(UNCOMMIT_KEY) ?? "{}");
  } catch {
    return {};
  }
};
const saveUncommitted = (cwd: string, head: string | null) => {
  const m = loadUncommitted();
  if (head) m[cwd] = head;
  else delete m[cwd];
  try {
    localStorage.setItem(UNCOMMIT_KEY, JSON.stringify(m));
  } catch {
    /* ignore */
  }
};

/** Review before push: the branch's commits and files, Android Studio, un-commit / put back, approve. */
function PushReviewCard({ a, now }: { a: Approval; now: number }) {
  const [info, setInfo] = useState<ReviewInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [heldHead, setHeldHead] = useState<string | null>(() => loadUncommitted()[a.cwd] ?? null);
  const [busy, setBusy] = useState(false);
  const notify = useUI((s) => s.notify);
  const call = async <T,>(cmd: string, args: Record<string, unknown>) => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  };
  const refresh = () =>
    call<ReviewInfo>("git_review_info", { cwd: a.cwd })
      .then((i) => (setInfo(i), setErr(null)))
      .catch((e) => setErr(String(e)));
  useEffect(() => {
    void refresh();
  }, [a.cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  const step = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy(false);
    }
  };
  const uncommit = () =>
    step(async () => {
      if (!info) return;
      await call("git_uncommit", { cwd: a.cwd, base: info.base });
      saveUncommitted(a.cwd, info.head);
      setHeldHead(info.head);
    });
  const putBack = () =>
    step(async () => {
      if (!heldHead) return;
      await call("git_recommit", { cwd: a.cwd, head: heldHead });
      saveUncommitted(a.cwd, null);
      setHeldHead(null);
    });

  return (
    <div className="sess-card st-blocked needs-card approval-card">
      <div className="sess-top">
        <span className="sess-state st-blocked">Review before push</span>
        <span className="muted small">waiting {ago(now - a.at)}</span>
      </div>
      <div className="sess-title">
        {a.who} wants to push{info ? ` ${info.branch}` : ""}
      </div>
      <div className="muted small truncate" title={a.cwd}>
        {a.projectName} · 📁 {folderOf(a.cwd)}
      </div>
      <pre className="needs-input">{String(a.input.command ?? "")}</pre>
      {err && <div className="muted small">Couldn't read the branch: {err}</div>}
      {info && (
        <div className="review-info small">
          {heldHead ? (
            <div>
              <b>Un-committed for review.</b> {info.uncommitted.length} changed files are staged, so Android Studio's Commit window lists them file by file. Put
              the commits back before approving the push.
            </div>
          ) : (
            <>
              <div>
                {info.commits.length} commits, {info.files.length} files since the base
              </div>
              <pre className="needs-input">{[...info.commits.slice(0, 8), "", ...info.files.slice(0, 30)].join("\n")}</pre>
            </>
          )}
        </div>
      )}
      <div className="sess-foot">
        <button className="link-btn" disabled={busy} onClick={() => step(() => call("open_in_android_studio", { cwd: a.cwd }))}>
          Open in Android Studio
        </button>
        {heldHead ? (
          <button className="link-btn" disabled={busy} onClick={putBack} title="git reset --soft back to the branch's commits; edits you made stay staged on top">
            Put commits back
          </button>
        ) : (
          <button className="link-btn" disabled={busy || !info?.commits.length} onClick={uncommit} title="git reset --soft to where the branch started; nothing is lost">
            Un-commit for review
          </button>
        )}
        <span className="grow" />
        <button className="btn small" disabled={busy} onClick={() => answerApproval(a, "deny")}>
          Deny
        </button>
        <button className="btn small primary" disabled={busy || !!heldHead} title={heldHead ? "Put the commits back first" : ""} onClick={() => answerApproval(a, "once")}>
          Approve push
        </button>
      </div>
    </div>
  );
}

/** A tool call outside the project policy, from the orchestrator or a worker. One tap answers it. */
function ApprovalCard({ a, now }: { a: Approval; now: number }) {
  if (isPush(a.tool, a.input)) return <PushReviewCard a={a} now={now} />;
  return <PlainApprovalCard a={a} now={now} />;
}

function PlainApprovalCard({ a, now }: { a: Approval; now: number }) {
  const [rule, setRule] = useState(a.rule);
  const [busy, setBusy] = useState(false);
  const go = async (answer: "once" | "always" | "deny") => {
    setBusy(true);
    try {
      await answerApproval(a, answer, rule);
    } catch (e) {
      useUI.getState().notify(String(e));
      setBusy(false);
    }
  };
  return (
    <div className="sess-card st-blocked needs-card approval-card">
      <div className="sess-top">
        <span className="sess-state st-blocked">Approve</span>
        <span className="muted small">waiting {ago(now - a.at)}</span>
      </div>
      <div className="sess-title">
        {a.who} wants to use {a.tool}
      </div>
      <div className="muted small truncate" title={a.cwd}>
        {a.projectName} · 📁 {folderOf(a.cwd)}
      </div>
      <pre className="needs-input">{preview(a)}</pre>
      <label className="muted small approval-rule">
        Always-allow rule
        <input className="text-input" value={rule} onChange={(e) => setRule(e.target.value)} spellCheck={false} />
      </label>
      <div className="sess-foot">
        <span className="grow" />
        <button className="btn small" disabled={busy} onClick={() => go("deny")}>
          Deny
        </button>
        <button className="btn small" disabled={busy} onClick={() => go("once")}>
          Allow once
        </button>
        <button className="btn small primary" disabled={busy || !rule.trim()} onClick={() => go("always")} title="Adds the rule to this project's policy, so it never asks again">
          Always allow for project
        </button>
      </div>
    </div>
  );
}

/** Count for the Sidebar badge. */
export function NeedsBadge() {
  const { items } = useNeeds();
  const approvals = useOrchestra((s) => s.approvals.length);
  const n = items.filter(isUrgent).length + approvals;
  return n ? <span className="needs-badge" title="Sessions and chats waiting for your answer or OK">{n}</span> : null;
}
