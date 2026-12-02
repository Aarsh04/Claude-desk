import { describe, expect, it } from "vitest";
import { buildNeeds, newlyBlocked, resumeCommand } from "../src/lib/needs";
import type { CcSession } from "../src/lib/sessions";

const base: CcSession = {
  id: "s", file: "", cwd: "/work/app", gitBranch: "", modifiedMs: 0, firstPrompt: "Fix it", summary: "", customTitle: "",
  lastRole: "assistant", lastText: "Done?", lastStopReason: "end_turn", pendingTool: "", contextTokens: 0, outputTokensTotal: 0, model: "",
};
const NOW = 10_000_000;

describe("buildNeeds", () => {
  it("lists blocked, reply and chats oldest first and drops working/idle", () => {
    const blocked = { ...base, id: "b", modifiedMs: NOW - 600_000, pendingTool: "Bash", pendingInput: "rm -rf x", lastStopReason: "tool_use" };
    const reply = { ...base, id: "r", modifiedMs: NOW - 60_000 };
    const working = { ...base, id: "w", modifiedMs: NOW - 1_000, lastRole: "tool", lastStopReason: "tool_use" };
    const idle = { ...base, id: "i", modifiedMs: NOW - 3 * 86_400_000 };
    const items = buildNeeds([reply, working, idle, blocked], [{ chatId: "c", title: "Chat", since: NOW - 120_000, detail: "x", approval: true }], NOW);
    expect(items.map((i) => i.key)).toEqual(["cc:b", "chat:c", "cc:r"]);
  });
  it("detects newly blocked sessions", () => {
    const b = { ...base, id: "b", modifiedMs: NOW - 600_000, pendingTool: "Bash" };
    expect(newlyBlocked(new Set(), [b], NOW).map((s) => s.id)).toEqual(["b"]);
    expect(newlyBlocked(new Set(["b"]), [b], NOW)).toEqual([]);
  });
  it("quotes paths in the resume command", () => {
    expect(resumeCommand({ ...base, cwd: "/my dir", id: "x" })).toBe('cd "/my dir" && claude --resume x');
  });
});

import { isUrgent } from "../src/lib/needs";
import { liveChatNeeds } from "../src/lib/useCcSessions";

describe("inbox urgency", () => {
  it("counts only blocked sessions and edit approvals", () => {
    const s = { id: "x" } as never;
    expect(isUrgent({ kind: "blocked", key: "a", since: 0, title: "", session: s })).toBe(true);
    expect(isUrgent({ kind: "reply", key: "b", since: 0, title: "", session: s })).toBe(false);
    expect(isUrgent({ kind: "chat", key: "c", since: 0, title: "", chatId: "c", detail: "", approval: true })).toBe(true);
  });
  it("lists only chats waiting on an approval, not ones still streaming", () => {
    const abort = new AbortController();
    const live = {
      a: { text: "hi", thinking: "", status: "", abort },
      b: { text: "", thinking: "", status: "", abort, pendingEdit: { path: "/x", oldText: "", newText: "y", isNew: true, resolve: () => {} } },
    };
    expect(liveChatNeeds(live, {}).map((n) => n.chatId)).toEqual(["b"]);
  });
});

describe("inbox noise", () => {
  const now = 10 * 3_600_000;
  const s = (id: string, ageMs: number): CcSession => ({ ...base, id, modifiedMs: now - ageMs });
  it("drops finished turns older than 3 hours and dismissed sessions", () => {
    const items = buildNeeds([s("fresh", 60_000), s("old", 12 * 3_600_000), s("hidden", 60_000)], [], now, { hidden: now - 60_000 });
    expect(items.map((i) => i.key)).toEqual(["cc:fresh"]);
  });
  it("brings a dismissed session back when it changes", () => {
    expect(buildNeeds([s("x", 30_000)], [], now, { x: now - 60_000 }).length).toBe(1);
  });
});

describe("session titles", () => {
  it("falls back to the folder and Claude's last line", async () => {
    const { sessionTitle } = await import("../src/lib/sessions");
    expect(sessionTitle({ ...base, firstPrompt: "", summary: "", customTitle: "", cwd: "/x/Android", lastText: "**Pushed** the 6 commits.\nMore" })).toBe("Android: Pushed the 6 commits.");
  });
});
