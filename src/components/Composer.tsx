import { useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { formatBytes, readFile } from "../lib/files";
import { useSettings } from "../lib/settings";
import { useUI } from "../lib/store";
import type { MessageAttachment } from "../lib/types";
import { MOD } from "../lib/platform";

interface Props {
  busy: boolean;
  onSend: (text: string, attachments: MessageAttachment[]) => void;
  onStop?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  /** Drafts survive switching chats. */
  draftKey: string;
}

const drafts = new Map<string, string>();

export function Composer({ busy, onSend, onStop, placeholder, autoFocus, draftKey }: Props) {
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [files, setFiles] = useState<MessageAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sendOnEnter = useSettings((s) => s.sendOnEnter);
  const prompts = useLiveQuery(() => db.prompts.toArray(), []) ?? [];

  useEffect(() => {
    setText(drafts.get(draftKey) ?? "");
    setFiles([]);
    if (autoFocus) ta.current?.focus();
  }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    drafts.set(draftKey, text);
    const el = ta.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
    }
  }, [text, draftKey]);

  // Slash prompts: "/name" at the start of the composer.
  const slash = useMemo(() => {
    const m = /^\/(\S*)$/.exec(text);
    if (!m) return [];
    const q = m[1].toLowerCase();
    return prompts.filter((p) => p.trigger.toLowerCase().startsWith(q) || p.name.toLowerCase().includes(q)).slice(0, 8);
  }, [text, prompts]);

  const addFiles = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      try {
        const a = await readFile(f);
        setFiles((prev) => [...prev, a]);
      } catch (e) {
        useUI.getState().notify(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const submit = () => {
    if (!text.trim() && !files.length) return;
    onSend(text, files);
    setText("");
    setFiles([]);
    drafts.delete(draftKey);
  };

  const applySlash = (i: number) => {
    const p = slash[i];
    if (!p) return;
    setText(p.body);
    setSlashIdx(0);
    setTimeout(() => ta.current?.focus(), 0);
  };

  return (
    <div
      className={`composer ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        addFiles(e.dataTransfer.files);
      }}
    >
      {slash.length > 0 && (
        <div className="slash-menu">
          {slash.map((p, i) => (
            <button key={p.id} className={`slash-item ${i === slashIdx ? "on" : ""}`} onMouseDown={(e) => (e.preventDefault(), applySlash(i))}>
              <span className="slash-trigger">/{p.trigger}</span>
              <span className="muted">{p.name}</span>
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="attach-row">
          {files.map((f, i) => (
            <span key={i} className="chip">
              {f.kind === "image" ? "🖼" : f.kind === "pdf" ? "📄" : "📝"} {f.name}
              <span className="muted"> {formatBytes(f.size)}</span>
              <button className="chip-x" onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))} aria-label={`Remove ${f.name}`}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        value={text}
        rows={1}
        autoFocus={autoFocus}
        placeholder={placeholder ?? "Message Claude…  (/ for saved prompts, drop files to attach)"}
        onChange={(e) => {
          setText(e.target.value);
          setSlashIdx(0);
        }}
        onPaste={(e) => {
          const imgs = Array.from(e.clipboardData.files);
          if (imgs.length) {
            e.preventDefault();
            addFiles(imgs);
          }
        }}
        onKeyDown={(e) => {
          if (slash.length) {
            if (e.key === "ArrowDown") return (e.preventDefault(), setSlashIdx((i) => (i + 1) % slash.length));
            if (e.key === "ArrowUp") return (e.preventDefault(), setSlashIdx((i) => (i - 1 + slash.length) % slash.length));
            if (e.key === "Enter" || e.key === "Tab") return (e.preventDefault(), applySlash(slashIdx));
          }
          const mod = e.metaKey || e.ctrlKey;
          if (e.key === "Enter" && ((sendOnEnter && !e.shiftKey && !mod) || (!sendOnEnter && mod))) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="composer-bar">
        <button className="icon-btn" title="Attach files (text, code, PDF, images)" onClick={() => fileInput.current?.click()}>
          📎
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <span className="muted small">{sendOnEnter ? "Enter to send, Shift+Enter for newline" : `${MOD}+Enter to send`}</span>
        <span className="grow" />
        {busy && (
          <button className="btn danger" onClick={onStop}>
            ■ Stop
          </button>
        )}
        {(!busy || text.trim() || files.length > 0) && (
          <button className="btn primary" onClick={submit} disabled={!text.trim() && !files.length} title={busy ? "Sends after the current reply finishes" : undefined}>
            {busy ? "Queue ↵" : "Send ↵"}
          </button>
        )}
      </div>
    </div>
  );
}
