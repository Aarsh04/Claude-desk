import { useMemo, useState } from "react";
import { UpdateButton } from "./UpdatePanel";
import { useLiveQuery } from "dexie-react-hooks";
import { createChat } from "../lib/actions";
import { db, deleteChat, deleteFolder, deleteProject, forkChat, uid } from "../lib/db";
import { useUI } from "../lib/store";
import type { Chat, Folder, Project } from "../lib/types";
import { InlineInput, PROJECT_COLORS, useMenu, type MenuItem } from "./ui";
import { NeedsBadge } from "./InboxView";
import { MOD } from "../lib/platform";

type Drag = { kind: "chat" | "folder"; id: string };
const DRAG_MIME = "application/x-claude-desk";

function readDrag(e: React.DragEvent): Drag | null {
  try {
    return JSON.parse(e.dataTransfer.getData(DRAG_MIME));
  } catch {
    return null;
  }
}

export function Sidebar() {
  const { scope, chatId, tagFilter, live } = useUI();
  const ui = useUI.getState;
  const projects = useLiveQuery(() => db.projects.orderBy("name").toArray(), []) ?? [];
  const projectId = scope.kind === "project" ? scope.id : null;
  const folders =
    useLiveQuery(
      () => (projectId ? db.folders.where("projectId").equals(projectId).toArray() : db.folders.filter((f) => f.projectId === null).toArray()),
      [projectId],
    ) ?? [];
  const chats =
    useLiveQuery(
      () =>
        projectId
          ? db.chats.where("projectId").equals(projectId).toArray()
          : db.chats.filter((c) => c.projectId === null).toArray(),
      [projectId],
    ) ?? [];
  const counts = useLiveQuery(async () => {
    const all = await db.chats.toArray();
    const m: Record<string, number> = {};
    for (const c of all) m[c.projectId ?? "inbox"] = (m[c.projectId ?? "inbox"] ?? 0) + 1;
    return m;
  }, []) ?? {};

  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState<null | { kind: "project" } | { kind: "folder"; parentId: string | null }>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const menu = useMenu();

  const allTags = useMemo(() => {
    const s = new Map<string, number>();
    for (const c of chats) for (const t of c.tags) s.set(t, (s.get(t) ?? 0) + 1);
    return [...s.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [chats]);

  const visibleChats = chats
    .filter((c) => (showArchived ? c.archived : !c.archived))
    .filter((c) => !tagFilter || c.tags.includes(tagFilter))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const pinned = visibleChats.filter((c) => c.pinned);
  const byFolder = (fid: string | null) => visibleChats.filter((c) => !c.pinned && c.folderId === fid);
  const childFolders = (pid: string | null) =>
    folders.filter((f) => f.parentId === pid).sort((a, b) => a.name.localeCompare(b.name));

  const newChat = async (folderId: string | null = null) => {
    const id = await createChat({ projectId, folderId });
    ui().openChat(id);
  };

  const onDrop = async (e: React.DragEvent, target: { folderId: string | null } | { projectId: string | null }) => {
    e.preventDefault();
    setDropTarget(null);
    const d = readDrag(e);
    if (!d) return;
    if ("projectId" in target) {
      if (d.kind !== "chat") return;
      await db.chats.update(d.id, { projectId: target.projectId, folderId: null });
      ui().notify("Moved chat to project");
      return;
    }
    if (d.kind === "chat") await db.chats.update(d.id, { folderId: target.folderId });
    else {
      // Prevent dropping a folder into itself or its descendants.
      let p = target.folderId;
      while (p) {
        if (p === d.id) return;
        p = folders.find((f) => f.id === p)?.parentId ?? null;
      }
      await db.folders.update(d.id, { parentId: target.folderId });
    }
  };

  const dropProps = (key: string, target: { folderId: string | null } | { projectId: string | null }) => ({
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes(DRAG_MIME)) {
        e.preventDefault();
        setDropTarget(key);
      }
    },
    onDragLeave: () => setDropTarget((t) => (t === key ? null : t)),
    onDrop: (e: React.DragEvent) => onDrop(e, target),
  });

  const chatMenu = (c: Chat): (MenuItem | "sep")[] => [
    { label: "Rename", onClick: () => setEditing(c.id) },
    { label: c.pinned ? "Unpin" : "Pin to top", onClick: () => db.chats.update(c.id, { pinned: !c.pinned }) },
    {
      label: "Duplicate",
      onClick: async () => {
        const id = await forkChat(c.id, "");
        ui().openChat(id);
      },
    },
    { label: c.archived ? "Unarchive" : "Archive", onClick: () => db.chats.update(c.id, { archived: !c.archived }) },
    "sep",
    ...projects
      .filter((p) => p.id !== c.projectId)
      .slice(0, 8)
      .map((p) => ({ label: `Move to ${p.name}`, onClick: () => db.chats.update(c.id, { projectId: p.id, folderId: null }) })),
    ...(c.projectId ? [{ label: "Move to Inbox", onClick: () => db.chats.update(c.id, { projectId: null, folderId: null }) }] : []),
    "sep",
    { label: "Delete chat", danger: true, onClick: () => deleteChat(c.id) },
  ];

  const folderMenu = (f: Folder): (MenuItem | "sep")[] => [
    { label: "New chat here", onClick: () => newChat(f.id) },
    { label: "New sub-folder", onClick: () => setCreating({ kind: "folder", parentId: f.id }) },
    { label: "Rename", onClick: () => setEditing(f.id) },
    "sep",
    { label: "Delete folder (keeps chats)", danger: true, onClick: () => deleteFolder(f.id) },
  ];

  const projectMenu = (p: Project): (MenuItem | "sep")[] => [
    { label: "Rename", onClick: () => setEditing(p.id) },
    ...PROJECT_COLORS.slice(0, 6).map((color, i) => ({
      label: `Color ${i + 1}`,
      hint: "●",
      onClick: () => db.projects.update(p.id, { color }),
    })),
    "sep",
    {
      label: "Delete project and its chats",
      danger: true,
      onClick: async () => {
        await deleteProject(p.id);
        ui().setScope({ kind: "inbox" });
      },
    },
  ];

  const ChatRow = ({ c, depth }: { c: Chat; depth: number }) => (
    <div
      key={c.id}
      className={`row chat-row ${c.id === chatId ? "active" : ""}`}
      style={{ paddingLeft: 10 + depth * 14 }}
      draggable
      onDragStart={(e) => e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ kind: "chat", id: c.id }))}
      onClick={() => ui().openChat(c.id)}
      onContextMenu={(e) => menu.open(e, chatMenu(c))}
      title={c.title}
    >
      {live[c.id] ? <span className="dot pulsing" /> : c.pinned ? <span className="pin">📌</span> : null}
      {editing === c.id ? (
        <InlineInput
          initial={c.title}
          onCommit={(title) => {
            db.chats.update(c.id, { title });
            setEditing(null);
          }}
          onCancel={() => setEditing(null)}
        />
      ) : (
        <span className="row-label">{c.title}</span>
      )}
      <button className="row-more" onClick={(e) => menu.open(e, chatMenu(c))} aria-label="Chat actions">
        ⋯
      </button>
    </div>
  );

  const FolderNode = ({ f, depth }: { f: Folder; depth: number }) => {
    const kids = childFolders(f.id);
    const items = byFolder(f.id);
    return (
      <div key={f.id}>
        <div
          className={`row folder-row ${dropTarget === f.id ? "drop" : ""}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable
          onDragStart={(e) => e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ kind: "folder", id: f.id }))}
          onClick={() => db.folders.update(f.id, { collapsed: !f.collapsed })}
          onContextMenu={(e) => menu.open(e, folderMenu(f))}
          {...dropProps(f.id, { folderId: f.id })}
        >
          <span className="caret">{f.collapsed ? "▸" : "▾"}</span>
          <span className="folder-icon">📁</span>
          {editing === f.id ? (
            <InlineInput
              initial={f.name}
              onCommit={(name) => {
                db.folders.update(f.id, { name });
                setEditing(null);
              }}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <span className="row-label">{f.name}</span>
          )}
          <span className="row-count">{items.length || ""}</span>
          <button className="row-more" onClick={(e) => menu.open(e, folderMenu(f))} aria-label="Folder actions">
            ⋯
          </button>
        </div>
        {!f.collapsed && (
          <>
            {creating?.kind === "folder" && creating.parentId === f.id && (
              <div className="row" style={{ paddingLeft: 20 + (depth + 1) * 14 }}>
                <InlineInput
                  initial=""
                  placeholder="Folder name"
                  onCommit={(name) => addFolder(name, f.id)}
                  onCancel={() => setCreating(null)}
                />
              </div>
            )}
            {kids.map((k) => (
              FolderNode({ f: k, depth: depth + 1 })
            ))}
            {items.map((c) => (
              ChatRow({ c, depth: depth + 1 })
            ))}
          </>
        )}
      </div>
    );
  };

  const addFolder = async (name: string, parentId: string | null) => {
    await db.folders.add({ id: uid(), name, parentId, projectId, createdAt: Date.now() });
    setCreating(null);
  };

  const addProject = async (name: string) => {
    const now = Date.now();
    const id = uid();
    await db.projects.add({
      id,
      name,
      description: "",
      instructions: "",
      color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length],
      createdAt: now,
      updatedAt: now,
    });
    setCreating(null);
    ui().setScope({ kind: "project", id });
    ui().set({ projectPanel: true });
  };

  const scopeName = scope.kind === "project" ? projects.find((p) => p.id === projectId)?.name ?? "Project" : "Inbox";

  return (
    <aside className="sidebar">
      <div className="side-head">
        <div className="brand">
          <span className="brand-mark" />
          Claude Desk
        </div>
        <button className="icon-btn" title={`Settings (${MOD}+,)`} onClick={() => ui().set({ settingsOpen: true })}>
          ⚙
        </button>
      </div>
      <UpdateButton onOpen={() => ui().set({ settingsOpen: true })} />
      <div className="side-actions">
        <button className="btn primary grow" onClick={() => newChat(null)}>
          + New chat <kbd>{MOD} N</kbd>
        </button>
        <button className="btn" title={`Search everything (${MOD}+K)`} onClick={() => ui().set({ paletteOpen: true })}>
          ⌕
        </button>
      </div>

      <div className="side-section">
        <div
          className={`row project-row ${scope.kind === "needs" ? "active" : ""}`}
          onClick={() => ui().setScope({ kind: "needs" })}
          title="Everything waiting on you: blocked Claude Code sessions, finished turns, and chats awaiting approval"
        >
          <span className="cc-icon">●</span>
          <span className="row-label">Needs you</span>
          <NeedsBadge />
        </div>
        <div
          className={`row project-row ${scope.kind === "sessions" ? "active" : ""}`}
          onClick={() => ui().setScope({ kind: "sessions" })}
          title="Every Claude Code session on this computer: what's working, what needs you, context size"
        >
          <span className="cc-icon">⌘</span>
          <span className="row-label">Claude Code sessions</span>
        </div>
        <div
          className={`row project-row ${scope.kind === "watchers" ? "active" : ""}`}
          onClick={() => ui().setScope({ kind: "watchers" })}
          title="Wake a Claude Code session when a PR or Slack channel gets new activity"
        >
          <span className="cc-icon">◉</span>
          <span className="row-label">Watchers</span>
        </div>
        <div
          className={`row project-row ${scope.kind === "locks" ? "active" : ""}`}
          onClick={() => ui().setScope({ kind: "locks" })}
          title="Shared resources (emulators, proxies): who holds what"
        >
          <span className="cc-icon">⚿</span>
          <span className="row-label">Locks</span>
        </div>
      </div>

      <div className="side-section">
        <div className="section-title">
          Projects
          <button className="icon-btn small" title="New project" onClick={() => setCreating({ kind: "project" })}>
            +
          </button>
        </div>
        <div
          className={`row project-row ${scope.kind === "inbox" ? "active" : ""} ${dropTarget === "p:inbox" ? "drop" : ""}`}
          onClick={() => ui().setScope({ kind: "inbox" })}
          {...dropProps("p:inbox", { projectId: null })}
        >
          <span className="proj-dot" style={{ background: "var(--muted)" }} />
          <span className="row-label">Inbox</span>
          <span className="row-count">{counts.inbox ?? ""}</span>
        </div>
        {projects
          .filter((p) => !p.archived)
          .map((p) => (
            <div
              key={p.id}
              className={`row project-row ${projectId === p.id ? "active" : ""} ${dropTarget === `p:${p.id}` ? "drop" : ""}`}
              onClick={() => ui().setScope({ kind: "project", id: p.id })}
              onContextMenu={(e) => menu.open(e, projectMenu(p))}
              {...dropProps(`p:${p.id}`, { projectId: p.id })}
            >
              <span className="proj-dot" style={{ background: p.color }} />
              {editing === p.id ? (
                <InlineInput
                  initial={p.name}
                  onCommit={(name) => {
                    db.projects.update(p.id, { name, updatedAt: Date.now() });
                    setEditing(null);
                  }}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <span className="row-label">{p.name}</span>
              )}
              <span className="row-count">{counts[p.id] ?? ""}</span>
              <button className="row-more" onClick={(e) => menu.open(e, projectMenu(p))} aria-label="Project actions">
                ⋯
              </button>
            </div>
          ))}
        {creating?.kind === "project" && (
          <div className="row">
            <InlineInput initial="" placeholder="Project name" onCommit={addProject} onCancel={() => setCreating(null)} />
          </div>
        )}
      </div>

      <div className="side-section grow-section">
        <div className="section-title">
          <span className="truncate">{scopeName}</span>
          <span className="section-actions">
            <button
              className={`icon-btn small ${showArchived ? "on" : ""}`}
              title={showArchived ? "Showing archived chats" : "Show archived chats"}
              onClick={() => setShowArchived((v) => !v)}
            >
              🗄
            </button>
            <button className="icon-btn small" title="New folder" onClick={() => setCreating({ kind: "folder", parentId: null })}>
              📁+
            </button>
          </span>
        </div>

        {allTags.length > 0 && (
          <div className="tag-strip">
            {allTags.slice(0, 14).map((t) => (
              <button
                key={t}
                className={`tag ${tagFilter === t ? "on" : ""}`}
                onClick={() => ui().set({ tagFilter: tagFilter === t ? null : t })}
              >
                #{t}
              </button>
            ))}
          </div>
        )}

        <div className="tree" {...dropProps("root", { folderId: null })}>
          {pinned.length > 0 && (
            <>
              <div className="subhead">Pinned</div>
              {pinned.map((c) => (
                ChatRow({ c, depth: 0 })
              ))}
              <div className="subhead">Chats</div>
            </>
          )}
          {creating?.kind === "folder" && creating.parentId === null && (
            <div className="row">
              <InlineInput initial="" placeholder="Folder name" onCommit={(n) => addFolder(n, null)} onCancel={() => setCreating(null)} />
            </div>
          )}
          {childFolders(null).map((f) => (
            FolderNode({ f, depth: 0 })
          ))}
          {byFolder(null).map((c) => (
            ChatRow({ c, depth: 0 })
          ))}
          {visibleChats.length === 0 && folders.length === 0 && (
            <div className="empty-hint">
              {showArchived ? "No archived chats." : `No chats yet. Start one with ${MOD}+N. Drag chats onto folders or projects to organize.`}
            </div>
          )}
          {/* Folders whose chats are all filtered out still show above; drop here to move to top level. */}
        </div>
      </div>
      {menu.node}
    </aside>
  );
}
