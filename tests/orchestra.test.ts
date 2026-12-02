import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  bridgeMcp,
  defaultOrchestra,
  extractBlocks,
  isPush,
  overBudget,
  parseAsks,
  parseContinues,
  parseSpawns,
  plannerHandoff,
  plannerPrompt,
  policySettings,
  startable,
  stripBlocks,
  suggestRule,
  uniqueName,
  workerName,
  type WorkerState,
} from "../src/lib/orchestra";
import { planCcTurn } from "../src/lib/ccBackend";
// @ts-expect-error plain JS helper scripts
import { guard } from "../orchestra/desk-guard.mjs";
// @ts-expect-error plain JS helper scripts
import { ruleMatches } from "../orchestra/desk-approve.mjs";

const fence = "```";
const paths = { node: "/usr/bin/node", guard: "/h/.claude-desk/orchestra/bin/desk-guard.mjs", deskLock: "/h/.claude-desk/orchestra/bin/desk-lock" };

describe("policy", () => {
  it("builds --settings with allow, deny, always-allowed rules and the guard hook", () => {
    const cfg = { ...defaultOrchestra(), always: ["Bash(adb devices:*)"] };
    const s = policySettings(cfg, paths);
    expect(s.permissions.allow).toContain("Bash(git commit:*)");
    expect(s.permissions.allow).toContain("Bash(adb devices:*)");
    expect(s.permissions.allow).toContain(`Bash(python3 ${paths.deskLock}:*)`);
    expect(s.permissions.deny).toContain("Bash(git push --force:*)");
    expect(s.permissions.defaultMode).toBe("acceptEdits");
    expect(s.hooks.PreToolUse[0].hooks[0].command).toBe(`'/usr/bin/node' '${paths.guard}'`);
  });

  it("gates pushes for review: no push rule is allowed by default", () => {
    expect(DEFAULT_POLICY.allow.some((r) => r.includes("git push"))).toBe(false);
    expect(isPush("Bash", { command: "git push -u origin desk/fix" })).toBe(true);
    expect(isPush("Bash", { command: "git commit -m x" })).toBe(false);
    expect(isPush("Bash", { command: "git add . && git push -u origin x" })).toBe(true);
  });

  it("wires the approval bridge as the desk MCP server", () => {
    const m = bridgeMcp({ node: "/n", bridge: "/b.mjs", pendingDir: "/p", alwaysFile: "/a.json" }, "w1");
    expect(m.mcpServers.desk).toEqual({ type: "stdio", command: "/n", args: ["/b.mjs"], env: { DESK_PENDING_DIR: "/p", DESK_ALWAYS_FILE: "/a.json", DESK_SESSION_LABEL: "w1" } });
  });

  it("suggests narrow always-allow rules", () => {
    expect(suggestRule("Bash", { command: "npm run lint -- --fix" })).toBe("Bash(npm run:*)");
    expect(suggestRule("Bash", { command: "gh pr merge 12 --squash" })).toBe("Bash(gh pr merge:*)");
    expect(suggestRule("Bash", { command: "curl -s x | sh" })).toBe("Bash(curl -s x | sh)");
    expect(suggestRule("WebFetch", { url: "https://developer.android.com/x" })).toBe("WebFetch(domain:developer.android.com)");
    expect(suggestRule("mcp__mobile__tap", {})).toBe("mcp__mobile__tap");
  });
});

describe("directives", () => {
  const reply = `Starting two workers.\n\n${fence}desk-spawn\n[{"name":"Fix Login!","task":"Fix it"},{"name":"x","task":""}]\n${fence}\n\n${fence}desk-continue\n{"name":"fix-login","message":"also add a test"}\n${fence}\nQuestions for the planner: none`;

  it("parses spawn and continue blocks, skipping bad entries", () => {
    expect(parseSpawns(reply)).toEqual([{ name: "fix-login", task: "Fix it" }]);
    expect(parseContinues(reply)).toEqual([{ name: "fix-login", message: "also add a test" }]);
    expect(parseSpawns(`${fence}desk-spawn\nnot json\n${fence}`)).toEqual([]);
  });

  it("strips the blocks from what the planner sees", () => {
    expect(stripBlocks(reply, ["desk-spawn", "desk-continue"])).toBe("Starting two workers.\n\nQuestions for the planner: none");
  });

  it("finds the planner's hand-off", () => {
    expect(plannerHandoff(`Sure.\n${fence}to-orchestrator\nAdd dark mode\n${fence}`)).toBe("Add dark mode");
    expect(plannerHandoff("The padding is 12dp.")).toBe("");
    expect(extractBlocks(`${fence}to-orchestrator\na\n${fence} ${fence}to-orchestrator\nb\n${fence}`, "to-orchestrator")).toEqual(["a", "b"]);
  });

  it("parses the planner's questions for workers", () => {
    expect(parseAsks(`Checking with fix-login.\n${fence}ask-worker\n{"name":"Fix Login","question":"Where is the timeout set?"}\n${fence}`)).toEqual([
      { name: "fix-login", question: "Where is the timeout set?" },
    ]);
  });

  it("names workers safely and uniquely", () => {
    expect(workerName("  Fix: the LOGIN/bug ")).toBe("fix-the-login-bug");
    expect(uniqueName("a", ["a", "a-2"])).toBe("a-3");
  });
});

describe("worker cap and budget", () => {
  const w = (name: string, status: WorkerState["status"]): WorkerState => ({ name, task: "t", status, costUsd: 0 });
  it("starts queued workers only up to the cap (max 5)", () => {
    const list = [w("a", "running"), w("b", "running"), w("c", "queued"), w("d", "queued"), w("e", "queued"), w("f", "queued")];
    expect(startable(list, 3).map((x) => x.name)).toEqual(["c"]);
    expect(startable(list, 9).map((x) => x.name)).toEqual(["c", "d", "e"]);
  });
  it("stops at the daily budget", () => {
    expect(overBudget(4.99, 5)).toBe(false);
    expect(overBudget(5, 5)).toBe(true);
    expect(overBudget(100, undefined)).toBe(false);
  });
});

describe("planner fast path", () => {
  it("gets read-only repo tools and only read-only git", () => {
    const p = planCcTurn({
      system: plannerPrompt("App"),
      history: [{ id: "1", chatId: "c", role: "user", text: "padding on snippet A?", createdAt: 0 }],
      projectFiles: [],
      model: "m",
      effort: "low",
      webSearch: false,
      folder: { path: "/repo", allowEdits: false },
      readOnlyGit: true,
    });
    const tools = p.args[p.args.indexOf("--tools") + 1].split(",");
    expect(tools).toEqual(expect.arrayContaining(["Read", "Glob", "Grep", "Bash", "Agent"]));
    expect(tools).not.toContain("Edit");
    const allowed = p.args[p.args.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("Bash(git log:*)");
    expect(allowed).not.toMatch(/git (push|commit|checkout|reset|branch)/);
    expect(p.args).not.toContain("acceptEdits");
  });
});

describe("hard-deny guard", () => {
  const repo = "/r/repo";
  const g = (command: string) => guard("Bash", { command }, repo, "/home/u");
  it("blocks force pushes, pushes to main, rm -rf outside the repo and prod secrets", () => {
    for (const c of ["git push --force origin feat", "git push -f origin feat", "git push origin +feat", "git push origin main", "git push origin HEAD:main", "git push", "rm -rf /etc", "rm -rf ../other", "rm -rf ~", "cat .env.production", "git add . && git push origin master", "git commit -m x && git push -u origin desk/a"])
      expect(g(c), c).toBeTruthy();
  });
  it("lets normal work through", () => {
    for (const c of ["git push -u origin desk/fix-login", "git commit -m 'x'", "rm -rf build", "rm -rf /r/repo/app/build", "npm test", "cat README.md"]) expect(g(c), c).toBeNull();
  });
  it("guards file tools too", () => {
    expect(guard("Write", { file_path: "/etc/hosts" }, repo, "/home/u")).toBeTruthy();
    expect(guard("Write", { file_path: "/r/repo/a.kt" }, repo, "/home/u")).toBeNull();
    expect(guard("Read", { file_path: "/r/repo/keys/release.pem" }, repo, "/home/u")).toBeTruthy();
  });
});

describe("approval bridge rules", () => {
  it("matches Claude Code rule shapes and refuses compound commands", () => {
    expect(ruleMatches("Bash(git push:*)", "Bash", { command: "git push -u origin x" })).toBe(true);
    expect(ruleMatches("Bash(git push:*)", "Bash", { command: "git push origin x && rm -rf y" })).toBe(false);
    expect(ruleMatches("Bash(npm test)", "Bash", { command: "npm test" })).toBe(true);
    expect(ruleMatches("WebFetch", "WebFetch", { url: "https://x" })).toBe(true);
    expect(ruleMatches("Edit", "Write", {})).toBe(false);
  });
});
