import { describe, expect, it } from "vitest";
import { makeSnippet, parseQuery, searchChats } from "../src/lib/search";
import type { Chat, Message } from "../src/lib/types";

const chat = (id: string, title: string, extra: Partial<Chat> = {}): Chat => ({
  id, title, projectId: null, folderId: null, tags: [], pinned: false, model: "m", effort: "high", webSearch: false, createdAt: 0, updatedAt: 0, ...extra,
});
const m = (chatId: string, text: string, role: "user" | "assistant" = "user"): Message => ({ id: `${chatId}-${text}`, chatId, role, text, createdAt: 0 });

describe("parseQuery", () => {
  it("splits terms, tags, phrases and project filters", () => {
    expect(parseQuery('room #android "flow vs livedata" project:p1')).toEqual({
      terms: ["room", "flow vs livedata"], tags: ["android"], inProject: "p1",
    });
  });
});

describe("searchChats", () => {
  const chats = [chat("a", "Room migration help", { tags: ["android"] }), chat("b", "Trip planning"), chat("c", "Kotlin flows", { tags: ["android"], updatedAt: 5 })];
  const msgs = [m("b", "Book a room in Lisbon"), m("c", "How do I collect a Flow in Compose?"), m("c", "Use collectAsState", "assistant")];

  it("ranks title matches above body matches", () => {
    const hits = searchChats(chats, msgs, "room");
    expect(hits.map((h) => h.chatId)).toEqual(["a", "b"]);
  });
  it("requires every term", () => {
    expect(searchChats(chats, msgs, "flow compose").map((h) => h.chatId)).toEqual(["c"]);
    expect(searchChats(chats, msgs, "flow lisbon")).toEqual([]);
  });
  it("filters by tag alone", () => {
    expect(searchChats(chats, msgs, "#android").map((h) => h.chatId).sort()).toEqual(["a", "c"]);
  });
  it("points at the matching message", () => {
    const [hit] = searchChats(chats, msgs, "collectasstate");
    expect(hit.messageId).toBe("c-Use collectAsState");
  });
});

describe("makeSnippet", () => {
  it("centers on the term", () => {
    const s = makeSnippet("x".repeat(200) + "needle" + "y".repeat(200), "needle", 10);
    expect(s).toBe("…xxxxxxxxxxneedleyyyyyyyyyy…");
  });
});
