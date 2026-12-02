import type Anthropic from "@anthropic-ai/sdk";
import type { OrchestraConfig } from "./orchestra";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Project {
  id: string;
  name: string;
  description: string;
  /** Custom instructions sent as the system prompt for every chat in this project. */
  instructions: string;
  color: string;
  /** Default model for new chats in this project (falls back to global default). */
  defaultModel?: string;
  /** Folder linked to new chats in this project. */
  folder?: string;
  /** MCP servers switched on for new chats in this project. */
  mcpServers?: string[];
  /** Project mode: planner chat + code orchestrator + workers. */
  orchestra?: OrchestraConfig;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type FileKind = "text" | "pdf" | "image";

/** A knowledge file attached to a project. Sent with every chat in that project. */
export interface ProjectFile {
  id: string;
  projectId: string;
  name: string;
  mime: string;
  size: number;
  kind: FileKind;
  /** UTF-8 content for text files. */
  text?: string;
  /** Base64 (no data: prefix) for PDFs and images. */
  data?: string;
  /** Disabled files stay in the project but are not sent to Claude. */
  enabled: boolean;
  createdAt: number;
}

export interface Folder {
  id: string;
  name: string;
  /** null = top-level folder. */
  parentId: string | null;
  /** null = folder lives outside any project. */
  projectId: string | null;
  collapsed?: boolean;
  createdAt: number;
}

export interface Chat {
  id: string;
  title: string;
  projectId: string | null;
  folderId: string | null;
  tags: string[];
  pinned: boolean;
  model: string;
  effort: Effort;
  webSearch: boolean;
  /** A folder on this computer Claude can read (and edit, if allowed). */
  folder?: string;
  allowEdits?: boolean;
  /** Skip the per-edit approval in this chat. */
  autoApproveEdits?: boolean;
  /** Ids of MCP servers (from Settings) this chat may use. */
  mcpServers?: string[];
  /** Extra per-chat instructions appended after the project instructions. */
  chatInstructions?: string;
  forkedFrom?: { chatId: string; messageId: string };
  /** The Claude Code session this chat is saved into (Claude Code backend). */
  cc?: { sessionId: string; synced: number; cwd: string };
  /**
   * Seamless hand-off: messages up to and including `afterMessageId` are no longer sent to Claude;
   * `brief` (a summary of them) is sent instead, in a fresh Claude Code session. The chat still shows everything.
   */
  contextFloor?: { afterMessageId: string; brief: string; at: number; sessions?: string[] };
  /** Project mode: this chat is the project's planner. */
  orchestraRole?: "planner";
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** A file attached to a single user message. */
export interface MessageAttachment {
  name: string;
  mime: string;
  kind: FileKind;
  text?: string;
  data?: string;
  size: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Message {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  /** Plain text the user typed, or the visible text of the assistant reply. Used for display and search. */
  text: string;
  attachments?: MessageAttachment[];
  /**
   * The raw assistant content blocks exactly as the API returned them.
   * Replayed unchanged on later turns so thinking blocks and server tool results stay valid.
   */
  blocks?: Anthropic.Beta.BetaContentBlockParam[];
  /** For turns that used local tools: the assistant / tool-result messages in order. */
  exchange?: Anthropic.Beta.BetaMessageParam[];
  /** Tool activity of a Claude Code turn, for display. */
  toolLog?: string[];
  /** Files a Claude Code turn changed in the linked folder, for review and revert. */
  fileChanges?: FileChange[];
  /** Claude Code turns: what it would have cost on the API (not billed on a plan). */
  equivalentCostUsd?: number;
  /** Summarized thinking, for display only. */
  thinking?: string;
  model?: string;
  usage?: Usage;
  costUsd?: number;
  stopReason?: string | null;
  error?: string;
  /** Web sources cited by the web search tool. */
  sources?: { url: string; title: string }[];
  createdAt: number;
}

export interface FileChange {
  path: string;
  /** Content before the turn; null when the turn created the file. */
  before: string | null;
  after: string;
}

export interface PromptSnippet {
  id: string;
  /** Typed after "/" in the composer. */
  trigger: string;
  name: string;
  body: string;
  createdAt: number;
}

/** A remote MCP server Claude can call through the API's MCP connector. */
export interface McpServer {
  id: string;
  name: string;
  url: string;
  /** OAuth bearer token, if the server needs one. */
  token?: string;
  /** Send `token` under this header instead of `Authorization: Bearer` (Claude Code backend only). */
  tokenHeader?: string;
  /** "http" (default): remote URL server. "stdio": local command, Claude Code backend only. */
  transport?: "http" | "stdio";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}
