import { useEffect } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Sidebar } from "./components/Sidebar";
import { ChatView } from "./components/ChatView";
import { ProjectPanel } from "./components/ProjectPanel";
import { ProjectHome } from "./components/ProjectHome";
import { SessionsView } from "./components/SessionsView";
import { WatchersView } from "./components/WatchersView";
import { startWatcherRunner } from "./lib/watchers";
import { LocksView } from "./components/LocksView";
import { InboxView } from "./components/InboxView";
import { SessionDetail } from "./components/SessionDetail";
import { CommandPalette } from "./components/CommandPalette";
import { SettingsModal } from "./components/SettingsModal";
import { createChat } from "./lib/actions";
import { db } from "./lib/db";
import { loadKeyFromKeychain, useSettings } from "./lib/settings";
import { useUI } from "./lib/store";

export default function App() {
  const theme = useSettings((s) => s.theme);
  const { chatId, scope, projectPanel, sidebarOpen, paletteOpen, settingsOpen, toast } = useUI();
  const chat = useLiveQuery(() => (chatId ? db.chats.get(chatId) : undefined), [chatId]);

  useEffect(() => startWatcherRunner(() => useSettings.getState().claudePath || undefined), []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    loadKeyFromKeychain().then(() => {
      const st = useSettings.getState();
      const ccMode = st.backend === "claude-code" && "__TAURI_INTERNALS__" in window;
      if (!ccMode && !st.apiKey) useUI.getState().set({ settingsOpen: true });
    });
  }, []);

  // Global keyboard shortcuts.
  useEffect(() => {
    const onKey = async (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const ui = useUI.getState();
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        ui.set({ paletteOpen: !ui.paletteOpen });
      } else if (mod && e.key.toLowerCase() === "n" && !e.shiftKey) {
        e.preventDefault();
        const id = await createChat({ projectId: ui.scope.kind === "project" ? ui.scope.id : null });
        ui.openChat(id);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        ui.set({ settingsOpen: true });
      } else if (mod && e.key === "\\") {
        e.preventDefault();
        ui.set({ sidebarOpen: !ui.sidebarOpen });
      } else if (mod && e.key === ".") {
        e.preventDefault();
        ui.set({ projectPanel: !ui.projectPanel });
      } else if (e.key === "Escape") {
        if (ui.paletteOpen) ui.set({ paletteOpen: false });
        else if (ui.settingsOpen) ui.set({ settingsOpen: false });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A chat that was deleted elsewhere: fall back to the project home.
  useEffect(() => {
    if (chatId && chat === undefined) {
      db.chats.get(chatId).then((c) => {
        if (!c) useUI.getState().openChat(null);
      });
    }
  }, [chatId, chat]);

  const projectId = chat ? chat.projectId : scope.kind === "project" ? scope.id : null;

  return (
    <div className={`app ${sidebarOpen ? "" : "no-sidebar"}`}>
      {sidebarOpen && <Sidebar />}
      <main className="main">
        {chat ? <ChatView chat={chat} /> : scope.kind === "sessions" ? <SessionsView /> : scope.kind === "needs" ? <InboxView /> : scope.kind === "cc" ? <SessionDetail key={scope.id} {...scope} /> : scope.kind === "watchers" ? <WatchersView /> : scope.kind === "locks" ? <LocksView /> : <ProjectHome />}
      </main>
      {projectPanel && projectId && <ProjectPanel projectId={projectId} />}
      {paletteOpen && <CommandPalette />}
      {settingsOpen && <SettingsModal />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
