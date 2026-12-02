import Anthropic from "@anthropic-ai/sdk";
import { costOf, TITLE_MODEL } from "./models";
import type { Effort, Message, MessageAttachment, Project, ProjectFile, Usage } from "./types";
import { describeCall, validateInput, type ToolRunner } from "./localTools";

type Block = Anthropic.Beta.BetaContentBlockParam;
type MsgParam = Anthropic.Beta.BetaMessageParam;

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let tauriFetch: typeof fetch | null = null;
async function getFetch(): Promise<typeof fetch | undefined> {
  if (!isTauri()) return undefined;
  if (!tauriFetch) {
    // Native HTTP from the Rust side: no CORS, and the key never touches a browser origin.
    const mod = await import("@tauri-apps/plugin-http");
    tauriFetch = mod.fetch as unknown as typeof fetch;
  }
  return tauriFetch;
}

export async function makeClient(apiKey: string): Promise<Anthropic> {
  if (!apiKey) throw new Error("Add your Anthropic API key in Settings first.");
  const customFetch = await getFetch();
  return new Anthropic({
    apiKey,
    dangerouslyAllowBrowser: true,
    ...(customFetch ? { fetch: customFetch } : {}),
  });
}

const BASE_SYSTEM =
  "You are Claude, talking with the user in Claude Desk, their personal desktop client. " +
  "Format replies in Markdown. Use fenced code blocks with a language tag for code.";

export interface ContextInput {
  globalInstructions: string;
  project?: Project | null;
  projectFiles?: ProjectFile[];
  chatInstructions?: string;
  /** Linked folder, if Claude has file tools this chat. */
  folder?: { path: string; allowEdits: boolean };
}

/** The system prompt: base + global + project instructions + chat instructions. */
export function buildSystem(ctx: ContextInput): Anthropic.Beta.BetaTextBlockParam[] {
  const parts = [BASE_SYSTEM];
  if (ctx.globalInstructions.trim()) parts.push(`<user_preferences>\n${ctx.globalInstructions.trim()}\n</user_preferences>`);
  if (ctx.project) {
    parts.push(
      `This conversation is part of the project "${ctx.project.name}".` +
        (ctx.project.description ? ` Project description: ${ctx.project.description}` : ""),
    );
    if (ctx.project.instructions.trim())
      parts.push(`<project_instructions>\n${ctx.project.instructions.trim()}\n</project_instructions>`);
    const files = (ctx.projectFiles ?? []).filter((f) => f.enabled);
    if (files.length)
      parts.push(
        `The project knowledge base (${files.map((f) => f.name).join(", ")}) is attached at the start of the conversation. Use it when relevant and cite file names.`,
      );
  }
  if (ctx.folder)
    parts.push(
      `You can use file tools on the user's folder ${ctx.folder.path} (paths are relative to it). ` +
        (ctx.folder.allowEdits
          ? "You may edit files there; say which files you changed."
          : "Editing is off: you can read and search, not write."),
    );
  if (ctx.chatInstructions?.trim()) parts.push(`<chat_instructions>\n${ctx.chatInstructions.trim()}\n</chat_instructions>`);
  // One cached block: stable across every turn of the chat.
  return [{ type: "text", text: parts.join("\n\n"), cache_control: { type: "ephemeral" } }];
}

export function attachmentBlock(a: Pick<MessageAttachment, "kind" | "name" | "mime" | "text" | "data">): Block {
  if (a.kind === "image")
    return {
      type: "image",
      source: { type: "base64", media_type: a.mime as "image/png", data: a.data ?? "" },
    };
  if (a.kind === "pdf")
    return {
      type: "document",
      title: a.name,
      source: { type: "base64", media_type: "application/pdf", data: a.data ?? "" },
    };
  return {
    type: "document",
    title: a.name,
    source: { type: "text", media_type: "text/plain", data: a.text ?? "" },
  };
}

function userBlocks(m: Message): Block[] {
  const blocks: Block[] = (m.attachments ?? []).map(attachmentBlock);
  if (m.text.trim()) blocks.push({ type: "text", text: m.text });
  if (!blocks.length) blocks.push({ type: "text", text: "(empty message)" });
  return blocks;
}

/**
 * Turn stored chat history into API messages.
 * - Project files go at the very start of the first user turn (cache breakpoint after them).
 * - Failed assistant turns are dropped and adjacent user turns are merged.
 * - Assistant turns are replayed with their raw blocks so thinking stays valid.
 * - The final block gets a cache breakpoint so the next turn reads the whole history from cache.
 */
export function buildMessages(history: Message[], projectFiles: ProjectFile[] = []): MsgParam[] {
  const out: MsgParam[] = [];
  for (const m of history) {
    if (m.role === "assistant" && m.exchange?.length) {
      // A turn with local tool calls: replay assistant and tool-result messages in order.
      for (const x of m.exchange) {
        const prev = out[out.length - 1];
        const content = [...(x.content as Block[])];
        if (prev?.role === x.role) (prev.content as Block[]).push(...content);
        else out.push({ role: x.role, content } as MsgParam);
      }
      // The turn must end on an assistant message for the next user turn to follow.
      if (out[out.length - 1]?.role === "user") out.push({ role: "assistant", content: [{ type: "text", text: "(stopped)" }] });
      continue;
    }
    if (m.role === "assistant") {
      if (m.error && !m.blocks?.length && !m.text.trim()) continue;
      const content: Block[] = m.blocks?.length ? m.blocks : [{ type: "text", text: m.text || "(no reply)" }];
      const prev = out[out.length - 1];
      if (prev?.role === "assistant") (prev.content as Block[]).push(...content);
      else out.push({ role: "assistant", content: [...content] });
    } else {
      const content = userBlocks(m);
      const prev = out[out.length - 1];
      if (prev?.role === "user") (prev.content as Block[]).push(...content);
      else out.push({ role: "user", content });
    }
  }
  // Drop a leading assistant turn (can happen after a fork); the API needs user first.
  while (out[0]?.role === "assistant") out.shift();

  const files = projectFiles.filter((f) => f.enabled);
  if (files.length && out[0]) {
    const fileBlocks = files.map(attachmentBlock);
    const last = fileBlocks[fileBlocks.length - 1] as { cache_control?: unknown };
    last.cache_control = { type: "ephemeral" };
    out[0] = { role: "user", content: [...fileBlocks, ...(out[0].content as Block[])] };
  }

  const lastMsg = out[out.length - 1];
  if (lastMsg && Array.isArray(lastMsg.content) && lastMsg.content.length) {
    const blocks = lastMsg.content as Block[];
    const tail = { ...blocks[blocks.length - 1] } as Block & { cache_control?: unknown };
    if (tail.type === "text" || tail.type === "document" || tail.type === "image") {
      tail.cache_control = { type: "ephemeral" };
      lastMsg.content = [...blocks.slice(0, -1), tail];
    }
  }
  return out;
}

export interface StreamOptions {
  apiKey: string;
  model: string;
  effort: Effort;
  webSearch: boolean;
  /** Remote MCP servers to expose as tools. */
  mcp?: { name: string; url: string; token?: string }[];
  system: Anthropic.Beta.BetaTextBlockParam[];
  messages: MsgParam[];
  /** Client-side tools run on this computer (linked folder). */
  local?: { tools: Anthropic.Beta.BetaTool[]; run: ToolRunner };
  signal?: AbortSignal;
  onText?: (fullText: string) => void;
  onThinking?: (fullThinking: string) => void;
  onStatus?: (status: string) => void;
}

export interface StreamResult {
  blocks: Block[];
  /** The full turn as API messages (assistant, tool results, assistant…), for replay. */
  exchange: MsgParam[];
  text: string;
  thinking: string;
  usage: Usage;
  costUsd: number;
  stopReason: string | null;
  model: string;
  sources: { url: string; title: string }[];
}

/** MCP server names must be simple identifiers. */
export function mcpName(name: string): string {
  return name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 64) || "server";
}

/** Tool calls in a stored reply, for display. */
export function toolCalls(blocks: Block[] | undefined): string[] {
  const out: string[] = [];
  for (const b of (blocks ?? []) as Array<{ type: string; name?: string; server_name?: string; input?: { query?: string } }>) {
    if (b.type === "mcp_tool_use") out.push(`${b.server_name}: ${b.name}`);
    else if (b.type === "tool_use") out.push(describeCall(b.name ?? "tool", (b.input ?? {}) as Record<string, unknown>));
    else if (b.type === "server_tool_use") out.push(b.name === "web_search" && b.input?.query ? `search: ${b.input.query}` : b.name ?? "tool");
  }
  return out;
}

/** Convert response blocks into request params we can store and replay. */
function toParams(content: Anthropic.Beta.BetaContentBlock[]): Block[] {
  // Fallback markers describe routing only; everything else is replayed as-is.
  return content.filter((b) => (b as { type: string }).type !== "fallback") as unknown as Block[];
}

export async function streamReply(o: StreamOptions): Promise<StreamResult> {
  const client = await makeClient(o.apiKey);
  const tools: Anthropic.Beta.BetaToolUnion[] = o.webSearch
    ? [{ type: "web_search_20260209", name: "web_search", max_uses: 5 } as Anthropic.Beta.BetaToolUnion]
    : [];
  const mcp = (o.mcp ?? []).map((m) => ({ ...m, name: mcpName(m.name) }));
  const mcpServers: Anthropic.Beta.BetaRequestMCPServerURLDefinition[] = mcp.map((m) => ({
    type: "url",
    name: m.name,
    url: m.url,
    ...(m.token ? { authorization_token: m.token } : {}),
  }));
  for (const t of o.local?.tools ?? []) tools.push(t as Anthropic.Beta.BetaToolUnion);
  for (const m of mcp) tools.push({ type: "mcp_toolset", mcp_server_name: m.name } as Anthropic.Beta.BetaToolUnion);
  const betas: Anthropic.Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];
  if (mcp.length) betas.push("mcp-client-2025-11-20");

  let messages = [...o.messages];
  const allBlocks: Block[] = [];
  let text = "";
  let thinking = "";
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let stopReason: string | null = null;
  let servedBy = o.model;

  // Server tools (web search) can pause a long turn; continue it up to a few times.
  const exchange: MsgParam[] = [];
  // Rounds: server tools can pause a turn, and local tools need a result sent back.
  for (let round = 0; round < 40; round++) {
    const stream = client.beta.messages.stream(
      {
        model: o.model,
        max_tokens: 64000,
        system: o.system,
        messages,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: o.effort },
        // Opt-in server-side fallback when a model declines on policy grounds.
        fallbacks: "default",
        betas,
        ...(tools.length ? { tools } : {}),
        ...(mcpServers.length ? { mcp_servers: mcpServers } : {}),
      },
      { signal: o.signal },
    );

    for await (const ev of stream) {
      if (ev.type === "content_block_start") {
        const blk = ev.content_block as { type: string; name?: string; server_name?: string };
        const t = blk.type;
        if (t === "server_tool_use") o.onStatus?.("Searching the web…");
        else if (t === "mcp_tool_use") o.onStatus?.(`Using ${blk.server_name ?? "tool"}: ${blk.name ?? ""}…`);
        else if (t === "thinking") o.onStatus?.("Thinking…");
        else if (t === "tool_use") o.onStatus?.(`Using ${blk.name ?? "tool"}…`);
        else if (t === "text") {
          o.onStatus?.("");
          if (text && !text.endsWith("\n\n")) {
            text += "\n\n";
            o.onText?.(text);
          }
        }
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") {
          text += ev.delta.text;
          o.onText?.(text);
        } else if (ev.delta.type === "thinking_delta") {
          thinking += ev.delta.thinking;
          o.onThinking?.(thinking);
        }
      }
    }
    const final = await stream.finalMessage();
    servedBy = final.model ?? servedBy;
    usage.input += final.usage.input_tokens ?? 0;
    usage.output += final.usage.output_tokens ?? 0;
    usage.cacheRead += final.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += final.usage.cache_creation_input_tokens ?? 0;
    stopReason = final.stop_reason;
    const params = toParams(final.content);
    allBlocks.push(...params);
    exchange.push({ role: "assistant", content: params });
    messages = [...messages, { role: "assistant", content: params }];

    if (stopReason === "pause_turn") continue;
    if (stopReason !== "tool_use" || !o.local) break;

    // Run every local tool call from this response, then send all results in one user message.
    const calls = final.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (!calls.length) break;
    const results: Block[] = [];
    for (const call of calls) {
      const input = call.input as Record<string, unknown>;
      const invalid = validateInput(call.name, input);
      let content: string;
      let isError = false;
      if (invalid) {
        content = `Invalid input: ${invalid}. Please retry with complete arguments.`;
        isError = true;
      } else {
        o.onStatus?.(`${describeCall(call.name, input)}…`);
        try {
          content = await o.local.run(call.name, input);
        } catch (e) {
          content = e instanceof Error ? e.message : String(e);
          isError = true;
        }
      }
      results.push({ type: "tool_result", tool_use_id: call.id, content: content.slice(0, 200_000), ...(isError ? { is_error: true } : {}) });
    }
    const toolMsg: MsgParam = { role: "user", content: results };
    exchange.push(toolMsg);
    messages = [...messages, toolMsg];
    if (o.signal?.aborted) break;
  }

  const sources: { url: string; title: string }[] = [];
  for (const b of allBlocks as Array<{ type: string; content?: unknown }>) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content as Array<{ type: string; url?: string; title?: string }>)
        if (r.type === "web_search_result" && r.url && !sources.some((s) => s.url === r.url))
          sources.push({ url: r.url, title: r.title ?? r.url });
    }
  }

  return {
    blocks: allBlocks,
    exchange,
    text,
    thinking,
    usage,
    costUsd: costOf(servedBy, usage),
    stopReason,
    model: servedBy,
    sources,
  };
}

/** Ask a cheap model for a short chat title. Failures are silent. */
export async function generateTitle(apiKey: string, firstUser: string, firstReply: string): Promise<string | null> {
  try {
    const client = await makeClient(apiKey);
    const res = await client.messages.create({
      model: TITLE_MODEL,
      max_tokens: 64,
      output_config: { effort: "low" },
      messages: [
        {
          role: "user",
          content:
            `Write a 3 to 6 word title for this conversation. Reply with the title only, no quotes or punctuation at the end.\n\n` +
            `User: ${firstUser.slice(0, 2000)}\n\nAssistant: ${firstReply.slice(0, 2000)}`,
        },
      ],
    });
    const t = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim()
      .replace(/^["'#\s]+|["'.\s]+$/g, "");
    return t ? t.slice(0, 80) : null;
  } catch {
    return null;
  }
}

/** Human-readable error for the UI, using the SDK's typed errors. */
export function describeError(e: unknown): string {
  if (e instanceof Error && e.name === "CcError") return e.message;
  if (e instanceof Anthropic.APIUserAbortError) return "Stopped.";
  if (e instanceof Anthropic.AuthenticationError) return "Your API key was rejected. Check it in Settings.";
  if (e instanceof Anthropic.RateLimitError) return "Rate limited by the API. Wait a moment and retry.";
  if (e instanceof Anthropic.BadRequestError) return `The API rejected the request: ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) {
    const cause = (e as { cause?: unknown }).cause;
    const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    return `Could not reach api.anthropic.com. Check your connection.${detail ? ` (${detail})` : ""}`;
  }
  if (e instanceof Anthropic.APIError) return `API error ${e.status ?? ""}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}
