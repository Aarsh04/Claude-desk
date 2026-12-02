import { useEffect, useMemo, useRef, useState, Fragment } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { usingClaudeCode, contextSize, editAndResend, handoff, regenerate, regenerateWith, retry, sendMessage, stop } from "../lib/actions";
import { chatMessages, db, deleteChat, forkChat, uid } from "../lib/db";
import { chatToMarkdown, saveText, slugify } from "../lib/exporter";
import { EFFORTS, formatCost, formatTokens, MODELS, modelInfo } from "../lib/models";
import { useSettings } from "../lib/settings";
import { useUI } from "../lib/store";
import { isTauri, toolCalls } from "../lib/claude";
import { pickFolder, folderName } from "../lib/folders";
import { hunks, lineDiff } from "../lib/diff";
import type { PendingEdit } from "../lib/store";
import type { Chat, Effort, FileChange, Message } from "../lib/types";
import { Composer } from "./Composer";
import { Markdown } from "./Markdown";
import { InlineInput, useMenu } from "./ui";
import { MOD } from "../lib/platform";

const CONTEXT_WINDOW = 1_000_000;
/** Past this, suggest a hand-off: turns get slower and pricier. */
const CONTEXT_WARN = 150_000;

export function ChatView({ chat }: { chat: Chat }) {
  const messages = useLiveQuery(() => chatMessages(chat.id), [chat.id]) ?? [];
  const project = useLiveQuery(() => (chat.projectId ? db.projects.get(chat.projectId) : undefined), [chat.projectId]);
  const live = useUI((s) => s.live[chat.id]);
  const focusMessageId = useUI((s) => s.focusMessageId);
  const showThinking = useSettings((s) => s.showThinking);
  const mcpAll = useSettings((s) => s.mcpServers);
  const mcpOn = mcpAll.filter((m) => chat.mcpServers?.includes(m.id));
  const [editingTitle, setEditingTitle] = useState(false);
  const [showInstr, setShowInstr] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const menu = useMenu();
  const ui = useUI.getState;

  const totals = useMemo(() => {
    let cost = 0,
      input = 0,
      output = 0,
      cacheRead = 0;
    for (const m of messages) {
      cost += m.costUsd ?? 0;
      input += (m.usage?.input ?? 0) + (m.usage?.cacheWrite ?? 0) + (m.usage?.cacheRead ?? 0);
      output += m.usage?.output ?? 0;
      cacheRead += m.usage?.cacheRead ?? 0;
    }
    return { cost, input, output, cacheRead };
  }, [messages]);

  // Stick to the bottom while streaming unless the user scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current && !focusMessageId) el.scrollTop = el.scrollHeight;
  }, [messages.length, live?.text, live?.thinking, focusMessageId]);

  useEffect(() => {
    stick.current = true;
  }, [chat.id]);

  // Jump to a search hit.
  useEffect(() => {
    if (!focusMessageId || !messages.length) return;
    const el = document.getElementById(`m-${focusMessageId}`);
    if (el) {
      el.scrollIntoView({ block: "center" });
      el.classList.add("flash");
      setTimeout(() => el.classList.remove("flash"), 1600);
      ui().set({ focusMessageId: null });
    }
  }, [focusMessageId, messages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (patch: Partial<Chat>) => db.chats.update(chat.id, { ...patch });

  const addTag = (raw: string) => {
    const t = raw.trim().replace(/^#/, "").toLowerCase().replace(/\s+/g, "-");
    if (t && !chat.tags.includes(t)) update({ tags: [...chat.tags, t] });
    setTagDraft("");
  };

  const exportMd = async () => {
    await saveText(`${slugify(chat.title)}.md`, chatToMarkdown(chat, messages));
  };

  const ctx = contextSize(messages, chat.contextFloor);
  const ctxPct = Math.min(100, (ctx / CONTEXT_WINDOW) * 100);
  const doHandoff = async () => {
    const id = await handoff(chat.id);
    if (id) ui().notify("Context refreshed. Same chat, fresh session.");
  };

  const last = messages[messages.length - 1];
  const needsReply = !live && last?.role === "user";

  return (
    <div className="chat">
      <header className="chat-head">
        <div className="chat-title-wrap">
          {project && (
            <button className="crumb" onClick={() => ui().set({ projectPanel: !ui().projectPanel })} title={`Toggle project panel (${MOD}+.)`}>
              <span className="proj-dot" style={{ background: project.color }} /> {project.name} /
            </button>
          )}
          {editingTitle ? (
            <InlineInput
              className="title-input"
              initial={chat.title}
              onCommit={(title) => {
                update({ title });
                setEditingTitle(false);
              }}
              onCancel={() => setEditingTitle(false)}
            />
          ) : (
            <h1 className="chat-title" onDoubleClick={() => setEditingTitle(true)} title="Double-click to rename">
              {chat.title}
            </h1>
          )}
        </div>
        <div className="chat-controls">
          <select value={chat.model} onChange={(e) => update({ model: e.target.value })} title={modelInfo(chat.model).note}>
            {MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <select value={chat.effort} onChange={(e) => update({ effort: e.target.value as Effort })} title="Effort: how hard Claude thinks">
            {EFFORTS.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label} effort
              </option>
            ))}
          </select>
          <button
            className={`toggle ${chat.webSearch ? "on" : ""}`}
            onClick={() => update({ webSearch: !chat.webSearch })}
            title="Let Claude search the web"
          >
            🌐 Web
          </button>
          <button
            className={`toggle ${chat.folder ? "on" : ""}`}
            title={
              chat.folder
                ? `Claude can read ${chat.folder}${chat.allowEdits ? (usingClaudeCode() ? " and edit files in it (applied directly in Claude Code mode)" : " and edit files in it, with your OK for each") : ""}`
                : "Let Claude read files in a folder on this computer"
            }
            onClick={async (e) => {
              if (!isTauri()) return ui().notify("Folder access works in the desktop app.");
              if (!chat.folder) {
                const f = await pickFolder();
                if (f) update({ folder: f });
                return;
              }
              menu.open(e, [
                { label: chat.allowEdits ? "✓ Allow edits" : "   Allow edits", onClick: () => update({ allowEdits: !chat.allowEdits }) },
                {
                  label: "Change folder…",
                  onClick: async () => {
                    const f = await pickFolder();
                    if (f) update({ folder: f });
                  },
                },
                { label: "Unlink folder", danger: true, onClick: () => update({ folder: undefined, allowEdits: false }) },
              ]);
            }}
          >
            📂 {chat.folder ? `${folderName(chat.folder)}${chat.allowEdits ? " ✎" : ""}` : "Folder"}
          </button>
          <button
            className={`toggle ${mcpOn.length ? "on" : ""}`}
            title="Connectors (MCP servers) this chat can use"
            onClick={(e) =>
              usingClaudeCode()
                ? ui().notify("Connectors need the API key backend. Claude Code mode uses built-in tools only.")
                : mcpAll.length
                ? menu.open(e, [
                    ...mcpAll.map((m) => ({
                      label: `${chat.mcpServers?.includes(m.id) ? "✓" : "  "} ${m.name}`,
                      onClick: () =>
                        update({
                          mcpServers: chat.mcpServers?.includes(m.id)
                            ? chat.mcpServers.filter((x) => x !== m.id)
                            : [...(chat.mcpServers ?? []), m.id],
                        }),
                    })),
                    "sep" as const,
                    { label: "Manage connectors…", onClick: () => ui().set({ settingsOpen: true }) },
                  ])
                : (ui().set({ settingsOpen: true }), ui().notify("Add a connector in Settings → Connectors"))
            }
          >
            🔌 {mcpOn.length ? `Tools (${mcpOn.length})` : "Tools"}
          </button>
          <button className={`toggle ${showInstr || chat.chatInstructions ? "on" : ""}`} onClick={() => setShowInstr((v) => !v)} title="Instructions for this chat only">
            ✎ Instructions
          </button>
          <button
            className="icon-btn"
            aria-label="Chat actions"
            onClick={(e) =>
              menu.open(e, [
                { label: "Rename", onClick: () => setEditingTitle(true) },
                { label: chat.pinned ? "Unpin" : "Pin", onClick: () => update({ pinned: !chat.pinned }) },
                { label: "Export as Markdown", onClick: exportMd },
                {
                  label: "Copy as Markdown",
                  onClick: () => {
                    navigator.clipboard.writeText(chatToMarkdown(chat, messages));
                    ui().notify("Copied chat as Markdown");
                  },
                },
                { label: "Continue in new chat (hand-off brief)", onClick: doHandoff },
                {
                  label: "Duplicate chat",
                  onClick: async () => ui().openChat(await forkChat(chat.id, "")),
                },
                { label: chat.archived ? "Unarchive" : "Archive", onClick: () => update({ archived: !chat.archived }) },
                "sep",
                { label: "Delete chat", danger: true, onClick: () => deleteChat(chat.id) },
              ])
            }
          >
            ⋯
          </button>
        </div>
      </header>

      <div className="chat-meta">
        <div className="tags">
          {chat.tags.map((t) => (
            <span key={t} className="tag on">
              #{t}
              <button className="chip-x" onClick={() => update({ tags: chat.tags.filter((x) => x !== t) })} aria-label={`Remove tag ${t}`}>
                ✕
              </button>
            </span>
          ))}
          <input
            className="tag-input"
            value={tagDraft}
            placeholder="+ tag"
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                addTag(tagDraft);
              }
            }}
            onBlur={() => tagDraft && addTag(tagDraft)}
          />
        </div>
        {ctx > 0 && (
          <span className="ctx" title={`Context in use: ${formatTokens(ctx)} of ${formatTokens(CONTEXT_WINDOW)} tokens. Long contexts cost more per turn and get less focused.`}>
            <span className="ctx-bar">
              <span className={`ctx-fill ${ctx > CONTEXT_WARN ? "warn" : ""}`} style={{ width: `${Math.max(2, ctxPct)}%` }} />
            </span>
            <span className="muted small">{formatTokens(ctx)} ctx</span>
            {ctx > CONTEXT_WARN && !live && (
              <button className="link-btn accent" onClick={doHandoff}>
                Hand off to new chat
              </button>
            )}
          </span>
        )}
        {totals.cost > 0 && (
          <span className="muted small" title={`${formatTokens(totals.cacheRead)} input tokens served from cache`}>
            {formatTokens(totals.input)} in · {formatTokens(totals.output)} out · {formatCost(totals.cost)}
          </span>
        )}
      </div>

      {showInstr && (
        <div className="chat-instr">
          <textarea
            placeholder="Instructions for this chat only, added after the project instructions. E.g. 'Answer in bullet points' or 'You are reviewing my resume'."
            defaultValue={chat.chatInstructions ?? ""}
            onBlur={(e) => update({ chatInstructions: e.target.value })}
          />
        </div>
      )}

      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {chat.forkedFrom && (
          <div className="fork-note">
            Forked from{" "}
            <button className="link-btn" onClick={() => ui().openChat(chat.forkedFrom!.chatId, chat.forkedFrom!.messageId)}>
              the original chat
            </button>
          </div>
        )}
        {messages.length === 0 && !live && (
          <div className="empty-chat">
            <h2>What are we working on?</h2>
            <p className="muted">
              {project
                ? `Chats here use the ${project.name} project's instructions and knowledge files.`
                : "This chat is in your Inbox. Drag it onto a project to give it that project's context."}
            </p>
          </div>
        )}
        {messages.map((m) => (
          <Fragment key={m.id}>
            <MessageView m={m} chat={chat} busy={!!live} showThinking={showThinking} />
            {chat.contextFloor?.afterMessageId === m.id && m.id !== messages[messages.length - 1]?.id && (
              <div className="ctx-divider" title={`Summary Claude carries forward:\n\n${chat.contextFloor.brief}`}>
                <span>Context refreshed</span>
              </div>
            )}
          </Fragment>
        ))}
        {chat.contextFloor && chat.contextFloor.afterMessageId === messages[messages.length - 1]?.id && (
          <div className="ctx-divider" title={`Summary Claude carries forward:\n\n${chat.contextFloor.brief}`}>
            <span>Context refreshed</span>
          </div>
        )}
        {live && (
          <div className="msg assistant">
            <div className="msg-who">Claude · {modelInfo(chat.model).label}</div>
            {showThinking && live.thinking && (
              <details className="thinking" open>
                <summary>Thinking…</summary>
                <div className="thinking-body">{live.thinking}</div>
              </details>
            )}
            {live.text ? <Markdown text={live.text} /> : <div className="typing">{live.status || "…"}</div>}
            {live.pendingEdit && <EditApproval chat={chat} edit={live.pendingEdit} />}
            {live.text && live.status && <div className="muted small">{live.status}</div>}
          </div>
        )}
        {needsReply && (
          <div className="retry-row">
            <button className="btn" onClick={() => retry(chat.id)}>
              Get a reply
            </button>
          </div>
        )}
      </div>

      <Composer
        draftKey={chat.id}
        busy={!!live}
        autoFocus
        onStop={() => stop(chat.id)}
        onSend={(text, attachments) => {
          stick.current = true;
          sendMessage(chat.id, text, attachments);
        }}
      />
      {menu.node}
    </div>
  );
}

function MessageView({ m, chat, busy, showThinking }: { m: Message; chat: Chat; busy: boolean; showThinking: boolean }) {
  const [editing, setEditing] = useState(false);
  const menu = useMenu();
  const [draft, setDraft] = useState(m.text);
  const ui = useUI.getState;

  const copy = () => {
    navigator.clipboard.writeText(m.text);
    ui().notify("Copied");
  };
  const saveToKnowledge = async () => {
    if (!chat.projectId) return;
    const name = `${chat.title.replace(/[\\/:*?"<>|]/g, "").slice(0, 50) || "note"} (${new Date(m.createdAt).toISOString().slice(0, 10)}).md`;
    await db.files.add({
      id: uid(),
      projectId: chat.projectId,
      name,
      mime: "text/plain",
      kind: "text",
      text: m.text,
      size: m.text.length,
      enabled: true,
      createdAt: Date.now(),
    });
    ui().notify("Saved to project knowledge. Every chat in this project now sees it.");
  };
  const fork = async () => {
    const id = await forkChat(chat.id, m.id);
    ui().openChat(id);
    ui().notify("Forked into a new chat");
  };

  return (
    <div id={`m-${m.id}`} className={`msg ${m.role}`}>
      <div className="msg-who">
        {m.role === "user" ? "You" : `Claude · ${modelInfo(m.model ?? chat.model).label}`}
        {m.model && m.model !== chat.model && m.role === "assistant" && <span className="muted"> (served by {m.model})</span>}
      </div>
      {m.attachments?.length ? (
        <div className="attach-row">
          {m.attachments.map((a, i) =>
            a.kind === "image" && a.data ? (
              <img key={i} className="thumb" src={`data:${a.mime};base64,${a.data}`} alt={a.name} />
            ) : (
              <span key={i} className="chip">
                {a.kind === "pdf" ? "📄" : "📝"} {a.name}
              </span>
            ),
          )}
        </div>
      ) : null}
      {m.role === "assistant" && [...toolCalls(m.blocks), ...(m.toolLog ?? [])].length > 0 && (
        <div className="tool-calls">
          {[...toolCalls(m.blocks), ...(m.toolLog ?? [])].map((t, i) => (
            <span key={i} className="tool-chip">
              ⚙ {t}
            </span>
          ))}
        </div>
      )}
      {m.role === "assistant" && m.fileChanges?.length ? <ChangeReview m={m} /> : null}
      {showThinking && m.thinking && (
        <details className="thinking">
          <summary>Thought process</summary>
          <div className="thinking-body">{m.thinking}</div>
        </details>
      )}
      {editing ? (
        <div className="edit-box">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus rows={Math.min(12, draft.split("\n").length + 1)} />
          <div className="row-btns">
            <button className="btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                editAndResend(chat.id, m.id, draft);
              }}
            >
              Save and resend
            </button>
          </div>
        </div>
      ) : m.role === "user" ? (
        <div className="user-text">{m.text}</div>
      ) : (
        <Markdown text={m.text} />
      )}
      {m.error && (
        <div className="error-box">
          {m.error}
          {!busy && (
            <button className="link-btn" onClick={() => regenerate(chat.id, m.id)}>
              Retry
            </button>
          )}
        </div>
      )}
      {m.sources?.length ? (
        <div className="sources">
          {m.sources.slice(0, 8).map((s) => (
            <a key={s.url} href={s.url} target="_blank" rel="noreferrer" className="source" title={s.url}>
              {s.title}
            </a>
          ))}
        </div>
      ) : null}
      {!editing && (
        <div className="msg-actions">
          <button className="link-btn" onClick={copy}>
            Copy
          </button>
          {m.role === "user" && !busy && (
            <button
              className="link-btn"
              onClick={() => {
                setDraft(m.text);
                setEditing(true);
              }}
            >
              Edit
            </button>
          )}
          {m.role === "assistant" && !busy && (
            <>
              <button className="link-btn" onClick={() => regenerate(chat.id, m.id)}>
                Regenerate
              </button>
              <button
                className="link-btn"
                title="Try this turn with a different model"
                onClick={(e) =>
                  menu.open(
                    e,
                    MODELS.map((x) => ({
                      label: `Regenerate with ${x.label}`,
                      hint: x.id === chat.model ? "current" : undefined,
                      onClick: () => regenerateWith(chat.id, m.id, x.id),
                    })),
                  )
                }
              >
                Try another model ▾
              </button>
            </>
          )}
          {m.role === "assistant" && chat.projectId && m.text && (
            <button className="link-btn" onClick={saveToKnowledge} title="Add this reply to the project's knowledge files">
              Save to project
            </button>
          )}
          <button className="link-btn" onClick={fork} title="Copy the chat up to here into a new chat">
            Fork from here
          </button>
          {m.usage && (
            <span className="muted small" title={`Cache read ${m.usage.cacheRead}, cache write ${m.usage.cacheWrite}`}>
              {formatTokens(m.usage.input + m.usage.cacheRead + m.usage.cacheWrite)} in · {formatTokens(m.usage.output)} out ·{" "}
              {m.equivalentCostUsd !== undefined ? "on your plan" : formatCost(m.costUsd ?? 0)}
            </span>
          )}
        </div>
      )}
      {menu.node}
    </div>
  );
}

function ChangeDiff({ before, after }: { before: string; after: string }) {
  const diff = useMemo(() => hunks(lineDiff(before, after)), [before, after]);
  return (
    <pre className="diff">
      {diff.slice(0, 400).map((l, i) => (
        <div key={i} className={`dl ${l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "…" ? "gap" : ""}`}>
          {l.op === "…" ? `  ⋯ ${l.text}` : `${l.op} ${l.text}`}
        </div>
      ))}
      {diff.length > 400 && <div className="dl gap">  ⋯ {diff.length - 400} more lines</div>}
    </pre>
  );
}

/** Claude Code edits land straight away; this lets you read each diff and put a file back. */
function ChangeReview({ m }: { m: Message }) {
  const changes = m.fileChanges ?? [];
  const [reverted, setReverted] = useState<Record<string, boolean>>({});
  /** Files that changed again since this turn: a second click reverts anyway. */
  const [changedSince, setChangedSince] = useState<Record<string, boolean>>({});
  const notify = useUI((s) => s.notify);
  const revert = async (c: FileChange) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (!changedSince[c.path]) {
        const current = await invoke<string | null>("read_text_file", { path: c.path });
        if (current !== c.after) {
          setChangedSince((m) => ({ ...m, [c.path]: true }));
          notify(current === null ? `${c.path} no longer exists` : `${c.path} changed after this turn. Click again to overwrite those changes too.`);
          return;
        }
      }
      if (c.before === null) await invoke("delete_file", { path: c.path });
      else await invoke("write_text_file", { path: c.path, content: c.before });
      setReverted((r) => ({ ...r, [c.path]: true }));
      notify(c.before === null ? `Deleted ${c.path}` : `Reverted ${c.path}`);
    } catch (e) {
      notify(String(e));
    }
  };
  return (
    <details className="change-review">
      <summary>
        Changed {changes.length} file{changes.length === 1 ? "" : "s"}: review diffs
      </summary>
      {changes.map((c) => (
        <div key={c.path} className="approval">
          <div className="approval-head">
            <strong className="truncate" title={c.path}>
              {c.before === null ? "Created" : "Edited"} {c.path.split(/[\\/]/).slice(-3).join("/")}
            </strong>
            <span className="grow" />
            {reverted[c.path] ? (
              <span className="muted small">{c.before === null ? "Deleted" : "Reverted"}</span>
            ) : (
              <button className="btn" title="Put the file back the way it was before this turn" onClick={() => revert(c)}>
                {changedSince[c.path] ? "Changed since. Revert anyway" : c.before === null ? "Delete file" : "Revert"}
              </button>
            )}
          </div>
          <ChangeDiff before={c.before ?? ""} after={c.after} />
        </div>
      ))}
    </details>
  );
}

function EditApproval({ chat, edit }: { chat: Chat; edit: PendingEdit }) {
  const diff = useMemo(() => hunks(lineDiff(edit.oldText, edit.newText)), [edit]);
  const added = diff.filter((l) => l.op === "+").length;
  const removed = diff.filter((l) => l.op === "-").length;
  return (
    <div className="approval">
      <div className="approval-head">
        <strong>{edit.isNew ? "Create" : "Edit"} {edit.path}</strong>
        <span className="muted small">
          +{added} −{removed}
        </span>
      </div>
      <pre className="diff">
        {diff.slice(0, 400).map((l, i) => (
          <div key={i} className={`dl ${l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "…" ? "gap" : ""}`}>
            {l.op === "…" ? `  ⋯ ${l.text}` : `${l.op} ${l.text}`}
          </div>
        ))}
        {diff.length > 400 && <div className="dl gap">  ⋯ {diff.length - 400} more lines</div>}
      </pre>
      <div className="row-btns">
        <button className="btn primary" onClick={() => edit.resolve(true)}>
          Write file
        </button>
        <button className="btn" onClick={() => edit.resolve(false)}>
          Decline
        </button>
        <span className="grow" />
        <button
          className="link-btn"
          onClick={() => {
            db.chats.update(chat.id, { autoApproveEdits: true });
            edit.resolve(true);
          }}
        >
          Write, and don't ask again in this chat
        </button>
      </div>
    </div>
  );
}
