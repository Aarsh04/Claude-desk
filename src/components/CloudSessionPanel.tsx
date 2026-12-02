import { useState } from "react";
import { useSettings } from "../lib/settings";
import { useUI } from "../lib/store";
import { cloudSessionId, cloudUrl, forgetCloudSession, loadCloudSessions, messageCloudSession, rememberCloudSession } from "../lib/cloudSessions";

const FOLDER_KEY = "claude-desk.cloudFolder";

function lastFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * Start or attach to a Claude Code cloud session (runs on Anthropic's servers, shows on claude.ai/code).
 * Uses `claude --cloud` in a Terminal window: the CLI handles sign-in, repo upload and the live view.
 */
export function CloudSessionPanel({ onClose }: { onClose: () => void }) {
  const [task, setTask] = useState("");
  const [folder, setFolder] = useState(lastFolder);
  const [attach, setAttach] = useState("");
  const claudePath = useSettings((s) => s.claudePath);
  const notify = useUI((s) => s.notify);
  const [known, setKnown] = useState(loadCloudSessions);
  const [target, setTarget] = useState(known[0]?.id ?? "");
  const [msg, setMsg] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  const send = async () => {
    const id = cloudSessionId(target);
    if (!id) return notify("Paste a claude.ai/code link or a session_… id.");
    setSending(true);
    setSent(null);
    try {
      await messageCloudSession(id, msg.trim());
      setKnown(loadCloudSessions());
      setSent(id);
      setMsg("");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const run = async (args: string[]) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("cc_terminal", { cwd: folder.trim() || "~/", args, customPath: claudePath || null });
      try {
        localStorage.setItem(FOLDER_KEY, folder.trim());
      } catch {
        /* ignore */
      }
      notify("Opened in Terminal");
      onClose();
    } catch (e) {
      notify(String(e));
    }
  };
  const pick = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true });
      if (typeof dir === "string") setFolder(dir);
    } catch (e) {
      notify(String(e));
    }
  };
  const openWeb = async (url = "https://claude.ai/code") => {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } catch (e) {
      notify(String(e));
    }
  };

  return (
    <div className="cloud-panel">
      <div className="row-btns">
        <strong className="grow">New cloud session</strong>
        <button className="link-btn" onClick={() => openWeb()}>
          See cloud sessions on claude.ai/code ↗
        </button>
        <button className="link-btn" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="muted small">
        Runs on Anthropic's servers on your Claude plan, keeps going when this computer sleeps, and shows up on claude.ai/code and in the Claude
        app. The folder should be a git repo with a GitHub remote.
      </div>
      <textarea className="text-input" rows={3} placeholder="What should it do?" value={task} onChange={(e) => setTask(e.target.value)} />
      <div className="row-btns">
        <input className="text-input grow" placeholder="Repo folder, e.g. ~/AndroidStudioProjects/Android" value={folder} onChange={(e) => setFolder(e.target.value)} />
        <button className="btn" onClick={pick}>
          Choose…
        </button>
        <button className="btn primary" disabled={!task.trim()} onClick={() => run(["--cloud", task.trim()])}>
          Start in Terminal
        </button>
      </div>
      <div className="row-btns">
        <input
          className="text-input grow"
          placeholder="Or attach to one: paste a claude.ai/code link or session id"
          value={attach}
          onChange={(e) => setAttach(e.target.value)}
        />
        <button
          className="btn"
          disabled={!attach.trim()}
          onClick={() => {
            const id = cloudSessionId(attach);
            if (id) setKnown(rememberCloudSession({ id }));
            run(["--cloud", attach.trim()]);
          }}
        >
          Attach
        </button>
      </div>
      <strong style={{ marginTop: 6 }}>Message a cloud session</strong>
      <div className="muted small">
        Sends your message into the session with <code>claude -p --cloud</code>. Claude replies in the cloud session, so open it on claude.ai/code to
        read the answer; the reply isn't sent back here.
      </div>
      <div className="row-btns">
        <input
          className="text-input grow"
          list="desk-cloud-known"
          placeholder="claude.ai/code link or session id"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
        <datalist id="desk-cloud-known">
          {known.map((k) => (
            <option key={k.id} value={k.id}>
              {k.title !== k.id ? k.title : k.lastMessage ?? ""}
            </option>
          ))}
        </datalist>
      </div>
      <textarea
        className="text-input"
        rows={2}
        placeholder="Message"
        value={msg}
        onChange={(e) => setMsg(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && msg.trim() && target.trim() && !sending) void send();
        }}
      />
      <div className="row-btns">
        <button className="btn primary" disabled={!msg.trim() || !target.trim() || sending} onClick={send}>
          {sending ? "Sending…" : "Send"}
        </button>
        {sent && (
          <span className="small">
            Sent.{" "}
            <button className="link-btn" onClick={() => openWeb(cloudUrl(sent))}>
              Open the session ↗
            </button>
          </span>
        )}
      </div>
      {known.length > 0 && (
        <div className="cloud-known">
          {known.slice(0, 8).map((k) => (
            <div key={k.id} className="row-btns small">
              <button className="link-btn truncate grow" title={k.id} onClick={() => setTarget(k.id)}>
                {k.title !== k.id ? k.title : k.id}
                {k.lastMessage ? <span className="muted"> · {k.lastMessage}</span> : null}
              </button>
              <button className="link-btn" onClick={() => openWeb(cloudUrl(k.id))}>
                Open ↗
              </button>
              <button className="link-btn" title="Forget" onClick={() => setKnown(forgetCloudSession(k.id))}>
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="row-btns">
        <button className="btn" onClick={() => run(["--teleport"])} title="Claude Code's own picker of your cloud sessions; pick one to continue it on this Mac">
          Browse my cloud sessions…
        </button>
        <span className="muted small">Opens Claude Code's teleport picker in Terminal. Claude Code has no supported way to list cloud sessions for other apps yet.</span>
      </div>
    </div>
  );
}
