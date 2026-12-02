import { useState } from "react";
import { useSettings } from "../lib/settings";
import { useUI } from "../lib/store";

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
  const openWeb = async () => {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl("https://claude.ai/code");
    } catch (e) {
      notify(String(e));
    }
  };

  return (
    <div className="cloud-panel">
      <div className="row-btns">
        <strong className="grow">New cloud session</strong>
        <button className="link-btn" onClick={openWeb}>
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
        <button className="btn" disabled={!attach.trim()} onClick={() => run(["--cloud", attach.trim()])}>
          Attach
        </button>
      </div>
      <div className="row-btns">
        <button className="btn" onClick={() => run(["--teleport"])} title="Claude Code's own picker of your cloud sessions; pick one to continue it on this Mac">
          Browse my cloud sessions…
        </button>
        <span className="muted small">Opens Claude Code's teleport picker in Terminal. Claude Code has no supported way to list cloud sessions for other apps yet.</span>
      </div>
    </div>
  );
}
