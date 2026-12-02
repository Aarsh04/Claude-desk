import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { chatMessages, db, deleteFolder, exportAll, forkChat, importAll } from "../src/lib/db";

const base = { projectId: null, tags: [], pinned: false, model: "m", effort: "high" as const, webSearch: false, createdAt: 0, updatedAt: 0 };

describe("db helpers", () => {
  it("forks a chat up to a message", async () => {
    await db.chats.add({ ...base, id: "c1", title: "Orig", folderId: null });
    await db.messages.bulkAdd([1, 2, 3, 4].map((i) => ({ id: `m${i}`, chatId: "c1", role: i % 2 ? "user" : "assistant", text: `t${i}`, createdAt: i }) as any));
    const id = await forkChat("c1", "m2");
    const copy = await chatMessages(id);
    expect(copy.map((m) => m.text)).toEqual(["t1", "t2"]);
    expect((await db.chats.get(id))?.forkedFrom).toEqual({ chatId: "c1", messageId: "m2" });
    expect(await chatMessages("c1")).toHaveLength(4);
  });

  it("deleting a folder removes sub-folders and lifts chats to the parent", async () => {
    await db.folders.bulkAdd([
      { id: "top", name: "Top", parentId: null, projectId: null, createdAt: 0 },
      { id: "mid", name: "Mid", parentId: "top", projectId: null, createdAt: 0 },
      { id: "leaf", name: "Leaf", parentId: "mid", projectId: null, createdAt: 0 },
    ]);
    await db.chats.add({ ...base, id: "c2", title: "In leaf", folderId: "leaf" });
    await deleteFolder("mid");
    expect((await db.folders.toArray()).map((f) => f.id)).toEqual(["top"]);
    expect((await db.chats.get("c2"))?.folderId).toBe("top");
  });

  it("round-trips a backup", async () => {
    const b = await exportAll();
    await db.chats.clear();
    await importAll(b);
    expect(await db.chats.count()).toBe(b.chats.length);
  });
});
