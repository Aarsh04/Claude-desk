import { useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, uid } from "../lib/db";
import { estimateTokens, formatBytes, readFile } from "../lib/files";
import { formatCost, formatTokens, MODELS } from "../lib/models";
import { useUI } from "../lib/store";
import { useSettings } from "../lib/settings";
import { isTauri } from "../lib/claude";
import { pickFolder } from "../lib/folders";
import type { Project } from "../lib/types";
import { PROJECT_COLORS, useConfirm } from "./ui";
import { MOD } from "../lib/platform";
import { OrchestraPanel } from "./OrchestraPanel";

/** Debounced text field bound to a project property. */
function useProjectField(project: Project | undefined, key: "instructions" | "description") {
  const [v, setV] = useState(project?.[key] ?? "");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => setV(project?.[key] ?? ""), [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const onChange = (next: string) => {
    setV(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (project) db.projects.update(project.id, { [key]: next, updatedAt: Date.now() } as Partial<Project>);
    }, 400);
  };
  return [v, onChange] as const;
}

export function ProjectPanel({ projectId }: { projectId: string }) {
  const project = useLiveQuery(() => db.projects.get(projectId), [projectId]);
  const files = useLiveQuery(() => db.files.where("projectId").equals(projectId).sortBy("createdAt"), [projectId]) ?? [];
  const stats = useLiveQuery(async () => {
    const chats = await db.chats.where("projectId").equals(projectId).primaryKeys();
    const msgs = await db.messages.where("chatId").anyOf(chats).toArray();
    return { chats: chats.length, cost: msgs.reduce((n, m) => n + (m.costUsd ?? 0), 0) };
  }, [projectId]);
  const [instructions, setInstructions] = useProjectField(project, "instructions");
  const [description, setDescription] = useProjectField(project, "description");
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const confirm = useConfirm();
  const mcpAll = useSettings((s) => s.mcpServers);

  if (!project) return null;

  const addFiles = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      try {
        const a = await readFile(f);
        await db.files.add({ ...a, id: uid(), projectId, enabled: true, createdAt: Date.now() });
      } catch (e) {
        useUI.getState().notify(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const enabled = files.filter((f) => f.enabled);
  const knowledgeTokens = enabled.reduce((n, f) => n + estimateTokens(f), 0);

  return (
    <aside className="panel">
      <div className="panel-head">
        <span className="proj-dot big" style={{ background: project.color }} />
        <h2 className="truncate">{project.name}</h2>
        <button className="icon-btn" onClick={() => useUI.getState().set({ projectPanel: false })} title={`Hide panel (${MOD}+.)`}>
          ✕
        </button>
      </div>

      <div className="panel-body">
        <label className="field-label">Description</label>
        <input className="text-input" value={description} placeholder="What is this project about?" onChange={(e) => setDescription(e.target.value)} />

        <label className="field-label">
          Instructions <span className="muted small">sent with every chat in this project</span>
        </label>
        <textarea
          className="instructions"
          value={instructions}
          placeholder={"How should Claude behave here?\n\nE.g. 'You are helping me build an Android app in Kotlin. Prefer Compose. Keep answers short and show full files when editing.'"}
          onChange={(e) => setInstructions(e.target.value)}
        />

        <label className="field-label">Default model for new chats</label>
        <select
          value={project.defaultModel ?? ""}
          onChange={(e) => db.projects.update(projectId, { defaultModel: e.target.value || undefined })}
        >
          <option value="">Use global default</option>
          {MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>

        <label className="field-label">
          Linked folder <span className="muted small">new chats can read files here</span>
        </label>
        <div className="row-btns">
          <span className="truncate grow small" title={project.folder}>
            {project.folder ?? <span className="muted">None</span>}
          </span>
          <button
            className="btn small"
            onClick={async () => {
              if (!isTauri()) return useUI.getState().notify("Folder access works in the desktop app.");
              const f = await pickFolder();
              if (f) db.projects.update(projectId, { folder: f });
            }}
          >
            {project.folder ? "Change" : "Choose…"}
          </button>
          {project.folder && (
            <button className="btn small" onClick={() => db.projects.update(projectId, { folder: undefined })}>
              Unlink
            </button>
          )}
        </div>

        <OrchestraPanel project={project} />

        {mcpAll.length > 0 && (
          <>
            <label className="field-label">Connectors for new chats</label>
            <div className="checks-inline">
              {mcpAll.map((m) => (
                <label key={m.id}>
                  <input
                    type="checkbox"
                    checked={!!project.mcpServers?.includes(m.id)}
                    onChange={(e) =>
                      db.projects.update(projectId, {
                        mcpServers: e.target.checked
                          ? [...(project.mcpServers ?? []), m.id]
                          : (project.mcpServers ?? []).filter((x) => x !== m.id),
                      })
                    }
                  />{" "}
                  {m.name}
                </label>
              ))}
            </div>
          </>
        )}

        <label className="field-label">Color</label>
        <div className="colors">
          {PROJECT_COLORS.map((c) => (
            <button
              key={c}
              className={`swatch ${project.color === c ? "on" : ""}`}
              style={{ background: c }}
              onClick={() => db.projects.update(projectId, { color: c })}
              aria-label={`Color ${c}`}
            />
          ))}
        </div>

        <label className="field-label">
          Knowledge <span className="muted small">~{formatTokens(knowledgeTokens)} tokens in context, cached between turns</span>
        </label>
        <div
          className={`dropzone ${dragging ? "on" : ""}`}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
          onClick={() => input.current?.click()}
        >
          Drop files here or click to add
          <div className="muted small">Text, code, Markdown, CSV, JSON, PDF, images</div>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
        <ul className="file-list">
          {files.map((f) => (
            <li key={f.id} className={f.enabled ? "" : "off"}>
              <input
                type="checkbox"
                checked={f.enabled}
                title={f.enabled ? "Included in context" : "Excluded from context"}
                onChange={() => db.files.update(f.id, { enabled: !f.enabled })}
              />
              <button className="file-name link-btn" onClick={() => setPreview(preview === f.id ? null : f.id)} title="Preview">
                {f.kind === "image" ? "🖼" : f.kind === "pdf" ? "📄" : "📝"} {f.name}
              </button>
              <span className="muted small">{formatBytes(f.size)}</span>
              <button className={`icon-btn small ${confirm.armed === f.id ? "danger" : ""}`} onClick={() => confirm.ask(f.id, () => db.files.delete(f.id))}>
                {confirm.armed === f.id ? "Sure?" : "✕"}
              </button>
              {preview === f.id && (
                <div className="file-preview">
                  {f.kind === "text" ? (
                    <pre>{(f.text ?? "").slice(0, 4000)}</pre>
                  ) : f.kind === "image" ? (
                    <img src={`data:${f.mime};base64,${f.data}`} alt={f.name} />
                  ) : (
                    <span className="muted">PDF preview not available. It is sent to Claude as a document.</span>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>

        <div className="panel-stats">
          {stats?.chats ?? 0} chats · {formatCost(stats?.cost ?? 0)} spent
        </div>
      </div>
    </aside>
  );
}
