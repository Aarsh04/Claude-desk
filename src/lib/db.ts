import Dexie, { type EntityTable } from "dexie";
import type { Chat, Folder, Message, Project, ProjectFile, PromptSnippet } from "./types";

/**
 * Everything lives in IndexedDB inside the app's webview, on this machine only.
 * Nothing is synced anywhere; use Settings → Export to back up.
 */
export class DeskDB extends Dexie {
  projects!: EntityTable<Project, "id">;
  files!: EntityTable<ProjectFile, "id">;
  folders!: EntityTable<Folder, "id">;
  chats!: EntityTable<Chat, "id">;
  messages!: EntityTable<Message, "id">;
  prompts!: EntityTable<PromptSnippet, "id">;

  constructor(name = "claude-desk") {
    super(name);
    this.version(1).stores({
      projects: "id, name, updatedAt",
      files: "id, projectId, createdAt",
      folders: "id, parentId, projectId",
      chats: "id, projectId, folderId, updatedAt, pinned, *tags",
      messages: "id, chatId, createdAt, [chatId+createdAt]",
      prompts: "id, trigger",
    });
  }
}

export const db = new DeskDB();

export const uid = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export async function chatMessages(chatId: string): Promise<Message[]> {
  return db.messages.where("[chatId+createdAt]").between([chatId, Dexie.minKey], [chatId, Dexie.maxKey]).toArray();
}

/** Delete a folder, its sub-folders, and move their chats to the folder's parent. */
export async function deleteFolder(folderId: string) {
  await db.transaction("rw", db.folders, db.chats, async () => {
    const folder = await db.folders.get(folderId);
    if (!folder) return;
    const all = await db.folders.toArray();
    const doomed = new Set<string>([folderId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of all) {
        if (f.parentId && doomed.has(f.parentId) && !doomed.has(f.id)) {
          doomed.add(f.id);
          grew = true;
        }
      }
    }
    await db.chats.where("folderId").anyOf([...doomed]).modify({ folderId: folder.parentId });
    await db.folders.bulkDelete([...doomed]);
  });
}

export async function deleteChat(chatId: string) {
  await db.transaction("rw", db.chats, db.messages, async () => {
    await db.messages.where("chatId").equals(chatId).delete();
    await db.chats.delete(chatId);
  });
}

export async function deleteProject(projectId: string) {
  await db.transaction("rw", [db.projects, db.files, db.folders, db.chats, db.messages], async () => {
    const chats = await db.chats.where("projectId").equals(projectId).primaryKeys();
    await db.messages.where("chatId").anyOf(chats).delete();
    await db.chats.bulkDelete(chats);
    await db.folders.where("projectId").equals(projectId).delete();
    await db.files.where("projectId").equals(projectId).delete();
    await db.projects.delete(projectId);
  });
}

/**
 * Copy a chat up to and including `uptoMessageId` into a new chat,
 * so you can explore a different direction without losing the original.
 */
export async function forkChat(chatId: string, uptoMessageId: string): Promise<string> {
  const chat = await db.chats.get(chatId);
  if (!chat) throw new Error("Chat not found");
  const msgs = await chatMessages(chatId);
  const idx = msgs.findIndex((m) => m.id === uptoMessageId);
  const keep = idx === -1 ? msgs : msgs.slice(0, idx + 1);
  const now = Date.now();
  const newId = uid();
  await db.transaction("rw", db.chats, db.messages, async () => {
    await db.chats.add({
      ...chat,
      id: newId,
      title: `${chat.title} (fork)`,
      pinned: false,
      forkedFrom: { chatId, messageId: uptoMessageId },
      createdAt: now,
      updatedAt: now,
    });
    await db.messages.bulkAdd(keep.map((m, i) => ({ ...m, id: uid(), chatId: newId, createdAt: now + i })));
  });
  return newId;
}

export interface Backup {
  app: "claude-desk";
  version: 1;
  exportedAt: number;
  projects: Project[];
  files: ProjectFile[];
  folders: Folder[];
  chats: Chat[];
  messages: Message[];
  prompts: PromptSnippet[];
}

export async function exportAll(): Promise<Backup> {
  return {
    app: "claude-desk",
    version: 1,
    exportedAt: Date.now(),
    projects: await db.projects.toArray(),
    files: await db.files.toArray(),
    folders: await db.folders.toArray(),
    chats: await db.chats.toArray(),
    messages: await db.messages.toArray(),
    prompts: await db.prompts.toArray(),
  };
}

/** Merge a backup into the database. Existing records with the same id are overwritten. */
export async function importAll(b: Backup) {
  if (b.app !== "claude-desk") throw new Error("Not a Claude Desk backup file");
  await db.transaction("rw", [db.projects, db.files, db.folders, db.chats, db.messages, db.prompts], async () => {
    await db.projects.bulkPut(b.projects ?? []);
    await db.files.bulkPut(b.files ?? []);
    await db.folders.bulkPut(b.folders ?? []);
    await db.chats.bulkPut(b.chats ?? []);
    await db.messages.bulkPut(b.messages ?? []);
    await db.prompts.bulkPut(b.prompts ?? []);
  });
}
