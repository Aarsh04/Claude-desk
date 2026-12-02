import { afterEach, describe, expect, it, vi } from "vitest";
import { streamReply, toolCalls } from "../src/lib/claude";

const sse = (events: object[]) =>
  events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

function reply(stop: string, blocks: object[], text = "") {
  return sse([
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 } } },
    ...blocks.flatMap((b, i) => [
      { type: "content_block_start", index: i, content_block: b },
      ...((b as { type: string }).type === "text" ? [{ type: "content_block_delta", index: i, delta: { type: "text_delta", text } }] : []),
      { type: "content_block_stop", index: i },
    ]),
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ]);
}

afterEach(() => vi.unstubAllGlobals());

describe("streamReply", () => {
  it("sends MCP servers with the beta, continues paused turns and totals usage", async () => {
    const bodies: any[] = [];
    const headers: Headers[] = [];
    const responses = [
      reply("pause_turn", [{ type: "mcp_tool_use", id: "t1", name: "search_issues", server_name: "github", input: {} }]),
      reply("end_turn", [{ type: "text", text: "" }], "Found 3 issues."),
    ];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      headers.push(new Headers(init.headers));
      return new Response(responses.shift(), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const statuses: string[] = [];
    const r = await streamReply({
      apiKey: "k",
      model: "claude-opus-5-5",
      effort: "high",
      webSearch: true,
      mcp: [{ name: "git hub!", url: "https://mcp.example.com", token: "tok" }],
      system: [{ type: "text", text: "s" }],
      messages: [{ role: "user", content: "issues?" }],
      onStatus: (s) => statuses.push(s),
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0].mcp_servers).toEqual([{ type: "url", name: "git_hub_", url: "https://mcp.example.com", authorization_token: "tok" }]);
    expect(bodies[0].tools).toEqual([
      { type: "web_search_20260209", name: "web_search", max_uses: 5 },
      { type: "mcp_toolset", mcp_server_name: "git_hub_" },
    ]);
    expect(headers[0].get("anthropic-beta")).toContain("mcp-client-2025-11-20");
    expect(headers[0].get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    // The paused assistant content is sent back so the server can resume.
    expect(bodies[1].messages.at(-1).role).toBe("assistant");
    expect(statuses).toContain("Using github: search_issues…");

    expect(r.text).toBe("Found 3 issues.");
    expect(r.stopReason).toBe("end_turn");
    expect(r.usage).toEqual({ input: 200, output: 40, cacheRead: 100, cacheWrite: 20 });
    expect(r.costUsd).toBeGreaterThan(0);
    expect(toolCalls(r.blocks)).toEqual(["github: search_issues"]);
  });
});

describe("local tools", () => {
  it("runs tool calls, sends all results in one message, and records the exchange", async () => {
    const bodies: any[] = [];
    const responses = [
      reply("tool_use", [
        { type: "tool_use", id: "a", name: "read_file", input: { path: "README.md" } },
        { type: "tool_use", id: "b", name: "read_file", input: {} },
      ]),
      reply("end_turn", [{ type: "text", text: "" }], "It's a README."),
    ];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(responses.shift(), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const ran: string[] = [];
    const r = await streamReply({
      apiKey: "k", model: "claude-opus-5-5", effort: "low", webSearch: false,
      system: [{ type: "text", text: "s" }],
      messages: [{ role: "user", content: "what is this repo?" }],
      local: {
        tools: [{ name: "read_file", input_schema: { type: "object", properties: {} } }],
        run: async (name, input) => (ran.push(`${name}:${input.path}`), "# Hello"),
      },
    });
    expect(ran).toEqual(["read_file:README.md"]); // invalid input never runs
    const toolMsg = bodies[1].messages.at(-1);
    expect(toolMsg.role).toBe("user");
    expect(toolMsg.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: "# Hello" },
      expect.objectContaining({ tool_use_id: "b", is_error: true }),
    ]);
    expect(r.exchange.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(toolCalls(r.blocks)).toEqual(["Reading README.md", "Reading /"]);
  });

  it("replays a stored tool exchange in order", async () => {
    const { buildMessages } = await import("../src/lib/claude");
    const exchange = [
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "read_file", input: { path: "x" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "data" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ] as any;
    const out = buildMessages([
      { id: "1", chatId: "c", role: "user", text: "go", createdAt: 1 },
      { id: "2", chatId: "c", role: "assistant", text: "done", exchange, createdAt: 2 },
      { id: "3", chatId: "c", role: "user", text: "next", createdAt: 3 },
    ]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
  });
});
