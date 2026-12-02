import { create } from "zustand";

/** "inbox" = chats without a project. */
export type Scope = { kind: "inbox" } | { kind: "project"; id: string } | { kind: "sessions" } | { kind: "watchers" } | { kind: "locks" } | { kind: "needs" } | { kind: "cc"; id: string; file: string; cwd: string; title: string; from?: "needs" | "sessions" };

export interface PendingEdit {
  path: string;
  oldText: string;
  newText: string;
  isNew: boolean;
  resolve: (approved: boolean) => void;
}

export interface LiveReply {
  text: string;
  thinking: string;
  status: string;
  abort: AbortController;
  /** A file write waiting for the user's OK. */
  pendingEdit?: PendingEdit | null;
}

interface UIState {
  scope: Scope;
  chatId: string | null;
  /** Show the project panel on the right. */
  projectPanel: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  sidebarOpen: boolean;
  tagFilter: string | null;
  /** Message to scroll to after opening a chat from search. */
  focusMessageId: string | null;
  live: Record<string, LiveReply>;
  toast: string | null;

  openChat: (chatId: string | null, focusMessageId?: string | null) => void;
  setScope: (scope: Scope) => void;
  set: (patch: Partial<UIState>) => void;
  setLive: (chatId: string, patch: Partial<LiveReply> | null) => void;
  notify: (msg: string) => void;
}

const SCOPE_KEY = "claude-desk.ui";

function loadUI(): Partial<UIState> {
  try {
    const raw = localStorage.getItem(SCOPE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return {};
}

function saveUI(s: UIState) {
  try {
    localStorage.setItem(
      SCOPE_KEY,
      JSON.stringify({ scope: s.scope, chatId: s.chatId, projectPanel: s.projectPanel, sidebarOpen: s.sidebarOpen }),
    );
  } catch {
    /* ignore */
  }
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const useUI = create<UIState>((set, get) => ({
  scope: { kind: "inbox" },
  chatId: null,
  projectPanel: true,
  paletteOpen: false,
  settingsOpen: false,
  sidebarOpen: true,
  tagFilter: null,
  focusMessageId: null,
  live: {},
  toast: null,
  ...loadUI(),

  openChat: (chatId, focusMessageId = null) => {
    set({ chatId, focusMessageId, paletteOpen: false });
    saveUI(get());
  },
  setScope: (scope) => {
    set({ scope, chatId: null, tagFilter: null });
    saveUI(get());
  },
  set: (patch) => {
    set(patch);
    saveUI(get());
  },
  setLive: (chatId, patch) =>
    set((s) => {
      const live = { ...s.live };
      if (patch === null) delete live[chatId];
      else live[chatId] = { ...(live[chatId] as LiveReply), ...patch };
      return { live };
    }),
  notify: (msg) => {
    set({ toast: msg });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => set({ toast: null }), 2600);
  },
}));
