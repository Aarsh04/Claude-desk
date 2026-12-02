import { useEffect, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { useUI } from "../lib/store";
import { useSettings } from "../lib/settings";
import { describeError } from "../lib/claude";
import { folderOf } from "../lib/sessions";
import { resumeCommand } from "../lib/needs";
import { MOD } from "../lib/platform";

interface CcTurn {
  role: "user" | "assistant";
  text: string;
  tools: string[];
  timestamp: string;
}

const STREAM = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];

/** One Claude Code session: its conversation, and a box to reply by resuming it with `claude -p --resume`. */
export function SessionDetail({ id, file, cwd, title, from = "needs" }: { id: string; file: string; cwd: string; title: string; from?: "needs" | "sessions" }) {
  const [turns, setTurns] = useState<CcTurn[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<"default" | "acceptEdits">("default");
  const [live, setLive] = useState<{ text: string; status: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const resolved = useRef("");
  const bottom = useRef<HTMLDivElement>(null);
  const notify = useUI((s) => s.notify);
  const setScope = useUI((s) => s.setScope);
  const claudePath = useSettings((s) => s.claudePath);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        // Opened from Project mode with only an id: find its file.
        let f = file || resolved.current;
        if (!f) {
          const all = await invoke<{ id: string; file: string }[]>("cc_sessions", { days: 30, limit: 500 });
          f = resolved.current = all.find((x) => x.id === id)?.file ?? "";
          if (!f) throw new Error("This session's transcript isn't on disk yet.");
        }
        const t = await invoke<CcTurn[]>("cc_transcript", { file: f });
        if (alive) {
          setTurns(t);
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
  }, [file, id]);

  const count = turns?.length ?? 0;
  useEffect(() => bottom.current?.scrollIntoView({ block: "end" }), [count, live?.text]);

  const openTerminal = async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("cc_open_terminal", { cwd, sessionId: id, customPath: claudePath || null });
    } catch (e) {
      notify(String(e));
    }
  };

  const send = async () => {
    const prompt = draft.trim();
    if (!prompt || live) return;
    setDraft("");
    const ctl = new AbortController();
    abort.current = ctl;
    setLive({ text: "", status: "Resuming the session…" });
    try {
      const { ccStreamReply } = await import("../lib/ccBackend");
      const orch = await import("../lib/orchestraRun");
      const owner = await orch.orchestraSessionOwner(id);
      const cbs = {
        signal: ctl.signal,
        onText: (text: string) => setLive((l) => ({ text, status: l?.status ?? "" })),
        onStatus: (status: string) => setLive((l) => ({ text: l?.text ?? "", status })),
      };
      if (owner) {
        // A Project-mode session: talk to it directly under the project's policy (no repeat prompts).
        const r = await orch.directTurn(owner.projectId, id, cwd, prompt, cbs);
        if (owner.who !== "the code orchestrator")
          orch.noteForOrchestrator(owner.projectId, `[The user talked to ${owner.who} directly]\nUser: ${prompt.slice(0, 600)}\n${owner.who}: ${r.text.slice(0, 800)}\n(Record this in orchestra/state.md.)`);
      } else {
        const args = [...STREAM, "--resume", id, ...(mode === "acceptEdits" ? ["--permission-mode", "acceptEdits"] : [])];
        await ccStreamReply({ customPath: claudePath || undefined, plan: { args, cwd, prompt, files: [] }, ...cbs });
      }
    } catch (e) {
      notify(describeError(e));
      setDraft(prompt);
    } finally {
      setLive(null);
      abort.current = null;
    }
  };

  return (
    <div className="sessions sess-detail">
      <header className="sessions-head">
        <div style={{ minWidth: 0 }}>
          <button className="link-btn" onClick={() => setScope({ kind: from })}>
            ← {from === "needs" ? "Needs you" : "Claude Code sessions"}
          </button>
          <h1 className="truncate" title={title}>
            {title}
          </h1>
          <div className="muted small truncate" title={cwd}>
            📁 {folderOf(cwd)} · {cwd}
          </div>
        </div>
        <div className="row-btns">
          <button className="btn primary" onClick={openTerminal} title="Open a Terminal window running claude --resume for this session">
            Open in Terminal
          </button>
          <button
            className="btn"
            onClick={() => {
              navigator.clipboard.writeText(resumeCommand({ id, cwd } as never)).catch(() => {});
              notify("Copied resume command");
            }}
          >
            Copy resume command
          </button>
        </div>
      </header>

      {error && <div className="error-box">{error}</div>}
      <div className="sessions-body sess-transcript">
        {turns === null && !error && <div className="empty-hint">Reading the session…</div>}
        {turns?.map((t, i) => (
          <div key={i} className={`msg ${t.role}`}>
            <div className="muted small">{t.role === "user" ? "You" : "Claude"}</div>
            {t.text && (t.role === "assistant" ? <Markdown text={t.text} /> : <div className="sess-user-text">{t.text}</div>)}
            {t.tools.length > 0 && (
              <div className="tool-calls">
                {t.tools.map((x, j) => (
                  <span key={j} className="tool-chip" title={x}>
                    ⚙ {x}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
        {live && (
          <div className="msg assistant">
            <div className="muted small">Claude {live.status && `· ${live.status}`}</div>
            {live.text && <Markdown text={live.text} />}
          </div>
        )}
        <div ref={bottom} />
      </div>

      <div className="sess-reply">
        <textarea
          className="text-input"
          rows={3}
          placeholder={`Reply to this session… (${MOD}+Enter to send)`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="row-btns">
          <select value={mode} onChange={(e) => setMode(e.target.value as "default")} title="Replies run without a terminal, so Claude can't stop to ask for permission">
            <option value="default">Only pre-approved tools</option>
            <option value="acceptEdits">Also allow file edits</option>
          </select>
          <span className="muted small grow">
            Runs <code>claude --resume</code> here. For commands that need your OK, use Open in Terminal.
          </span>
          {live ? (
            <button className="btn" onClick={() => abort.current?.abort()}>
              Stop
            </button>
          ) : (
            <button className="btn primary" disabled={!draft.trim()} onClick={send}>
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
