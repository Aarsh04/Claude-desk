import { create } from "zustand";

/**
 * Watchers: poll a GitHub PR (via the local `gh`) or a Slack channel, and when something
 * new shows up, wake a chosen local Claude Code session with `claude -p --resume <id>`.
 * Replaces running `/loop` inside a session just to poll.
 */

export type WatcherKind = "github-pr" | "slack";

export interface WatchEvent {
  id: string;
  kind: string;
  author: string;
  body: string;
  url: string;
  createdAt: string;
}

export interface Watcher {
  id: string;
  kind: WatcherKind;
  repo: string;
  number: number;
  channel: string;
  sessionId: string;
  cwd: string;
  title: string;
  intervalSec: number;
  seen: string[];
  enabled: boolean;
  lastRun: number;
  lastResult: string;
  status?: "idle" | "checking" | "running" | "error";
}

const KEY = "claude-desk.watchers";
const TOKEN_KEY = "claude-desk.slackToken";
const STREAM = ["-p", "--output-format", "stream-json", "--verbose"];
const MAX_SEEN = 2000;

/** Events not yet seen, in their original order. Pure. */
export function diffEvents(seen: string[], events: WatchEvent[]): WatchEvent[] {
  const s = new Set(seen);
  const out: WatchEvent[] = [];
  for (const e of events) {
    if (!s.has(e.id)) {
      s.add(e.id);
      out.push(e);
    }
  }
  return out;
}

export function watcherLabel(w: Pick<Watcher, "kind" | "repo" | "number" | "channel">): string {
  return w.kind === "github-pr" ? `PR ${w.repo}#${w.number}` : `Slack channel ${w.channel}`;
}

/** The prompt sent to the resumed session. Pure. */
export function buildPrompt(w: Pick<Watcher, "kind" | "repo" | "number" | "channel">, events: WatchEvent[]): string {
  const lines = events.map((e) => {
    const body = e.body.replace(/\s+/g, " ").trim();
    return `- [${e.kind}${e.author ? ` by ${e.author}` : ""}] ${body}${e.url ? ` (${e.url})` : ""}`;
  });
  return `New events on ${watcherLabel(w)}:\n${lines.join("\n")}\n\nHandle them: reply/fix as appropriate, then summarise.`;
}

function load(): Watcher[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Watcher[]).map((w) => ({ ...w, status: "idle" as const })) : [];
  } catch {
    return [];
  }
}

function save(ws: Watcher[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(ws.map(({ status: _s, ...w }) => w)));
  } catch {
    /* ignore */
  }
}

export function getSlackToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSlackToken(t: string) {
  try {
    localStorage.setItem(TOKEN_KEY, t.trim());
  } catch {
    /* ignore */
  }
}

interface WatchersState {
  watchers: Watcher[];
  add: (w: Omit<Watcher, "id" | "seen" | "lastRun" | "lastResult" | "enabled">) => Promise<void>;
  update: (id: string, patch: Partial<Watcher>) => void;
  remove: (id: string) => void;
}

export const useWatchers = create<WatchersState>((set, get) => ({
  watchers: load(),
  add: async (w) => {
    // Everything already there at creation time counts as seen.
    const events = await fetchEvents(w);
    const watcher: Watcher = {
      ...w,
      id: globalThis.crypto?.randomUUID?.() ?? String(Date.now()),
      seen: events.map((e) => e.id).slice(-MAX_SEEN),
      enabled: true,
      lastRun: Date.now(),
      lastResult: `Watching. ${events.length} existing event(s) skipped.`,
      status: "idle",
    };
    const ws = [...get().watchers, watcher];
    set({ watchers: ws });
    save(ws);
  },
  update: (id, patch) => {
    const ws = get().watchers.map((w) => (w.id === id ? { ...w, ...patch } : w));
    set({ watchers: ws });
    save(ws);
  },
  remove: (id) => {
    const ws = get().watchers.filter((w) => w.id !== id);
    set({ watchers: ws });
    save(ws);
  },
}));

async function slackEvents(channel: string, oldest?: string): Promise<WatchEvent[]> {
  const token = getSlackToken();
  if (!token) throw new Error("Add a Slack token on the Watchers page first.");
  const { fetch } = await import("@tauri-apps/plugin-http");
  const q = new URLSearchParams({ channel, limit: "50" });
  if (oldest) q.set("oldest", oldest);
  const r = await fetch(`https://slack.com/api/conversations.history?${q}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = (await r.json()) as { ok: boolean; error?: string; messages?: { ts: string; user?: string; bot_id?: string; text?: string; subtype?: string }[] };
  if (!j.ok) throw new Error(`Slack: ${j.error ?? r.status}`);
  return (j.messages ?? [])
    .filter((m) => !m.subtype || m.subtype === "bot_message")
    .reverse()
    .map((m) => ({
      id: `slack:${m.ts}`,
      kind: "slack message",
      author: m.user ?? m.bot_id ?? "",
      body: (m.text ?? "").slice(0, 500),
      url: "",
      createdAt: new Date(Number(m.ts) * 1000).toISOString(),
    }));
}

export async function fetchEvents(w: Pick<Watcher, "kind" | "repo" | "number" | "channel">): Promise<WatchEvent[]> {
  if (w.kind === "github-pr") {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<WatchEvent[]>("gh_pr_events", { repo: w.repo.trim(), number: w.number });
  }
  return slackEvents(w.channel.trim());
}

const busy = new Set<string>();
/** Sessions a watcher is resuming right now: two runs on one session would interleave its transcript. */
const busySessions = new Set<string>();
const ACTIVE_MS = 60_000;

/** True when the session's transcript changed in the last minute (someone is working in it). */
async function sessionActive(sessionId: string): Promise<boolean> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const list = await invoke<{ id: string; modifiedMs: number }[]>("cc_sessions", { days: 1, limit: 200 });
    const s = list.find((x) => x.id === sessionId);
    return !!s && Date.now() - s.modifiedMs < ACTIVE_MS;
  } catch {
    return false;
  }
}

/** Poll one watcher now; wakes its session if there is anything new. */
export async function checkWatcher(id: string, customPath?: string): Promise<void> {
  const st = useWatchers.getState();
  const w = st.watchers.find((x) => x.id === id);
  if (!w || busy.has(id)) return;
  busy.add(id);
  let claimed = "";
  st.update(id, { status: "checking" });
  try {
    const events = await fetchEvents(w);
    const fresh = diffEvents(w.seen, events);
    if (!fresh.length) {
      st.update(id, { status: "idle", lastRun: Date.now() });
      return;
    }
    if (busySessions.has(w.sessionId) || (await sessionActive(w.sessionId))) {
      // Leave the events unseen so the next poll delivers them once the session is quiet.
      st.update(id, { status: "idle", lastRun: Date.now(), lastResult: `${fresh.length} new event(s) waiting: the session is in use, will retry.` });
      return;
    }
    busySessions.add(w.sessionId);
    claimed = w.sessionId;
    // Mark as seen before running, so a slow or failed run is not repeated every poll.
    st.update(id, { status: "running", lastRun: Date.now(), seen: [...w.seen, ...fresh.map((e) => e.id)].slice(-MAX_SEEN) });
    const { ccStreamReply } = await import("./ccBackend");
    const r = await ccStreamReply({
      customPath,
      plan: { args: [...STREAM, "--resume", w.sessionId], cwd: w.cwd, prompt: buildPrompt(w, fresh), files: [] },
    });
    useWatchers.getState().update(id, { status: "idle", lastResult: `${fresh.length} new event(s) handled.\n\n${r.text.trim()}` });
  } catch (e) {
    useWatchers.getState().update(id, { status: "error", lastRun: Date.now(), lastResult: `Error: ${e instanceof Error ? e.message : String(e)}` });
  } finally {
    busy.delete(id);
    if (claimed) busySessions.delete(claimed);
  }
}

let started = false;

/** Start the background poller once; returns a stop function. */
export function startWatcherRunner(getCustomPath: () => string | undefined): () => void {
  if (started || !("__TAURI_INTERNALS__" in globalThis)) return () => {};
  started = true;
  const tick = () => {
    const now = Date.now();
    for (const w of useWatchers.getState().watchers) {
      if (w.enabled && now - w.lastRun >= Math.max(30, w.intervalSec) * 1000) void checkWatcher(w.id, getCustomPath());
    }
  };
  const t = setInterval(tick, 15_000);
  return () => {
    clearInterval(t);
    started = false;
  };
}
