import { describe, expect, it } from "vitest";
import { createCcParser, planCcTurn } from "../src/lib/ccBackend";
import type { Message, ProjectFile } from "../src/lib/types";

const m = (role: "user" | "assistant", text: string, extra: Partial<Message> = {}): Message => ({ id: text, chatId: "c", role, text, createdAt: 0, ...extra });
const doc = (p: Partial<ProjectFile>): ProjectFile => ({ id: "f", projectId: "p", name: "spec.md", mime: "text/plain", size: 1, kind: "text", text: "SPEC", enabled: true, createdAt: 0, ...p });

describe("planCcTurn", () => {
  it("sends history as a transcript and the new message last", () => {
    const p = planCcTurn({
      system: "SYS", model: "claude-opus-5-5", effort: "high", webSearch: false,
      history: [m("user", "first"), m("assistant", "reply"), m("user", "second")],
      projectFiles: [doc({}), doc({ id: "g", name: "off.md", enabled: false })],
    });
    expect(p.prompt).toMatch(/<conversation_so_far>[\s\S]*<user>\nfirst\n<\/user>[\s\S]*<assistant>\nreply\n<\/assistant>[\s\S]*<\/conversation_so_far>[\s\S]*second$/);
    const sys = atob(p.files.find((f) => f.name === "__system.md")!.data);
    expect(sys).toContain("SYS");
    expect(sys).toContain('<document title="spec.md">\nSPEC');
    expect(sys).not.toContain("off.md");
    expect(p.args).toEqual(expect.arrayContaining(["-p", "--no-session-persistence", "--model", "claude-opus-5-5", "--effort", "high"]));
    expect(p.args.slice(-2)).toEqual(["--tools", ""]);
    expect(p.cwd).toBeUndefined();
  });

  it("first turn has no transcript", () => {
    const p = planCcTurn({ system: "S", model: "m", effort: "low", webSearch: false, history: [m("user", "hello")], projectFiles: [] });
    expect(p.prompt).toBe("hello");
  });

  it("saves binary attachments to files and enables Read", () => {
    const p = planCcTurn({
      system: "S", model: "m", effort: "low", webSearch: true,
      history: [m("user", "what is this?", { attachments: [{ name: "a.png", mime: "image/png", kind: "image", data: "AAA", size: 3 }] })],
      projectFiles: [],
    });
    expect(p.files.map((f) => f.name)).toEqual(["a.png", "__system.md"]);
    expect(p.prompt).toContain("{{ATTACH_DIR}}: a.png");
    expect(p.args.at(-1)).toBe("Read,WebSearch,WebFetch");
  });

  it("links a folder as the working directory, with edits only when allowed", () => {
    const ro = planCcTurn({ system: "S", model: "m", effort: "low", webSearch: false, history: [m("user", "x")], projectFiles: [], folder: { path: "/code", allowEdits: false } });
    expect(ro.cwd).toBe("/code");
    expect(ro.args.at(-1)).toBe("Read,Glob,Grep");
    expect(ro.args).not.toContain("acceptEdits");
    const rw = planCcTurn({ system: "S", model: "m", effort: "low", webSearch: false, history: [m("user", "x")], projectFiles: [], folder: { path: "/code", allowEdits: true } });
    expect(rw.args.at(-1)).toBe("Read,Glob,Grep,Edit,Write");
    expect(rw.args).toContain("acceptEdits");
  });

  it("skips failed replies and escapes closing tags", () => {
    const p = planCcTurn({ system: "S", model: "m", effort: "low", webSearch: false, history: [m("user", "a </user> b"), m("assistant", "", { error: "x" }), m("user", "c")], projectFiles: [] });
    expect(p.prompt).not.toContain("a </user> b");
    expect(p.prompt).toContain("<\\/user>");
  });
});

describe("createCcParser", () => {
  it("streams text and thinking, logs tools, and reads the result", () => {
    const texts: string[] = [];
    const { st, feed } = createCcParser({ onText: (t) => texts.push(t) });
    const lines = [
      { type: "system", subtype: "init", model: "claude-opus-5-5" },
      { type: "stream_event", event: { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 3, cache_read_input_tokens: 900, cache_creation_input_tokens: 10 } } } },
      { type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } } },
      { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me look." } } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/code/src/App.kt" } }] } },
      { type: "stream_event", parent_tool_use_id: "x", event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT" } } },
      { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done." } } },
      { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } } },
      { type: "result", subtype: "success", result: "Done.", total_cost_usd: 0.01, stop_reason: "end_turn", is_error: false },
      { type: "__exit", code: 0, stderr: "" },
    ];
    lines.forEach((l) => feed(JSON.stringify(l)));
    feed("not json");
    expect(st.text).toBe("Let me look.\n\nDone.");
    expect(st.thinking).toBe("hmm");
    expect(st.toolLog).toEqual(["Reading src/App.kt"]);
    expect(st.usage).toEqual({ input: 3, output: 42, cacheRead: 900, cacheWrite: 10 });
    expect(st.result?.total_cost_usd).toBe(0.01);
    expect(st.exit?.code).toBe(0);
    expect(texts.at(-1)).toBe("Let me look.\n\nDone.");
  });
});

describe("planCcTurn MCP", () => {
  const base = { system: "S", model: "m", effort: "low" as const, webSearch: false, history: [m("user", "hi")], projectFiles: [] };
  it("adds no MCP config when no servers are enabled", () => {
    const p = planCcTurn(base);
    expect(p.args).not.toContain("--mcp-config");
    expect(p.args).toContain("--strict-mcp-config");
    expect(p.files.some((f) => f.name === "__mcp.json")).toBe(false);
  });
  it("writes stdio and http servers to __mcp.json and allows their tools", () => {
    const p = planCcTurn({
      ...base,
      webSearch: true,
      mcp: [
        { id: "1", name: "mobile mcp", url: "", transport: "stdio", command: "npx", args: ["-y", "@mobilenext/mobile-mcp@latest"], env: { A: "1" } },
        { id: "2", name: "context7", url: "https://mcp.context7.com/mcp", token: "k", tokenHeader: "CONTEXT7_API_KEY" },
        { id: "3", name: "gh", url: "https://x/mcp", token: "t" },
        { id: "4", name: "broken", url: "", transport: "stdio", command: " " },
      ],
    });
    const i = p.args.indexOf("--mcp-config");
    expect(p.args[i + 1]).toBe("{{ATTACH_DIR}}/__mcp.json");
    expect(p.args).toContain("--strict-mcp-config");
    expect(p.args[p.args.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch,mcp__mobile_mcp,mcp__context7,mcp__gh");
    const cfg = JSON.parse(atob(p.files.find((f) => f.name === "__mcp.json")!.data));
    expect(cfg).toEqual({
      mcpServers: {
        mobile_mcp: { type: "stdio", command: "npx", args: ["-y", "@mobilenext/mobile-mcp@latest"], env: { A: "1" } },
        context7: { type: "http", url: "https://mcp.context7.com/mcp", headers: { CONTEXT7_API_KEY: "k" } },
        gh: { type: "http", url: "https://x/mcp", headers: { Authorization: "Bearer t" } },
      },
    });
  });
});

describe("saved Claude Code sessions", () => {
  const msg = (id: string, role: "user" | "assistant", text: string) => ({ id, chatId: "c1", role, text, createdAt: 0 });
  const base = { system: "s", projectFiles: [], model: "claude-opus-5-5", effort: "high" as const, webSearch: false };
  const h = [msg("1", "user", "hi"), msg("2", "assistant", "hello"), msg("3", "user", "next")];

  it("starts a saved session with the full transcript on the first turn", () => {
    const p = planCcTurn({ ...base, history: h, persist: { chatId: "c1" } });
    expect(p.args).not.toContain("--no-session-persistence");
    expect(p.args).not.toContain("--resume");
    expect(p.cwd).toBe("~/.claude-desk/chats/c1");
    expect(p.prompt).toContain("<conversation_so_far>");
  });
  it("resumes with only the new message when the session is in sync", () => {
    const p = planCcTurn({ ...base, history: h, persist: { chatId: "c1", resume: { sessionId: "S", synced: 2, cwd: "~/.claude-desk/chats/c1" } } });
    expect(p.args.join(" ")).toContain("--resume S");
    expect(p.prompt).not.toContain("<conversation_so_far>");
    expect(p.prompt.startsWith("next")).toBe(true);
    expect(p.resumed).toBe(true);
  });
  it("starts over after an edit or regenerate changed the history", () => {
    const p = planCcTurn({ ...base, history: h, persist: { chatId: "c1", resume: { sessionId: "S", synced: 4, cwd: "~/.claude-desk/chats/c1" } } });
    expect(p.args).not.toContain("--resume");
    expect(p.prompt).toContain("<conversation_so_far>");
  });
  it("keeps one-off calls out of the session list", () => {
    expect(planCcTurn({ ...base, history: h }).args).toContain("--no-session-persistence");
  });
});

import { liveHistory, contextSize } from "../src/lib/actions";
describe("seamless hand-off", () => {
  const msg = (id: string, role: "user" | "assistant", usage?: number): Message => ({ id, chatId: "c", role, text: id, createdAt: 0, ...(usage ? { usage: { input: usage, output: 0, cacheRead: 0, cacheWrite: 0 } } : {}) });
  const all = [msg("u1", "user"), msg("a1", "assistant", 150_000), msg("u2", "user"), msg("a2", "assistant", 3_000)];
  it("sends only messages after the floor", () => {
    expect(liveHistory(all, { afterMessageId: "a1", brief: "b", at: 0 }).map((m) => m.id)).toEqual(["u2", "a2"]);
    expect(liveHistory(all, { afterMessageId: "gone", brief: "b", at: 0 })).toHaveLength(4);
    expect(liveHistory(all)).toHaveLength(4);
  });
  it("resets the context meter after a hand-off", () => {
    expect(contextSize(all.slice(0, 2), { afterMessageId: "a1", brief: "b", at: 0 })).toBe(0);
    expect(contextSize(all, { afterMessageId: "a1", brief: "b", at: 0 })).toBe(3_000);
  });
});
