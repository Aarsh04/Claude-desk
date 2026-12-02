import type { Chat, Message } from "./types";
import { formatCost, modelInfo } from "./models";

export function chatToMarkdown(chat: Chat, messages: Message[]): string {
  const lines = [`# ${chat.title}`, ""];
  const meta = [`Model: ${modelInfo(chat.model).label}`, `Created: ${new Date(chat.createdAt).toLocaleString()}`];
  if (chat.tags.length) meta.push(`Tags: ${chat.tags.map((t) => `#${t}`).join(" ")}`);
  lines.push(`_${meta.join(" · ")}_`, "");
  for (const m of messages) {
    lines.push(m.role === "user" ? "## You" : `## Claude${m.model ? ` (${modelInfo(m.model).label})` : ""}`, "");
    if (m.attachments?.length) lines.push(`_Attached: ${m.attachments.map((a) => a.name).join(", ")}_`, "");
    lines.push(m.error ? `> Error: ${m.error}` : m.text, "");
    if (m.sources?.length) {
      lines.push("Sources:");
      for (const s of m.sources) lines.push(`- [${s.title}](${s.url})`);
      lines.push("");
    }
  }
  const total = messages.reduce((n, m) => n + (m.costUsd ?? 0), 0);
  if (total) lines.push(`---`, `_Total API cost: ${formatCost(total)}_`);
  return lines.join("\n");
}

/** Save text to a file: native save dialog in the desktop app, download in a browser. */
export async function saveText(filename: string, content: string, mime = "text/markdown") {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({ defaultPath: filename });
      if (!path) return;
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("write_text_file", { path, content });
      return;
    } catch (e) {
      console.warn("Native save failed, falling back to download", e);
    }
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "chat";
}
