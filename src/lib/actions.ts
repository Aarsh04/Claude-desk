import { buildMessages, buildSystem, describeError, generateTitle, streamReply } from "./claude";
import { chatMessages, db, uid } from "./db";
import { useSettings } from "./settings";
import { folderRunner, localTools } from "./localTools";
import { isTauri, type StreamResult } from "./claude";
import { ccComplete, ccStreamReply, planCcTurn, type CcPlan, type CcResult } from "./ccBackend";
import { TITLE_MODEL } from "./models";
import { parseAsks, plannerHandoff } from "./orchestra";

/** True when chats should go through the local Claude Code CLI. */
export function usingClaudeCode() {
  return useSettings.getState().backend === "claude-code" && isTauri();
}
import { useUI } from "./store";
import type { Chat, Message, MessageAttachment } from "./types";

export async function createChat(opts: { projectId: string | null; folderId?: string | null; title?: string }): Promise<string> {
  const s = useSettings.getState();
  const project = opts.projectId ? await db.projects.get(opts.projectId) : null;
  const now = Date.now();
  const chat: Chat = {
    id: uid(),
    title: opts.title ?? "New chat",
    projectId: opts.projectId,
    folderId: opts.folderId ?? null,
    tags: [],
    pinned: false,
    model: project?.defaultModel || s.defaultModel,
    effort: s.defaultEffort,
    webSearch: false,
    mcpServers: project?.mcpServers ?? [],
    folder: project?.folder,
    createdAt: now,
    updatedAt: now,
  };
  await db.chats.add(chat);
  return chat.id;
}

/** Messages Claude still sees: everything after the chat's context floor (all of them if there is none). Pure. */
export function liveHistory(messages: Message[], floor?: Chat["contextFloor"]): Message[] {
  if (!floor) return messages;
  const i = messages.findIndex((m) => m.id === floor.afterMessageId);
  return i < 0 ? messages : messages.slice(i + 1);
}

/** The hand-off brief, added to the system prompt after a seamless hand-off. */
export const floorInstructions = (floor?: Chat["contextFloor"]) =>
  floor
    ? `<earlier_in_this_chat>\nThis conversation continues from earlier messages that were summarized to keep context small. Summary:\n${floor.brief}\n</earlier_in_this_chat>`
    : "";

/** Run one assistant turn for the chat's current history. */
const starting = new Set<string>();

async function runTurn(chatId: string) {
  // Claimed synchronously: two quick sends must not start two replies before `live` is set.
  if (useUI.getState().live[chatId] || starting.has(chatId)) return;
  starting.add(chatId);
  try {
    await runTurnInner(chatId);
  } finally {
    starting.delete(chatId);
  }
}

async function runTurnInner(chatId: string) {
  const ui = useUI.getState();
  const settings = useSettings.getState();
  const chat = await db.chats.get(chatId);
  if (!chat) return;
  const project = chat.projectId ? await db.projects.get(chat.projectId) : null;
  const files = chat.projectId ? await db.files.where("projectId").equals(chat.projectId).toArray() : [];
  const fullHistory = await chatMessages(chatId);
  const floorIdx = chat.contextFloor ? fullHistory.findIndex((m) => m.id === chat.contextFloor!.afterMessageId) : -1;
  const history = liveHistory(fullHistory, chat.contextFloor);

  const abort = new AbortController();
  ui.setLive(chatId, { text: "", thinking: "", status: "Connecting…", abort });

  const msgId = uid();
  const startedAt = Date.now() + 1;
  let partial = "";
  let partialThinking = "";
  try {
    // Project-mode planner: read-only access to the repo, so lookups take one hop.
    const planner = chat.orchestraRole === "planner" && !!project?.orchestra?.enabled;
    const plannerFolder = planner && project?.folder && isTauri() ? project.folder : undefined;
    const folder = plannerFolder
      ? { path: plannerFolder, allowEdits: false }
      : chat.folder && isTauri()
        ? { path: chat.folder, allowEdits: !!chat.allowEdits }
        : undefined;
    const system = buildSystem({
        globalInstructions: settings.globalInstructions,
        project,
        projectFiles: files,
        chatInstructions: [chat.chatInstructions, floorInstructions(floorIdx >= 0 ? chat.contextFloor : undefined)].filter(Boolean).join("\n\n"),
        folder,
      });
    if (planner && chat.projectId) {
      const { orchestraStatusWithChanges } = await import("./orchestraRun");
      system[0].text += `\n\n${await orchestraStatusWithChanges(chat.projectId)}`;
    }
    let plan: CcPlan | undefined;
    const callbacks = {
      signal: abort.signal,
      onText: (t: string) => {
        partial = t;
        useUI.getState().setLive(chatId, { text: t });
      },
      onThinking: (t: string) => {
        partialThinking = t;
        useUI.getState().setLive(chatId, { thinking: t });
      },
      onStatus: (status: string) => useUI.getState().setLive(chatId, { status }),
    };
    const result: StreamResult & Partial<CcResult> = usingClaudeCode()
      ? await ccStreamReply({
          plan: (plan = planCcTurn({
            system: system[0].text,
            history,
            projectFiles: files,
            model: chat.model,
            effort: chat.effort,
            webSearch: chat.webSearch,
            folder,
            mcp: settings.mcpServers.filter((m) => chat.mcpServers?.includes(m.id)),
            persist: settings.ccSaveSessions ? { chatId, resume: chat.cc } : undefined,
            readOnlyGit: !!plannerFolder,
          })),
          customPath: settings.claudePath,
          ...callbacks,
        })
      : await streamReply({
          apiKey: settings.apiKey,
          model: chat.model,
          effort: chat.effort,
          webSearch: chat.webSearch,
          mcp: settings.mcpServers.filter((m) => chat.mcpServers?.includes(m.id) && m.transport !== "stdio"),
          local: chat.folder && isTauri()
          ? {
              tools: localTools(!!chat.allowEdits),
              run: folderRunner(chat.folder, !!chat.allowEdits, async (edit) => {
                const fresh = await db.chats.get(chatId);
                if (fresh?.autoApproveEdits) return true;
                return new Promise<boolean>((resolve) => {
                  const done = (ok: boolean) => {
                    useUI.getState().setLive(chatId, { pendingEdit: null });
                    resolve(ok);
                  };
                  abort.signal.addEventListener("abort", () => done(false), { once: true });
                  useUI.getState().setLive(chatId, { pendingEdit: { ...edit, resolve: done }, status: `Waiting for your OK to write ${edit.path}` });
                });
              }),
            }
          : undefined,
          system,
          messages: buildMessages(history, files),
          ...callbacks,
        });
    const msg: Message = {
      id: msgId,
      chatId,
      role: "assistant",
      text: result.text,
      blocks: result.blocks,
      exchange: result.exchange.length > 1 ? result.exchange : undefined,
      thinking: result.thinking || undefined,
      toolLog: result.toolLog?.length ? result.toolLog : undefined,
      fileChanges: result.fileChanges?.length ? result.fileChanges : undefined,
      equivalentCostUsd: result.equivalentCostUsd,
      model: result.model || chat.model,
      usage: result.usage,
      costUsd: result.costUsd,
      stopReason: result.stopReason,
      sources: result.sources.length ? result.sources : undefined,
      // Ordered by when the turn started, so messages queued while streaming sort after it.
      createdAt: startedAt,
    };
    if (result.stopReason === "refusal" && !result.text) msg.error = "Claude declined this request.";
    if (result.stopReason === "max_tokens") msg.error = "Reply hit the length limit and was cut off.";
    await db.messages.add(msg);
    await db.chats.update(chatId, {
      updatedAt: Date.now(),
      // The session now holds everything up to and including this reply.
      ...(plan?.cwd !== undefined && result.sessionId && settings.ccSaveSessions && !msg.error
        ? { cc: { sessionId: result.sessionId, synced: history.length + 1, cwd: plan.cwd } }
        : {}),
    });

    // Project mode: the planner hands work to the code orchestrator in a ```to-orchestrator``` block.
    if (chat.orchestraRole === "planner" && chat.projectId && !msg.error) {
      const handoff = plannerHandoff(result.text);
      const pid = chat.projectId;
      if (handoff) void import("./orchestraRun").then((m) => m.tellOrchestrator(pid, handoff));
      const asks = parseAsks(result.text);
      if (asks.length) void import("./orchestraRun").then((m) => asks.forEach((a) => m.askWorker(pid, a.name, a.question)));
    }

    const isFirstReply = fullHistory.filter((m) => m.role === "assistant").length === 0;
    if (settings.autoTitle && isFirstReply && chat.title === "New chat") {
      const firstUser = fullHistory.find((m) => m.role === "user")?.text ?? "";
      (usingClaudeCode() ? ccTitle(firstUser, result.text, settings.claudePath) : generateTitle(settings.apiKey, firstUser, result.text)).then((title) => {
        if (title) db.chats.update(chatId, { title });
      });
    }
  } catch (e) {
    const err = describeError(e);
    // Keep whatever streamed before the error or stop, so nothing is lost.
    await db.messages.add({
      id: msgId,
      chatId,
      role: "assistant",
      text: partial,
      thinking: partialThinking || undefined,
      model: chat.model,
      error: err,
      createdAt: startedAt,
    });
  } finally {
    useUI.getState().setLive(chatId, null);
  }
  // A message queued while this reply streamed: answer it next.
  const after = await chatMessages(chatId);
  if (after[after.length - 1]?.role === "user" && !after[after.length - 2]?.error) {
    starting.delete(chatId);
    await runTurn(chatId);
  }
}

export async function sendMessage(chatId: string, text: string, attachments: MessageAttachment[] = []) {
  if (!text.trim() && !attachments.length) return;
  if (!usingClaudeCode() && !useSettings.getState().apiKey) {
    useUI.getState().set({ settingsOpen: true });
    useUI.getState().notify("Add your Anthropic API key to start chatting.");
    return;
  }
  const now = Date.now();
  await db.messages.add({
    id: uid(),
    chatId,
    role: "user",
    text,
    attachments: attachments.length ? attachments : undefined,
    createdAt: now,
  });
  await db.chats.update(chatId, { updatedAt: now });
  // While a reply is streaming, the message waits and is answered right after it.
  if (useUI.getState().live[chatId] || starting.has(chatId)) {
    useUI.getState().notify("Queued. Claude will answer it after the current reply.");
    return;
  }
  await runTurn(chatId);
}

/** Switch the chat to another model and regenerate this reply with it. */
export async function regenerateWith(chatId: string, assistantMessageId: string, model: string) {
  await db.chats.update(chatId, { model });
  await regenerate(chatId, assistantMessageId);
}

/** Delete an assistant reply (and anything after it) and ask again. */
export async function regenerate(chatId: string, assistantMessageId: string) {
  const msgs = await chatMessages(chatId);
  const idx = msgs.findIndex((m) => m.id === assistantMessageId);
  if (idx === -1) return;
  await db.messages.bulkDelete(msgs.slice(idx).map((m) => m.id));
  await runTurn(chatId);
}

/** Replace a user message's text, drop everything after it, and resend. */
export async function editAndResend(chatId: string, userMessageId: string, newText: string) {
  const msgs = await chatMessages(chatId);
  const idx = msgs.findIndex((m) => m.id === userMessageId);
  if (idx === -1) return;
  await db.messages.update(userMessageId, { text: newText });
  await db.messages.bulkDelete(msgs.slice(idx + 1).map((m) => m.id));
  await runTurn(chatId);
}

/** Retry the last turn after an error, without adding a new user message. */
export async function retry(chatId: string) {
  const msgs = await chatMessages(chatId);
  const last = msgs[msgs.length - 1];
  if (last?.role === "assistant" && last.error) await db.messages.delete(last.id);
  await runTurn(chatId);
}

export function stop(chatId: string) {
  useUI.getState().live[chatId]?.abort.abort();
}

const HANDOFF_PROMPT =
  "We're moving this work to a fresh chat to keep the context small. Write a hand-off brief for the next chat: " +
  "the goal, decisions made and why, the current state (including any code or text that must carry over verbatim), " +
  "open questions, and the very next step. Be complete but compact. Reply with the brief only.";

/**
 * Summarize a long chat into a brief and continue in a new chat that starts with it.
 * The brief is stored as the new chat's instructions, so it rides along on every turn.
 */
export async function handoff(chatId: string): Promise<string | null> {
  const ui = useUI.getState();
  const settings = useSettings.getState();
  const chat = await db.chats.get(chatId);
  if (!chat || ui.live[chatId]) return null;
  const project = chat.projectId ? await db.projects.get(chat.projectId) : null;
  const files = chat.projectId ? await db.files.where("projectId").equals(chat.projectId).toArray() : [];
  const all = await chatMessages(chatId);
  const history = liveHistory(all, chat.contextFloor);
  const last = all[all.length - 1];
  if (!last || !history.length) return chatId;
  const abort = new AbortController();
  ui.setLive(chatId, { text: "", thinking: "", status: "Refreshing context…", abort });
  try {
    const system = buildSystem({
      globalInstructions: settings.globalInstructions,
      project,
      projectFiles: files,
      chatInstructions: [chat.chatInstructions, floorInstructions(chat.contextFloor)].filter(Boolean).join("\n\n"),
    });
    const withAsk: Message[] = [...history, { id: "handoff", chatId, role: "user", text: HANDOFF_PROMPT, createdAt: Date.now() }];
    const result: StreamResult & Partial<CcResult> = usingClaudeCode()
      ? await ccStreamReply({
          plan: planCcTurn({ system: system[0].text, history: withAsk, projectFiles: files, model: chat.model, effort: "medium", webSearch: false }),
          customPath: settings.claudePath,
          signal: abort.signal,
        })
      : await streamReply({
          apiKey: settings.apiKey,
          model: chat.model,
          effort: "medium",
          webSearch: false,
          system,
          messages: buildMessages(withAsk, files),
          signal: abort.signal,
        });
    if (!result.text.trim()) throw new Error("Claude returned an empty brief.");
    // Same chat, fresh session: later turns send the brief instead of everything above this point.
    const sessions = [...(chat.contextFloor?.sessions ?? []), ...(chat.cc?.sessionId ? [chat.cc.sessionId] : [])];
    await db.chats.update(chatId, {
      contextFloor: { afterMessageId: last.id, brief: result.text.trim(), at: Date.now(), sessions },
      cc: undefined,
      updatedAt: Date.now(),
    });
    return chatId;
  } catch (e) {
    useUI.getState().notify(describeError(e));
    return null;
  } finally {
    useUI.getState().setLive(chatId, null);
  }
}

/** Tokens the last turn sent as input: a good proxy for how full the context is. */
export function contextSize(messages: Message[], floor?: Chat["contextFloor"]): number {
  messages = liveHistory(messages, floor);
  for (let i = messages.length - 1; i >= 0; i--) {
    const u = messages[i].usage;
    if (u) return u.input + u.cacheRead + u.cacheWrite + u.output;
  }
  return 0;
}

async function ccTitle(firstUser: string, reply: string, customPath: string): Promise<string | null> {
  try {
    const t = await ccComplete(
      `Write a 3 to 6 word title for this conversation. Reply with the title only, no quotes or punctuation at the end.\n\nUser: ${firstUser.slice(0, 2000)}\n\nAssistant: ${reply.slice(0, 2000)}`,
      TITLE_MODEL,
      customPath,
    );
    const clean = t.trim().replace(/^["'#\s]+|["'.\s]+$/g, "");
    return clean ? clean.slice(0, 80) : null;
  } catch {
    return null;
  }
}
