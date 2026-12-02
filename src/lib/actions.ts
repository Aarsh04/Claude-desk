import { buildMessages, buildSystem, describeError, generateTitle, streamReply } from "./claude";
import { chatMessages, db, uid } from "./db";
import { useSettings } from "./settings";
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
    createdAt: now,
    updatedAt: now,
  };
  await db.chats.add(chat);
  return chat.id;
}

/** Run one assistant turn for the chat's current history. */
async function runTurn(chatId: string) {
  const ui = useUI.getState();
  if (ui.live[chatId]) return; // already streaming
  const settings = useSettings.getState();
  const chat = await db.chats.get(chatId);
  if (!chat) return;
  const project = chat.projectId ? await db.projects.get(chat.projectId) : null;
  const files = chat.projectId ? await db.files.where("projectId").equals(chat.projectId).toArray() : [];
  const history = await chatMessages(chatId);

  const abort = new AbortController();
  ui.setLive(chatId, { text: "", thinking: "", status: "Connecting…", abort });

  const msgId = uid();
  const startedAt = Date.now();
  let partial = "";
  let partialThinking = "";
  try {
    const result = await streamReply({
      apiKey: settings.apiKey,
      model: chat.model,
      effort: chat.effort,
      webSearch: chat.webSearch,
      system: buildSystem({
        globalInstructions: settings.globalInstructions,
        project,
        projectFiles: files,
        chatInstructions: chat.chatInstructions,
      }),
      messages: buildMessages(history, files),
      signal: abort.signal,
      onText: (t) => {
        partial = t;
        useUI.getState().setLive(chatId, { text: t });
      },
      onThinking: (t) => {
        partialThinking = t;
        useUI.getState().setLive(chatId, { thinking: t });
      },
      onStatus: (status) => useUI.getState().setLive(chatId, { status }),
    });
    const msg: Message = {
      id: msgId,
      chatId,
      role: "assistant",
      text: result.text,
      blocks: result.blocks,
      thinking: result.thinking || undefined,
      model: result.model,
      usage: result.usage,
      costUsd: result.costUsd,
      stopReason: result.stopReason,
      sources: result.sources.length ? result.sources : undefined,
      createdAt: Math.max(startedAt, Date.now()),
    };
    if (result.stopReason === "refusal" && !result.text) msg.error = "Claude declined this request.";
    if (result.stopReason === "max_tokens") msg.error = "Reply hit the length limit and was cut off.";
    await db.messages.add(msg);
    await db.chats.update(chatId, { updatedAt: Date.now() });

    const isFirstReply = history.filter((m) => m.role === "assistant").length === 0;
    if (settings.autoTitle && isFirstReply && chat.title === "New chat") {
      const firstUser = history.find((m) => m.role === "user")?.text ?? "";
      generateTitle(settings.apiKey, firstUser, result.text).then((title) => {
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
      createdAt: Date.now(),
    });
  } finally {
    useUI.getState().setLive(chatId, null);
  }
}

export async function sendMessage(chatId: string, text: string, attachments: MessageAttachment[] = []) {
  if (!text.trim() && !attachments.length) return;
  if (!useSettings.getState().apiKey) {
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
  await runTurn(chatId);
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
