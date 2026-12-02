import type { Effort, FileChange, McpServer, Message, MessageAttachment, ProjectFile, Usage } from "./types";
import type { StreamResult } from "./claude";
import { useSettings } from "./settings";

/**
 * Chat backend that drives the local Claude Code CLI (`claude -p`), which is signed in
 * with the user's Claude plan, so no API key is needed. Each turn is stateless: the
 * conversation so far is sent as a transcript, so edit / regenerate / fork / model
 * switches all just work.
 */

export interface CcTurnInput {
  system: string;
  history: Message[];
  projectFiles: ProjectFile[];
  model: string;
  effort: Effort;
  webSearch: boolean;
  folder?: { path: string; allowEdits: boolean };
  /** Enabled MCP servers; written to an --mcp-config file for this turn. */
  mcp?: McpServer[];
  /**
   * Save the turn as a real Claude Code session (so it shows in Claude Code and `claude --resume` works).
   * When `resume` still matches the chat (same message count, same folder), only the new message is sent.
   */
  persist?: { chatId: string; resume?: CcLink };
  /** Also allow read-only git (log, diff, show, status, blame) in the folder. Project-mode planner. */
  readOnlyGit?: boolean;
}

/** The Claude Code session a chat is mirrored into. */
export interface CcLink {
  sessionId: string;
  /** Messages in the chat that the session has already seen. */
  synced: number;
  cwd: string;
}

/** Working folder for a chat's Claude Code session when no folder is linked. */
export const chatHome = (chatId: string) => `~/.claude-desk/chats/${chatId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

const mcpKey = (name: string) => name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 64) || "server";

/** Claude Code `--mcp-config` JSON for the given servers. Pure. */
export function ccMcpConfig(servers: McpServer[]): { mcpServers: Record<string, unknown> } {
  const out: Record<string, unknown> = {};
  for (const m of servers) {
    let k = mcpKey(m.name);
    while (k in out) k = `${k}_`;
    if (m.transport === "stdio") {
      if (!m.command?.trim()) continue;
      out[k] = { type: "stdio", command: m.command.trim(), args: m.args ?? [], ...(m.env && Object.keys(m.env).length ? { env: m.env } : {}) };
    } else {
      if (!m.url?.trim()) continue;
      const headers: Record<string, string> = {};
      if (m.token) headers[m.tokenHeader?.trim() || "Authorization"] = m.tokenHeader?.trim() ? m.token : `Bearer ${m.token}`;
      out[k] = { type: "http", url: m.url.trim(), ...(Object.keys(headers).length ? { headers } : {}) };
    }
  }
  return { mcpServers: out };
}

export interface CcPlan {
  args: string[];
  prompt: string;
  cwd?: string;
  /** True when the turn continues the chat's saved Claude Code session. */
  resumed?: boolean;
  files: { name: string; data: string }[];
}

const esc = (s: string) => s.replace(/<\/(user|assistant|document|conversation_so_far)>/g, "<\\/$1>");

export function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function attachmentText(a: Pick<MessageAttachment, "name" | "text">) {
  return `<document title="${a.name.replace(/"/g, "'")}">\n${esc(a.text ?? "")}\n</document>`;
}

/** The only shell commands a read-only planner may run (anything else is refused in -p mode). */
export const READ_ONLY_GIT = ["Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git status:*)", "Bash(git blame:*)", "Bash(git grep:*)"];

/** Build CLI args, stdin prompt and files for one turn. Pure, so it is easy to test. */
export function planCcTurn(t: CcTurnInput): CcPlan {
  const files: { name: string; data: string }[] = [];
  const binaryNames: string[] = [];
  const addBinary = (name: string, data?: string) => {
    let n = name.replace(/[\\/:*?"<>|]/g, "_");
    while (files.some((f) => f.name === n) || n === "__system.md" || n === "__mcp.json") n = `_${n}`;
    files.push({ name: n, data: data ?? "" });
    binaryNames.push(n);
  };

  // System prompt: our layered instructions + text knowledge files inline.
  let system = t.system;
  const knowledge = t.projectFiles.filter((f) => f.enabled);
  const textDocs = knowledge.filter((f) => f.kind === "text");
  if (textDocs.length) system += `\n\n<project_knowledge>\n${textDocs.map((f) => attachmentText(f)).join("\n")}\n</project_knowledge>`;
  for (const f of knowledge.filter((f) => f.kind !== "text")) addBinary(f.name, f.data);

  // Split history: everything up to the last reply is the transcript; the rest is the new message.
  let cut = -1;
  t.history.forEach((m, i) => {
    if (m.role === "assistant") cut = i;
  });
  const prior = t.history.slice(0, cut + 1);
  const pending = t.history.slice(cut + 1).filter((m) => m.role === "user");
  const cwd = t.folder?.path ?? (t.persist ? chatHome(t.persist.chatId) : undefined);
  const link = t.persist?.resume;
  // Resume only when the session saw exactly the messages before this one (no edit, regenerate or error since).
  const resumeId = link && link.synced === prior.length && link.cwd === cwd ? link.sessionId : undefined;

  const render = (m: Message) => {
    const parts: string[] = [];
    for (const a of m.attachments ?? []) {
      if (a.kind === "text") parts.push(attachmentText(a));
      else {
        addBinary(a.name, a.data);
        parts.push(`[attached file: ${binaryNames[binaryNames.length - 1]}]`);
      }
    }
    if (m.text.trim()) parts.push(esc(m.text));
    return parts.join("\n");
  };

  const lines: string[] = [];
  const transcript = resumeId ? [] : prior.filter((m) => m.role === "user" || m.text.trim());
  if (transcript.length) {
    lines.push("<conversation_so_far>");
    for (const m of transcript) lines.push(m.role === "user" ? `<user>\n${render(m)}\n</user>` : `<assistant>\n${esc(m.text)}\n</assistant>`);
    lines.push("</conversation_so_far>", "", "Continue the conversation. The user's new message:", "");
  }
  lines.push(pending.map(render).join("\n\n") || "(continue)");
  if (binaryNames.length)
    lines.push(
      "",
      `(Attached files are saved in {{ATTACH_DIR}}: ${binaryNames.join(", ")}. Use the Read tool to look at them when relevant.)`,
    );

  files.push({ name: "__system.md", data: utf8ToBase64(system) });

  const tools = new Set<string>();
  if (binaryNames.length) tools.add("Read");
  if (t.webSearch) (tools.add("WebSearch"), tools.add("WebFetch"));
  if (t.folder) {
    ["Read", "Glob", "Grep"].forEach((x) => tools.add(x));
    if (t.folder.allowEdits) ["Edit", "Write"].forEach((x) => tools.add(x));
  }
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(t.persist ? (resumeId ? ["--resume", resumeId] : []) : ["--no-session-persistence"]),
    "--strict-mcp-config",
    "--model",
    t.model,
    "--effort",
    t.effort,
    "--system-prompt-file",
    "{{ATTACH_DIR}}/__system.md",
  ];
  const allowed: string[] = t.webSearch ? ["WebSearch", "WebFetch"] : [];
  if (t.folder && t.readOnlyGit) {
    tools.add("Bash");
    // Lookups go to a subagent so file contents stay out of the planner's own context.
    tools.add("Agent");
    allowed.push(...READ_ONLY_GIT, "Agent");
  }
  const mcp = ccMcpConfig(t.mcp ?? []);
  const mcpNames = Object.keys(mcp.mcpServers);
  if (mcpNames.length) {
    files.push({ name: "__mcp.json", data: utf8ToBase64(JSON.stringify(mcp, null, 2)) });
    args.push("--mcp-config", "{{ATTACH_DIR}}/__mcp.json");
    allowed.push(...mcpNames.map((n) => `mcp__${n}`));
  }
  if (allowed.length) args.push("--allowedTools", allowed.join(","));
  if (t.folder?.allowEdits) args.push("--permission-mode", "acceptEdits");
  args.push("--tools", [...tools].join(","));
  return { args, prompt: lines.join("\n"), cwd, files, resumed: !!resumeId };
}

export interface CcStreamOptions {
  plan: CcPlan;
  customPath?: string;
  signal?: AbortSignal;
  onText?: (t: string) => void;
  onThinking?: (t: string) => void;
  onStatus?: (s: string) => void;
}

export interface CcResult extends StreamResult {
  sessionId: string;
  toolLog: string[];
  /** Files changed by Edit/Write during the turn (first "before", latest "after"). */
  fileChanges: FileChange[];
  /** What the turn would have cost on the API; not billed on a plan. */
  equivalentCostUsd: number;
}

type Ev = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function describeCcTool(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Read":
      return `Reading ${s("file_path").split(/[\\/]/).slice(-2).join("/")}`;
    case "Glob":
      return `Finding ${s("pattern")}`;
    case "Grep":
      return `Searching for "${s("pattern")}"`;
    case "Edit":
    case "Write":
      return `${name === "Edit" ? "Editing" : "Writing"} ${s("file_path").split(/[\\/]/).slice(-2).join("/")}`;
    case "WebSearch":
      return `search: ${s("query")}`;
    case "WebFetch":
      return `fetch: ${s("url")}`;
    default:
      return name;
  }
}

const MAX_REVIEW_BYTES = 400_000;

/** Turn Claude Code's Edit/Write tool_use_result into a before/after pair. Exported for tests. */
export function fileChangeOf(r: Ev | undefined): FileChange | null {
  if (!r || typeof r !== "object" || typeof r.filePath !== "string") return null;
  const before: string | null = typeof r.originalFile === "string" ? r.originalFile : null;
  let after: string | null = null;
  if (typeof r.content === "string" && (r.type === "create" || r.type === "update")) after = r.content;
  else if (typeof r.oldString === "string" && typeof r.newString === "string" && before !== null)
    after = r.replaceAll ? before.split(r.oldString).join(r.newString) : before.replace(r.oldString, () => r.newString);
  if (after === null || after.length + (before?.length ?? 0) > MAX_REVIEW_BYTES) return null;
  return { path: r.filePath, before, after };
}

/** Fold one stream-json line into the turn state. Exported for tests. */
export function createCcParser(cb: Pick<CcStreamOptions, "onText" | "onThinking" | "onStatus">) {
  const st = {
    text: "",
    thinking: "",
    toolLog: [] as string[],
    fileChanges: [] as FileChange[],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as Usage,
    model: "",
    stopReason: null as string | null,
    result: null as Ev | null,
    exit: null as { code: number; stderr: string } | null,
    sessionId: "",
    sources: [] as { url: string; title: string }[],
  };
  const feed = (line: string) => {
    let ev: Ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.parent_tool_use_id) return; // sub-agent chatter
    if (typeof ev.session_id === "string" && !st.sessionId) st.sessionId = ev.session_id;
    if (ev.type === "__exit") st.exit = { code: ev.code, stderr: ev.stderr ?? "" };
    else if (ev.type === "system" && ev.subtype === "init") {
      st.model = ev.model ?? st.model;
      cb.onStatus?.("Thinking…");
    } else if (ev.type === "stream_event") {
      const e = ev.event as Ev;
      if (e.type === "message_start") {
        const u = e.message?.usage ?? {};
        st.usage = { input: u.input_tokens ?? 0, output: 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
        st.model = e.message?.model ?? st.model;
      } else if (e.type === "message_delta") {
        st.usage.output = e.usage?.output_tokens ?? st.usage.output;
        if (e.delta?.stop_reason) st.stopReason = e.delta.stop_reason;
      } else if (e.type === "content_block_start") {
        const t = e.content_block?.type;
        if (t === "thinking") cb.onStatus?.("Thinking…");
        else if (t === "tool_use" || t === "server_tool_use") cb.onStatus?.(`Using ${e.content_block.name}…`);
        else if (t === "text") {
          cb.onStatus?.("");
          if (st.text && !st.text.endsWith("\n\n")) {
            st.text += "\n\n";
            cb.onText?.(st.text);
          }
        }
      } else if (e.type === "content_block_delta") {
        if (e.delta?.type === "text_delta") {
          st.text += e.delta.text;
          cb.onText?.(st.text);
        } else if (e.delta?.type === "thinking_delta") {
          st.thinking += e.delta.thinking;
          cb.onThinking?.(st.thinking);
        }
      }
    } else if (ev.type === "assistant") {
      for (const b of (ev.message?.content ?? []) as Ev[]) {
        if (b.type === "tool_use" || b.type === "server_tool_use") {
          const d = describeCcTool(b.name, b.input ?? {});
          st.toolLog.push(d);
          cb.onStatus?.(`${d}…`);
        }
      }
    } else if (ev.type === "user") {
      const change = fileChangeOf(ev.tool_use_result);
      if (change) {
        const prev = st.fileChanges.find((c) => c.path === change.path);
        if (prev) prev.after = change.after;
        else st.fileChanges.push(change);
      }
      for (const b of (ev.message?.content ?? []) as Ev[]) {
        if (b.type === "web_search_tool_result" && Array.isArray(b.content))
          for (const r of b.content as Ev[]) if (r.url && !st.sources.some((s) => s.url === r.url)) st.sources.push({ url: r.url, title: r.title ?? r.url });
      }
    } else if (ev.type === "result") st.result = ev;
  };
  return { st, feed };
}

export class CcError extends Error {
  name = "CcError";
}

/** Run one turn through the local CLI and stream it. */
export async function ccStreamReply(o: CcStreamOptions): Promise<CcResult> {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const runId = (globalThis.crypto?.randomUUID?.() ?? String(Date.now())).replace(/-/g, "");
  const { st, feed } = createCcParser(o);
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const channel = new Channel<string>();
  channel.onmessage = (line) => {
    feed(line);
    if (st.exit) finish();
  };
  const onAbort = () => invoke("cc_cancel", { runId }).catch(() => {});
  o.signal?.addEventListener("abort", onAbort, { once: true });
  o.onStatus?.("Starting Claude Code…");
  await invoke("cc_run", {
    opts: {
      runId,
      customPath: o.customPath || null,
      args: o.plan.args,
      cwd: o.plan.cwd ?? null,
      prompt: o.plan.prompt,
      files: o.plan.files,
      allowApiKeyEnv: useSettings.getState().ccAllowApiKeyEnv,
    },
    onEvent: channel,
  });
  await done;
  o.signal?.removeEventListener("abort", onAbort);

  if (o.signal?.aborted) throw new CcError("Stopped.");
  const r = st.result;
  if (!r) {
    const hint = /log ?in|auth|credential/i.test(st.exit?.stderr ?? "") ? " Run `claude` in a terminal once to sign in." : "";
    throw new CcError(`Claude Code exited without a reply (code ${st.exit?.code}). ${(st.exit?.stderr ?? "").trim().slice(-400)}${hint}`.trim());
  }
  if (r.is_error && !st.text) throw new CcError(String(r.result || r.subtype || "Claude Code reported an error."));
  const text = st.text || String(r.result ?? "");
  return {
    blocks: [{ type: "text", text }],
    exchange: [],
    text,
    thinking: st.thinking,
    usage: st.usage,
    costUsd: 0,
    equivalentCostUsd: Number(r.total_cost_usd ?? 0),
    stopReason: (r.stop_reason as string) ?? st.stopReason,
    model: st.model,
    sources: st.sources,
    toolLog: st.toolLog,
    fileChanges: st.fileChanges,
    sessionId: String(r.session_id ?? st.sessionId),
  };
}

/** One-shot, tool-less call (titles, briefs). */
export async function ccComplete(prompt: string, model: string, customPath?: string): Promise<string> {
  const plan = planCcTurn({
    system: "You are a concise assistant.",
    history: [{ id: "x", chatId: "x", role: "user", text: prompt, createdAt: 0 }],
    projectFiles: [],
    model,
    effort: "low",
    webSearch: false,
  });
  const r = await ccStreamReply({ plan, customPath });
  return r.text;
}

export interface CcInfo {
  path: string;
  version: string;
}

export async function ccDetect(customPath?: string): Promise<CcInfo> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<CcInfo>("cc_detect", { customPath: customPath || null });
}
