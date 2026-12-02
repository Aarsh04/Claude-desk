#!/usr/bin/env node
// Claude Desk approval bridge: an MCP server with one tool, `approve`, used as Claude Code's
// --permission-prompt-tool. When a session wants to do something its project policy doesn't
// already allow, this writes a request into DESK_PENDING_DIR and waits for Claude Desk to answer
// (Allow once / Always allow for project / Deny). Rules the user chose "always allow" for are
// read from DESK_ALWAYS_FILE so later requests pass without asking again.
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const DIR = process.env.DESK_PENDING_DIR;
const ALWAYS = process.env.DESK_ALWAYS_FILE;
const WHO = process.env.DESK_SESSION_LABEL || "Claude Code";
const TIMEOUT_MS = Number(process.env.DESK_APPROVE_TIMEOUT_MS || 6 * 3600_000);

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Same rule shapes as Claude Code settings: `Tool`, `Tool(*)`, `Bash(git commit:*)`, `Bash(npm test *)`. */
export function ruleMatches(rule, tool, input) {
  const m = /^([^()]+)(?:\((.*)\))?$/.exec(rule.trim());
  if (!m || m[1] !== tool) return false;
  const spec = m[2];
  if (spec === undefined || spec === "*" || spec === "") return true;
  const subject = tool === "Bash" ? String(input?.command ?? "") : String(input?.file_path ?? input?.path ?? input?.url ?? input?.pattern ?? "");
  let prefix = spec;
  if (prefix.endsWith(":*")) prefix = prefix.slice(0, -2);
  else if (prefix.endsWith(" *") || prefix.endsWith("*")) prefix = prefix.replace(/ ?\*$/, "");
  else return subject === spec;
  // A compound command must not ride on an allowed prefix.
  if (tool === "Bash" && /[;&|`]|\$\(/.test(subject)) return false;
  return subject.startsWith(prefix);
}

function alwaysAllowed(tool, input) {
  if (!ALWAYS || !existsSync(ALWAYS)) return false;
  try {
    const rules = JSON.parse(readFileSync(ALWAYS, "utf8"));
    return Array.isArray(rules) && rules.some((r) => typeof r === "string" && ruleMatches(r, tool, input));
  } catch {
    return false;
  }
}

async function decide(tool, input) {
  if (alwaysAllowed(tool, input)) return { behavior: "allow", updatedInput: input };
  if (!DIR) return { behavior: "deny", message: "Claude Desk approval bridge is not configured." };
  mkdirSync(DIR, { recursive: true });
  const id = randomUUID();
  const req = join(DIR, `${id}.json`);
  const ans = join(DIR, `${id}.answer.json`);
  const tmp = `${req}.tmp`;
  writeFileSync(tmp, JSON.stringify({ id, tool, input, who: WHO, cwd: process.cwd(), at: Date.now() }));
  renameSync(tmp, req);
  const deadline = Date.now() + TIMEOUT_MS;
  try {
    while (Date.now() < deadline) {
      if (existsSync(ans)) {
        const a = JSON.parse(readFileSync(ans, "utf8"));
        return a.allow
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: a.message || "The user said no. Don't retry this; find another way or ask the planner." };
      }
      if (!existsSync(req)) return { behavior: "deny", message: "The approval request was withdrawn." };
      await sleep(700);
    }
    return { behavior: "deny", message: "Nobody answered the approval request in time." };
  } finally {
    for (const f of [req, ans]) try { unlinkSync(f); } catch {}
  }
}

const TOOL = {
  name: "approve",
  description: "Asks the user in Claude Desk whether a tool call outside the project policy may run.",
  inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] },
};

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize")
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk", version: "1.0.0" } } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
  if (method === "tools/call") {
    const a = params?.arguments ?? {};
    const out = await decide(a.tool_name, a.input ?? {});
    return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
  }
  if (id !== undefined && method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line)).catch((e) => process.stderr.write(String(e) + "\n"));
      } catch {}
    }
  });
}
