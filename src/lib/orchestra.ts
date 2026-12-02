/**
 * Project orchestra: a planner chat (talks to you, plans, never touches code), one code
 * orchestrator (a Claude Code session in the repo) and up to 5 Claude Code workers, each in its
 * own git worktree. Every Claude Code process gets the project's permission policy, so the
 * things you allowed once never ask again; anything else becomes one approval in "Needs you".
 *
 * This file is pure (no Tauri), so it is easy to test. orchestraRun.ts does the running.
 */

export interface OrchestraPolicy {
  /** Claude Code permission rules that run without asking, e.g. `Bash(git commit:*)`. */
  allow: string[];
  /** Rules that are always refused (on top of the built-in guard). */
  deny: string[];
}

export interface OrchestraConfig {
  enabled: boolean;
  plannerChatId?: string;
  /** The code orchestrator's Claude Code session. */
  orchestratorSessionId?: string;
  maxWorkers: number;
  /** Stop starting turns once the day's API-equivalent spend passes this (USD). */
  dailyBudgetUsd?: number;
  model?: string;
  policy: OrchestraPolicy;
  /** Rules added from "Needs you" with "Always allow for project". */
  always: string[];
  /** Relay the planner's hand-offs and the orchestrator's reports without asking. */
  autoRelay: boolean;
}

export const MAX_WORKERS = 5;

/** A `git push` (not force, not main; those are blocked outright) waiting for review. */
export const isPush = (tool: string, input: Record<string, unknown>) =>
  tool === "Bash" && String(input.command ?? "").split(/&&|\|\||;|\n|\|/).some((x) => /^\s*git\s+push\b/.test(x));

export const DEFAULT_POLICY: OrchestraPolicy = {
  allow: [
    "Read",
    "Edit",
    "Write",
    "MultiEdit",
    "Glob",
    "Grep",
    "NotebookEdit",
    "TodoWrite",
    "Bash(git status:*)",
    "Bash(git diff:*)",
    "Bash(git log:*)",
    "Bash(git show:*)",
    "Bash(git add:*)",
    "Bash(git commit:*)",
    "Bash(git checkout -b:*)",
    "Bash(git switch -c:*)",
    "Bash(git switch:*)",
    "Bash(git branch:*)",
    "Bash(git fetch:*)",
    "Bash(git pull:*)",
    "Bash(git rebase:*)",
    "Bash(git stash:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr view:*)",
    "Bash(gh pr checks:*)",
    "Bash(npm test:*)",
    "Bash(npm run:*)",
    "Bash(npm install:*)",
    "Bash(npx vitest:*)",
    "Bash(npx tsc:*)",
    "Bash(pnpm test:*)",
    "Bash(yarn test:*)",
    "Bash(cargo test:*)",
    "Bash(cargo build:*)",
    "Bash(cargo check:*)",
    "Bash(pytest:*)",
    "Bash(python -m pytest:*)",
    "Bash(./gradlew:*)",
    "Bash(ls:*)",
    "Bash(cat:*)",
    "Bash(mkdir:*)",
  ],
  deny: [
    "Bash(git push --force:*)",
    "Bash(git push -f:*)",
    "Bash(git push --force-with-lease:*)",
    "Bash(git push origin main:*)",
    "Bash(git push origin master:*)",
    "Bash(git reset --hard origin/main:*)",
    "Read(./.env.production)",
    "Read(./.env.prod)",
    "Read(**/*.pem)",
  ],
};

export function defaultOrchestra(): OrchestraConfig {
  return { enabled: true, maxWorkers: MAX_WORKERS, policy: { allow: [...DEFAULT_POLICY.allow], deny: [...DEFAULT_POLICY.deny] }, always: [], autoRelay: true };
}

/** Where a project's orchestra files live, relative to ~/.claude-desk. */
export const orchDir = (projectId: string) => `orchestra/${projectId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
export const BIN_DIR = "orchestra/bin";

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Claude Code `--settings` JSON for a project: its policy plus the hard-deny guard hook. Pure. */
export function policySettings(cfg: Pick<OrchestraConfig, "policy" | "always">, paths: { node: string; guard: string; deskLock: string }) {
  const allow = [...new Set([...cfg.policy.allow, ...cfg.always, `Bash(python3 ${paths.deskLock}:*)`].map((r) => r.trim()).filter(Boolean))];
  return {
    permissions: { allow, deny: [...new Set(cfg.policy.deny.map((r) => r.trim()).filter(Boolean))], defaultMode: "acceptEdits" },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash|Read|Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: `${shq(paths.node)} ${shq(paths.guard)}`, timeout: 10 }],
        },
      ],
    },
  };
}

/** `--mcp-config` JSON that wires the approval bridge in as an MCP server named `desk`. */
export function bridgeMcp(paths: { node: string; bridge: string; pendingDir: string; alwaysFile: string }, label: string) {
  return {
    mcpServers: {
      desk: {
        type: "stdio",
        command: paths.node,
        args: [paths.bridge],
        env: { DESK_PENDING_DIR: paths.pendingDir, DESK_ALWAYS_FILE: paths.alwaysFile, DESK_SESSION_LABEL: label },
      },
    },
  };
}

export const PERMISSION_TOOL = "mcp__desk__approve";

/** Fenced blocks like ```desk-spawn … ``` in a reply, in order. */
export function extractBlocks(text: string, tag: string): string[] {
  const re = new RegExp("```" + tag + "[^\\n]*\\n([\\s\\S]*?)```", "g");
  const out: string[] = [];
  for (const m of text.matchAll(re)) out.push(m[1].trim());
  return out;
}

export const stripBlocks = (text: string, tags: string[]) =>
  tags.reduce((t, tag) => t.replace(new RegExp("```" + tag + "[^\\n]*\\n[\\s\\S]*?```", "g"), ""), text).replace(/\n{3,}/g, "\n\n").trim();

export interface SpawnRequest {
  name: string;
  task: string;
}
export interface ContinueRequest {
  name: string;
  message: string;
}

/** Worker names become git worktree and branch names, so keep them simple. */
export const workerName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "worker";

function parseJsonBlocks<T>(blocks: string[], ok: (v: Record<string, unknown>) => T | null): T[] {
  const out: T[] = [];
  for (const b of blocks) {
    try {
      const v = JSON.parse(b);
      for (const item of Array.isArray(v) ? v : [v]) {
        const r = item && typeof item === "object" ? ok(item) : null;
        if (r) out.push(r);
      }
    } catch {
      /* ignore malformed blocks; the orchestrator is told about them */
    }
  }
  return out;
}

export function parseSpawns(text: string): SpawnRequest[] {
  return parseJsonBlocks(extractBlocks(text, "desk-spawn"), (v) =>
    typeof v.name === "string" && typeof v.task === "string" && v.task.trim() ? { name: workerName(v.name), task: v.task.trim() } : null,
  );
}

export function parseContinues(text: string): ContinueRequest[] {
  return parseJsonBlocks(extractBlocks(text, "desk-continue"), (v) =>
    typeof v.name === "string" && typeof v.message === "string" && v.message.trim() ? { name: workerName(v.name), message: v.message.trim() } : null,
  );
}

/** What the planner hands to the orchestrator (```to-orchestrator``` blocks), joined. */
export const plannerHandoff = (text: string) => extractBlocks(text, "to-orchestrator").join("\n\n").trim();

export type WorkerStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface WorkerState {
  name: string;
  task: string;
  status: WorkerStatus;
  sessionId?: string;
  /** Worktree folder; resume the worker from here. */
  cwd?: string;
  startedAt?: number;
  endedAt?: number;
  costUsd: number;
  lastText?: string;
  /** Follow-up queued for a worker that is still running. */
  followUp?: string;
  /** The worker's last full report (findings with file:line), for the planner. */
  report?: string;
  /** Questions from the planner waiting for this worker to be free. */
  asks?: string[];
}

/** Workers to start now: queued ones, oldest first, up to the cap. Pure. */
export function startable(workers: WorkerState[], max: number): WorkerState[] {
  const running = workers.filter((w) => w.status === "running").length;
  const room = Math.max(0, Math.min(max, MAX_WORKERS) - running);
  return workers.filter((w) => w.status === "queued").slice(0, room);
}

/** A unique name: `fix-login`, then `fix-login-2`… when one with that name already exists. */
export function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  let i = 2;
  while (taken.includes(`${name}-${i}`)) i++;
  return `${name}-${i}`;
}

export const dayKey = (now: number) => new Date(now).toISOString().slice(0, 10);

export function overBudget(spentToday: number, budget: number | undefined): boolean {
  return !!budget && budget > 0 && spentToday >= budget;
}

/** Turn a pending request from the bridge into an "always allow" rule the user can accept. Pure. */
export function suggestRule(tool: string, input: Record<string, unknown>): string {
  if (tool === "Bash") {
    const cmd = String(input.command ?? "").trim();
    const words = cmd.split(/\s+/).filter(Boolean);
    if (!words.length || /[;&|`]|\$\(/.test(cmd)) return `Bash(${cmd})`;
    // Two words for tools with subcommands (git commit, npm run, gh pr…), one otherwise.
    const sub = ["git", "npm", "npx", "pnpm", "yarn", "cargo", "gh", "docker", "kubectl", "python", "python3", "go", "make", "adb"];
    const head = sub.includes(words[0]) && words[1] && !words[1].startsWith("-") ? words.slice(0, words[0] === "gh" && words[2] ? 3 : 2) : words.slice(0, 1);
    return `Bash(${head.join(" ")}:*)`;
  }
  if (tool.startsWith("mcp__")) return tool;
  if (tool === "WebFetch") {
    try {
      return `WebFetch(domain:${new URL(String(input.url)).hostname})`;
    } catch {
      return "WebFetch";
    }
  }
  return tool;
}

export const STATE_FILE = "orchestra/state.md";

export function stateTemplate(projectName: string): string {
  return `# ${projectName}: orchestra state

The code orchestrator keeps this file current. The planner and you can read it any time.

## Goal

(not set yet)

## Workers

| Worker | Task | Status | Branch / PR |
| --- | --- | --- | --- |

## Findings

## Decisions

## Open questions for the planner

## Log
`;
}

export function plannerPrompt(projectName: string): string {
  return `## Your role: planner for "${projectName}"

You talk with the user, plan the work, remember decisions, and keep the big picture. A code orchestrator
(a Claude Code session in the repo) runs up to ${MAX_WORKERS} Claude Code workers that change code for you.

Answer directly, without the orchestrator, whenever you can. You have read-only access to the repo
(Read, Grep, Glob, git log/diff/show/status/blame). Questions like "what's the padding on snippet A", "where is X
defined", "what changed on branch Y" or "how are the workers doing" are yours: look it up and answer in one reply.
Keep your own context small: for any lookup that means reading or searching code, use the Agent tool with the
Explore subagent and ask it for just the answer with file:line references (e.g. "padding of snippet A: 12dp,
app/ui/SnippetA.kt:48"), never whole files. Only Read a file yourself when it is short and you need it.
Live worker status is in <orchestra_status> below: each worker's worktree folder, the files it has changed
(committed and uncommitted) and its last report. Worktrees live under .claude/worktrees/<name> inside the repo,
so you can Read and Grep a worker's work in progress there, not just the main checkout. The orchestrator's
findings (with file:line) are in orchestra/state.md. You cannot edit files or run anything else.

If you can't answer confidently from the repo, the worktrees, the status and state.md, ask the worker that did the
work instead of guessing. Tell the user you're checking with it, and end your reply with:

\`\`\`ask-worker
{"name": "worker-name", "question": "Exactly what you need to know"}
\`\`\`

Its answer comes back as a message starting with "[Worker <name> answered]".

Hand work to the orchestrator only when code must change or something must run (builds, tests, emulators, pushes).
To do that, end your reply with one fenced block; the app sends it on:

\`\`\`to-orchestrator
What to do, why, acceptance criteria, and anything it must not do.
\`\`\`

Reports from the orchestrator arrive as messages starting with "[Code orchestrator]". Summarize them for the user in a
few plain sentences. You are the only one who asks the user questions: when the orchestrator or a worker needs a
decision, ask once, clearly, then pass the answer on in a to-orchestrator block.

Review before push: workers commit freely on their own branch, but every push waits for the user's review in
"Needs you" (they can un-commit the branch to see the file-by-file changes in Android Studio). Don't push around it.`;
}

export function orchestratorPrompt(o: { projectName: string; maxWorkers: number; deskLock: string }): string {
  return `## Your role: code orchestrator for "${o.projectName}"

You run in the project's repo. A planner (another Claude, who talks to the user) sends you work. You do not
write product code yourself: you split the work, start Claude Code workers, check their results, and report.

- Start a worker by putting a fenced block in your reply (the app starts it in its own git worktree):
  \`\`\`desk-spawn
  {"name": "short-kebab-name", "task": "Full instructions: goal, files, acceptance criteria, tests to run, branch name to push."}
  \`\`\`
  Several workers: several objects in a JSON array. At most ${o.maxWorkers} run at once; extra ones wait in a queue.
- Send a follow-up to an existing worker: \`\`\`desk-continue
  {"name": "short-kebab-name", "message": "..."}\`\`\`
- When a worker finishes, the app sends you its final report. Check it (git log, diffs, tests) before calling it done.
- Keep orchestra/state.md current (goal, workers, decisions, open questions, log). Under "Findings", record what
  workers learned with file:line references (e.g. "Snippet A padding is 12dp: app/ui/SnippetA.kt:48"), not just
  task status, so the planner can answer questions without a round trip. It is the only file you edit.
- Never ask the user anything directly. Put questions under "Questions for the planner" at the end of your reply.
- Workers commit freely on their own branch. Every push waits for the user's review in Claude Desk; when the
  push is approved they open the PR with gh pr create. Force pushes, pushes to main and
  rm -rf outside the repo are blocked for everyone.
- Shared devices (emulators, proxies): workers claim them with \`python3 ${o.deskLock} claim <resource> "<task>"\` and
  release with \`python3 ${o.deskLock} release <resource>\`. Tell workers to do this when their task needs one.
- Keep replies short: what you started, what finished, what is blocked, questions for the planner.`;
}

export function workerPrompt(o: { projectName: string; name: string; deskLock: string }): string {
  return `## Your role: worker "${o.name}" in project "${o.projectName}"

A code orchestrator gave you one task. You are in your own git worktree, so other workers can't clash with you.
- Work on a feature branch (create one from your task's branch name, or desk/${o.name}); commit as you go.
- When done, push with \`git push -u origin <your-branch>\`. The push waits for the user's review in Claude Desk
  (they may un-commit your branch to review it file by file, then put the commits back). If the push is denied,
  stop and report. After it goes through, open a PR with \`gh pr create\` when the task asks for one.
  Never push to main or force push; those are blocked.
- Run one simple command per Bash call (no && chains, ; or pipes). Simple commands match the project policy and run
  without asking; chains need the user's OK.
- Run the relevant tests before you finish.
- Don't ask the user questions. If you are stuck on a decision, stop and explain it in your final report.
- Shared devices (emulators, proxies): \`python3 ${o.deskLock} claim <resource> "${o.name}"\` before use (exit 1 means
  someone else has it: wait or pick another), and \`python3 ${o.deskLock} release <resource>\` when done.
- End with a short report: what changed, branch and PR, test results, anything left open, and the key findings
  with file:line references (where things are defined, values you found, causes of bugs).`;
}

export interface AskRequest {
  name: string;
  question: string;
}

/** Questions the planner wants a worker to answer (```ask-worker``` blocks). Pure. */
export function parseAsks(text: string): AskRequest[] {
  return parseJsonBlocks(extractBlocks(text, "ask-worker"), (v) =>
    typeof v.name === "string" && typeof v.question === "string" && v.question.trim() ? { name: workerName(v.name), question: v.question.trim() } : null,
  );
}
