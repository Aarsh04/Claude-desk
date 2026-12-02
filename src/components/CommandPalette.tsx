import { useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { createChat } from "../lib/actions";
import { db } from "../lib/db";
import { searchChats } from "../lib/search";
import { useUI } from "../lib/store";

type Item =
  | { kind: "hit"; chatId: string; messageId?: string; title: string; snippet: string; project?: string; color?: string }
  | { kind: "project"; id: string; name: string; color: string }
  | { kind: "cmd"; label: string; run: () => void };

export function CommandPalette() {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const data = useLiveQuery(async () => ({
    chats: await db.chats.toArray(),
    messages: await db.messages.toArray(),
    projects: await db.projects.toArray(),
  }));
  const ui = useUI.getState;

  useEffect(() => inputRef.current?.focus(), []);

  const items: Item[] = useMemo(() => {
    if (!data) return [];
    const pmap = new Map(data.projects.map((p) => [p.id, p]));
    const out: Item[] = [];
    const ql = q.trim().toLowerCase();
    if (!ql) {
      out.push(
        { kind: "cmd", label: "New chat", run: async () => ui().openChat(await createChat({ projectId: ui().scope.kind === "project" ? (ui().scope as { id: string }).id : null })) },
        { kind: "cmd", label: "Open settings", run: () => ui().set({ settingsOpen: true, paletteOpen: false }) },
        { kind: "cmd", label: "Go to Inbox", run: () => (ui().setScope({ kind: "inbox" }), ui().set({ paletteOpen: false })) },
      );
      for (const p of data.projects) out.push({ kind: "project", id: p.id, name: p.name, color: p.color });
      for (const c of [...data.chats].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)) {
        const p = c.projectId ? pmap.get(c.projectId) : undefined;
        out.push({ kind: "hit", chatId: c.id, title: c.title, snippet: "Recent", project: p?.name, color: p?.color });
      }
      return out;
    }
    for (const p of data.projects) if (p.name.toLowerCase().includes(ql)) out.push({ kind: "project", id: p.id, name: p.name, color: p.color });
    for (const h of searchChats(data.chats, data.messages, q, 40)) {
      const c = data.chats.find((x) => x.id === h.chatId);
      const p = c?.projectId ? pmap.get(c.projectId) : undefined;
      out.push({ kind: "hit", chatId: h.chatId, messageId: h.messageId, title: h.title, snippet: h.snippet, project: p?.name, color: p?.color });
    }
    return out;
  }, [q, data]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => setSel(0), [q]);

  const run = (it: Item | undefined) => {
    if (!it) return;
    if (it.kind === "hit") {
      const c = data?.chats.find((x) => x.id === it.chatId);
      if (c) ui().setScope(c.projectId ? { kind: "project", id: c.projectId } : { kind: "inbox" });
      ui().openChat(it.chatId, it.messageId ?? null);
    } else if (it.kind === "project") {
      ui().setScope({ kind: "project", id: it.id });
      ui().set({ paletteOpen: false });
    } else it.run();
  };

  return (
    <div className="modal-backdrop top" onMouseDown={(e) => e.target === e.currentTarget && ui().set({ paletteOpen: false })}>
      <div className="palette" role="dialog" aria-label="Search">
        <input
          ref={inputRef}
          className="palette-input"
          placeholder="Search all chats…  (words are ANDed, #tag to filter, &quot;exact phrase&quot;)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(s + 1, items.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), run(items[sel]));
          }}
        />
        <div className="palette-list">
          {items.map((it, i) => (
            <button
              key={i}
              className={`palette-item ${i === sel ? "on" : ""}`}
              onMouseEnter={() => setSel(i)}
              onClick={() => run(it)}
              ref={(el) => {
                if (i === sel && el) el.scrollIntoView({ block: "nearest" });
              }}
            >
              {it.kind === "hit" && (
                <>
                  <div className="pi-title">
                    {it.project && <span className="proj-dot" style={{ background: it.color }} />} {it.title}
                    {it.project && <span className="muted small"> · {it.project}</span>}
                  </div>
                  <div className="pi-snippet muted small">{it.snippet}</div>
                </>
              )}
              {it.kind === "project" && (
                <div className="pi-title">
                  <span className="proj-dot" style={{ background: it.color }} /> Project: {it.name}
                </div>
              )}
              {it.kind === "cmd" && <div className="pi-title">↳ {it.label}</div>}
            </button>
          ))}
          {q && items.length === 0 && <div className="empty-hint">No matches.</div>}
        </div>
      </div>
    </div>
  );
}
