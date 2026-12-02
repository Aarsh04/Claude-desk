import { useSettings } from "./settings";

/** A cloud session Desk has started, attached to or messaged (Claude Code can't list them for us). */
export interface CloudSession {
  id: string;
  title: string;
  lastUsed: number;
  lastMessage?: string;
}

const KEY = "claude-desk.cloudSessions";

/** `session_…` from a pasted id or claude.ai/code link, or null. Pure. */
export function cloudSessionId(input: string): string | null {
  const m = /(session_[A-Za-z0-9]{10,})/.exec(input.trim());
  return m ? m[1] : null;
}

export const cloudUrl = (id: string) => `https://claude.ai/code/${id}`;

export function loadCloudSessions(): CloudSession[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function rememberCloudSession(s: Partial<CloudSession> & { id: string }): CloudSession[] {
  const list = loadCloudSessions();
  const prev = list.find((x) => x.id === s.id);
  const next: CloudSession = { title: prev?.title || s.title || s.id, lastUsed: Date.now(), ...prev, ...s } as CloudSession;
  next.lastUsed = Date.now();
  const out = [next, ...list.filter((x) => x.id !== s.id)].slice(0, 50);
  try {
    localStorage.setItem(KEY, JSON.stringify(out));
  } catch {
    /* ignore */
  }
  return out;
}

export function forgetCloudSession(id: string): CloudSession[] {
  const out = loadCloudSessions().filter((x) => x.id !== id);
  try {
    localStorage.setItem(KEY, JSON.stringify(out));
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * Send one message to an existing cloud session with the official CLI:
 * `claude -p --cloud <id> --output-format json` (message on stdin). It only delivers the
 * message; the reply happens in the cloud session (claude.ai/code), it isn't streamed back.
 */
export async function messageCloudSession(id: string, message: string): Promise<void> {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const runId = `cloud${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  const lines: string[] = [];
  let exit: { code: number | null; stderr: string } | null = null;
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const ch = new Channel<string>();
  ch.onmessage = (line) => {
    try {
      const ev = JSON.parse(line);
      if (ev.type === "__exit") {
        exit = { code: ev.code, stderr: ev.stderr ?? "" };
        finish();
        return;
      }
    } catch {
      /* not JSON */
    }
    lines.push(line);
  };
  await invoke("cc_run", {
    opts: {
      runId,
      customPath: useSettings.getState().claudePath || null,
      args: ["-p", "--cloud", id, "--output-format", "json"],
      cwd: null,
      prompt: message,
      files: [],
      allowApiKeyEnv: useSettings.getState().ccAllowApiKeyEnv,
    },
    onEvent: ch,
  });
  await done;
  let result: { ok?: boolean; error?: string } | null = null;
  for (const l of lines) {
    try {
      const v = JSON.parse(l);
      if (typeof v === "object" && v && "ok" in v) result = v;
    } catch {
      /* ignore */
    }
  }
  const ex = exit as { code: number | null; stderr: string } | null;
  if (result?.ok === false || (!result && ex?.code !== 0)) {
    const why = result?.error || ex?.stderr.trim().split("\n").pop() || "Claude Code couldn't send the message.";
    throw new Error(/log ?in|expired/i.test(why) ? `${why} (Run \`claude\` in a terminal and /login, then try again.)` : why);
  }
  rememberCloudSession({ id, lastMessage: message.slice(0, 200) });
}
