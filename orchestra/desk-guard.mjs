#!/usr/bin/env node
// Claude Desk hard-deny guard: a PreToolUse hook. It blocks, whatever the permission mode or
// any approval says: force pushes, pushes to main/master, rm -rf outside the repo, and reading
// or printing production secrets. Exit code 2 blocks the call and tells Claude why.
import { readFileSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";

const SECRET = /(^|[\/\s'"=])(\.env\.prod(uction)?|\.env\.live|prod(uction)?[-_.]?secrets?[\w.-]*|secrets?\/prod[\w\/.-]*|[\w.-]*\.pem|id_(rsa|ed25519)|\.aws\/credentials|\.npmrc|\.netrc|\.ssh\/[\w.-]+)(\b|$)/i;

/** Returns a reason string when the call must be blocked, or null. Pure, for tests. */
export function guard(tool, input, repo, home = homedir()) {
  if (tool === "Bash") {
    const cmd = String(input?.command ?? "");
    const parts = cmd.split(/&&|\|\||;|\n|\|/).map((x) => x.trim()).filter(Boolean);
    // Pushes wait for the user's review, so they must be their own step (commit first, then push).
    if (parts.length > 1 && parts.some((x) => /^(sudo\s+)?git\b.*\bpush\b/.test(x)))
      return "Run git push as a separate command on its own (commit first, then push), so the user can review the commits before the push.";
    for (const part of cmd.split(/&&|\|\||;|\n|\|/)) {
      const p = part.trim();
      if (/^(sudo\s+)?git\b.*\bpush\b/.test(p)) {
        if (/\s(--force(?!-with-lease)\b|-f\b|--force-with-lease\b|--mirror\b|--delete\b|-d\b)/.test(p) || /\s\+\S+/.test(p))
          return "Force pushes and remote deletes are blocked by the project policy.";
        if (/(\s|:|\/)(main|master)(\s|$)/.test(p) || /\sHEAD:(refs\/heads\/)?(main|master)\b/.test(p))
          return "Pushing to main/master is blocked by the project policy. Push a feature branch and open a PR.";
        if (/^(sudo\s+)?git\b.*\bpush\s*$/.test(p) || /\bpush\s+(origin|upstream)\s*$/.test(p))
          return "Name the feature branch explicitly when pushing (git push origin <branch>); a bare push could hit main.";
      }
      const rm = /^(sudo\s+)?rm\s+(.*)$/.exec(p);
      if (rm && /(^|\s)-\w*[rR]|--recursive/.test(rm[2])) {
        const targets = rm[2].split(/\s+/).filter((a) => a && !a.startsWith("-"));
        for (const t of targets) {
          const raw = t.replace(/^["']|["']$/g, "");
          if (/^[~$]/.test(raw) || raw === "*" || raw === "/" ) return `rm -r on ${raw} is blocked by the project policy.`;
          const abs = isAbsolute(raw) ? resolve(raw) : resolve(repo, raw);
          if (!(abs + "/").startsWith(resolve(repo) + "/") || abs === resolve(repo)) return `rm -r outside the repo (${raw}) is blocked by the project policy.`;
        }
      }
    }
    if (SECRET.test(cmd) && /\b(cat|less|more|head|tail|cp|scp|curl|base64|xxd|strings|grep|sed|awk|open|echo|printenv)\b/.test(cmd))
      return "Reading production secrets is blocked by the project policy.";
    return null;
  }
  if (["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const f = String(input?.file_path ?? input?.notebook_path ?? "");
    if (SECRET.test(f)) return "Production secrets are off limits by the project policy.";
    if (tool !== "Read" && f && isAbsolute(f) && !(resolve(f) + "/").startsWith(resolve(repo) + "/") && !resolve(f).startsWith("/tmp/") && !resolve(f).startsWith(resolve(home, ".claude-desk") + "/"))
      return `Writing outside the repo (${f}) is blocked by the project policy.`;
  }
  return null;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  let data = "";
  try {
    data = readFileSync(0, "utf8");
  } catch {}
  let ev = {};
  try {
    ev = JSON.parse(data);
  } catch {}
  const repo = process.env.DESK_REPO || process.env.CLAUDE_PROJECT_DIR || ev.cwd || process.cwd();
  const why = guard(ev.tool_name, ev.tool_input, repo);
  if (why) {
    process.stderr.write(why + "\n");
    process.exit(2);
  }
  process.exit(0);
}
