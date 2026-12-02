import { unzipSync, strFromU8 } from "fflate";
import type { Backup } from "./db";
import type { Chat, Message, Project, ProjectFile } from "./types";
import { DEFAULT_MODEL } from "./models";

/**
 * Importer for the data export from claude.ai (Settings → Privacy → Export data).
 * The export is a zip with conversations.json and projects.json. Shapes vary a bit
 * between export versions, so every field is read defensively.
 */

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const time = (v: unknown, fallback: number) => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : fallback;
};
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

const COLORS = ["#c96442", "#3b82f6", "#10b981", "#a855f7", "#f59e0b", "#ef4444", "#14b8a6", "#64748b"];

function messageText(m: Json): string {
  const content = arr(m.content);
  const parts = content.filter((c) => c.type === "text").map((c) => str(c.text));
  const fromContent = parts.join("\n\n").trim();
  return fromContent || str(m.text);
}

export interface ClaudeExportFiles {
  conversations?: unknown;
  projects?: unknown;
}

export interface ImportSummary {
  projects: number;
  chats: number;
  messages: number;
  files: number;
}

export function convertClaudeExport(input: ClaudeExportFiles, now = Date.now()): Omit<Backup, "app" | "version" | "exportedAt"> {
  const projects: Project[] = [];
  const files: ProjectFile[] = [];
  const chats: Chat[] = [];
  const messages: Message[] = [];

  arr(input.projects).forEach((p, i) => {
    const id = `cai-${str(p.uuid) || i}`;
    const created = time(p.created_at, now);
    projects.push({
      id,
      name: str(p.name) || "Imported project",
      description: str(p.description),
      instructions: str(p.prompt_template) || str(p.instructions),
      color: COLORS[i % COLORS.length],
      createdAt: created,
      updatedAt: time(p.updated_at, created),
    });
    arr(p.docs).forEach((d, j) => {
      const text = str(d.content);
      files.push({
        id: `cai-${str(d.uuid) || `${i}-${j}`}`,
        projectId: id,
        name: str(d.filename) || str(d.file_name) || `doc-${j + 1}.txt`,
        mime: "text/plain",
        size: text.length,
        kind: "text",
        text,
        enabled: true,
        createdAt: time(d.created_at, created),
      });
    });
  });
  const projectIds = new Set(projects.map((p) => p.id));

  arr(input.conversations).forEach((c, i) => {
    const id = `cai-${str(c.uuid) || i}`;
    const created = time(c.created_at, now);
    const projUuid = str(c.project_uuid) || str((c.project as Json | undefined)?.uuid);
    const projectId = projUuid && projectIds.has(`cai-${projUuid}`) ? `cai-${projUuid}` : null;
    const msgs = arr(c.chat_messages);
    if (!msgs.length) return;
    chats.push({
      id,
      title: str(c.name) || "Imported chat",
      projectId,
      folderId: null,
      tags: ["imported"],
      pinned: false,
      model: DEFAULT_MODEL,
      effort: "high",
      webSearch: false,
      createdAt: created,
      updatedAt: time(c.updated_at, created),
    });
    msgs.forEach((m, j) => {
      const role = m.sender === "human" || m.sender === "user" ? "user" : "assistant";
      const attachments = arr(m.attachments)
        .filter((a) => str(a.extracted_content))
        .map((a) => ({
          name: str(a.file_name) || "attachment.txt",
          mime: "text/plain",
          kind: "text" as const,
          text: str(a.extracted_content),
          size: Number(a.file_size) || str(a.extracted_content).length,
        }));
      const fileNames = arr(m.files).map((f) => str(f.file_name)).filter(Boolean);
      let text = messageText(m);
      if (fileNames.length) text += `${text ? "\n\n" : ""}_(Files not included in export: ${fileNames.join(", ")})_`;
      messages.push({
        id: `cai-${str(m.uuid) || `${i}-${j}`}`,
        chatId: id,
        role,
        text,
        attachments: attachments.length ? attachments : undefined,
        // Keep order stable even when timestamps tie.
        createdAt: time(m.created_at, created) + j / 1000,
      });
    });
  });

  return { projects, files, folders: [], chats, messages, prompts: [] };
}

/** Accept the export zip or either JSON file on its own. */
export async function readClaudeExport(fileList: File[]): Promise<ClaudeExportFiles> {
  const out: ClaudeExportFiles = {};
  for (const f of fileList) {
    if (/\.zip$/i.test(f.name)) {
      const entries = unzipSync(new Uint8Array(await f.arrayBuffer()), {
        filter: (e) => /(^|\/)(conversations|projects)\.json$/.test(e.name),
      });
      for (const [name, data] of Object.entries(entries)) {
        const json = JSON.parse(strFromU8(data));
        if (name.endsWith("conversations.json")) out.conversations = json;
        else out.projects = json;
      }
    } else if (/projects\.json$/i.test(f.name)) out.projects = JSON.parse(await f.text());
    else if (/\.json$/i.test(f.name)) out.conversations = JSON.parse(await f.text());
  }
  if (!out.conversations && !out.projects) throw new Error("No conversations.json or projects.json found in that file.");
  return out;
}
