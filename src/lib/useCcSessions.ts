import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { isTauri } from "./claude";
import { classify, sessionTitle, type CcSession } from "./sessions";
import { buildNeeds, loadDismissed, newlyBlocked, saveDismissed, type LiveChatNeed } from "./needs";
import { useUI, type LiveReply } from "./store";

interface CcState {
  sessions: CcSession[] | null;
  error: string | null;
  now: number;
}

/** One shared poller of local Claude Code sessions (last day), used by the Sidebar badge and the "Needs you" view. */
const useCc = create<CcState>(() => ({ sessions: null, error: null, now: Date.now() }));

/** Sessions the user dismissed from the inbox. */
export const useDismissed = create<{ map: Record<string, number>; dismiss: (id: string, modifiedMs: number) => void }>((set, get) => ({
  map: loadDismissed(),
  dismiss: (id, modifiedMs) => {
    const map = { ...get().map, [id]: modifiedMs };
    saveDismissed(map);
    set({ map });
  },
}));

let subscribers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let blocked: Set<string> | null = null;

function notifyBlocked(list: CcSession[]) {
  if (typeof Notification === "undefined" || !list.length) return;
  const show = () => {
    for (const s of list.slice(0, 3)) {
      try {
        const asks = s.pendingTool === "AskUserQuestion" || s.pendingTool === "ExitPlanMode";
        new Notification(asks ? "Claude Code has a question for you" : `Claude Code may need your OK: ${s.pendingTool}`, { body: `${sessionTitle(s)}\n${s.pendingInput || ""}`.trim() });
      } catch {
        /* notifications unsupported */
      }
    }
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") Notification.requestPermission().then((p) => p === "granted" && show()).catch(() => {});
}

async function poll() {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const all = await invoke<CcSession[]>("cc_sessions", { days: 1, limit: 200 });
    // Chats in this app are saved as Claude Code sessions too; they belong in the chat list, not the inbox.
    const { db } = await import("./db");
    const mine = new Set((await db.chats.toArray()).flatMap((c) => [c.cc?.sessionId, ...(c.contextFloor?.sessions ?? [])]).filter(Boolean));
    const list = all.filter((s) => !mine.has(s.id) && !/[\\/]\.claude-desk[\\/]chats[\\/]/.test(s.cwd));
    const now = Date.now();
    // Skip the first poll so app start doesn't fire a burst of notifications for old blocks.
    if (blocked) notifyBlocked(newlyBlocked(blocked, list, now));
    blocked = new Set(list.filter((s) => classify(s, now) === "blocked").map((s) => s.id));
    useCc.setState({ sessions: list, error: null, now });
  } catch (e) {
    useCc.setState({ error: String(e), now: Date.now() });
  }
}

export function useCcSessions(): CcState {
  useEffect(() => {
    if (!isTauri()) return;
    if (subscribers++ === 0) {
      poll();
      timer = setInterval(poll, 4000);
    }
    return () => {
      if (--subscribers === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return useCc();
}

const chatSeen = new Map<string, number>();

/** In-app chats with a live reply or a file write waiting for approval, as inbox entries. */
export function liveChatNeeds(live: Record<string, LiveReply>, titles: Record<string, string>): LiveChatNeed[] {
  for (const id of [...chatSeen.keys()]) if (!live[id]) chatSeen.delete(id);
  return Object.entries(live)
    .filter(([, r]) => !!r.pendingEdit)
    .map(([chatId, r]) => {
    if (!chatSeen.has(chatId)) chatSeen.set(chatId, Date.now());
    const pe = r.pendingEdit;
    return {
      chatId,
      title: titles[chatId] || "Chat",
      since: chatSeen.get(chatId)!,
      approval: !!pe,
      detail: pe ? `Wants to ${pe.isNew ? "create" : "edit"} ${pe.path}` : r.status || "",
    };
    });
}

const NO_TITLES: Record<string, string> = {};

/** Everything waiting on the user: shared by the Sidebar badge and InboxView. */
export function useNeeds(titles: Record<string, string> = NO_TITLES) {
  const { sessions, error, now } = useCcSessions();
  const live = useUI((s) => s.live);
  const dismissed = useDismissed((s) => s.map);
  const items = useMemo(() => buildNeeds(sessions ?? [], liveChatNeeds(live, titles), now, dismissed), [sessions, live, titles, now, dismissed]);
  return { items, error, loaded: sessions !== null, now };
}
