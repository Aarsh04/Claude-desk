/** A Claude Code session read from ~/.claude/projects (see src-tauri/src/cc_sessions.rs). */
export interface CcSession {
  id: string;
  file: string;
  cwd: string;
  gitBranch: string;
  modifiedMs: number;
  firstPrompt: string;
  summary: string;
  customTitle: string;
  lastRole: string;
  lastText: string;
  lastStopReason: string;
  pendingTool: string;
  /** The question/plan for AskUserQuestion/ExitPlanMode, else a short summary of the pending tool's input. */
  pendingInput?: string;
  contextTokens: number;
  outputTokensTotal: number;
  model: string;
  /** claude.ai project that started the session (empty for hand-started ones). */
  projectName?: string;
  projectId?: string;
  projectThread?: string;
}

/**
 * - working: written to in the last 45s and mid-turn
 * - blocked: a tool call has no result and nothing has happened for 45s (usually a permission prompt)
 * - reply: Claude finished its turn in the last day and is waiting for you
 * - idle: everything else
 */
export type SessionState = "working" | "blocked" | "reply" | "idle";

const ACTIVE_MS = 45_000;
const DAY_MS = 86_400_000;

export function classify(s: CcSession, now: number): SessionState {
  const age = now - s.modifiedMs;
  const midTurn = s.lastRole !== "assistant" || s.lastStopReason === "tool_use" || !!s.pendingTool;
  if (age < ACTIVE_MS && midTurn) return "working";
  if (s.pendingTool && age < DAY_MS) return "blocked";
  if (s.lastRole === "assistant" && s.lastStopReason === "end_turn" && age < DAY_MS) return "reply";
  return "idle";
}

export function folderOf(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

/** "Feature: task" titles group under "Feature"; others group by folder. */
export function featureOf(title: string, cwd: string): string {
  const m = /^\s*([^:\n]{2,40}):\s+\S/.exec(title);
  return m ? m[1].trim() : folderOf(cwd);
}

const STREAM = ["-p", "--output-format", "stream-json", "--verbose"];

/**
 * One-click hand-off for a long Claude Code session:
 * 1. fork the session (the original is untouched) and ask for a brief,
 * 2. start a fresh session in the same folder seeded with that brief.
 * Returns the new session id; resume it with `claude --resume <id>`.
 */
export async function handoffSession(s: CcSession, title: string, customPath?: string, onStatus?: (t: string) => void): Promise<{ id: string; brief: string }> {
  const { ccStreamReply } = await import("./ccBackend");
  onStatus?.("Writing a hand-off brief…");
  const brief = await ccStreamReply({
    customPath,
    plan: {
      args: [...STREAM, "--resume", s.id, "--fork-session", "--no-session-persistence", "--tools", ""],
      cwd: s.cwd,
      prompt:
        "We're moving this work to a fresh session to keep the context small. Write a hand-off brief: the goal, decisions made and why, " +
        "the current state (files touched, what works, what doesn't), open questions, and the exact next step. Reply with the brief only.",
      files: [],
    },
  });
  if (!brief.text.trim()) throw new Error("The brief came back empty.");
  onStatus?.("Starting the fresh session…");
  const fresh = await ccStreamReply({
    customPath,
    plan: {
      args: [...STREAM, "--tools", ""],
      cwd: s.cwd,
      prompt:
        `Hand-off brief from the previous session "${title}":\n\n${brief.text.trim()}\n\n` +
        "Read this brief. Reply with two or three sentences on where we are and the next step, then wait for me.",
      files: [],
    },
  });
  if (!fresh.sessionId) throw new Error("Claude Code didn't report the new session id.");
  return { id: fresh.sessionId, brief: brief.text };
}

/** Display title: custom title, summary, or first prompt; hand-off sessions show the original's title. */
/** Sentences that are instructions to Claude, not the task ("Do exactly this brief…", "Do not install…"). */
const BOILERPLATE = /^(do (exactly|only)\b|do not\b|don't\b|nothing else\b|this is (a|the) brief|follow (this|the) brief|act only\b|reply\b|report back\b|you are\b|context:)/i;

/** A readable title from a first prompt that is a pasted brief. Pure. */
export function cleanPrompt(t: string): string {
  const text = t.replace(/\s+/g, " ").trim();
  // "Aarsh typed in this thread: "install on the device…"" → the quoted ask.
  const q = /(?:typed|asked|said|wrote|chose[^:]*)\s*(?:in this thread)?\s*:?\s*["“]([^"”]{8,})["”]?/i.exec(text.slice(0, 600));
  if (q) return q[1].trim();
  const sentences = text.split(/(?<=[.!?;])\s+/);
  const keep = sentences.filter((x) => !BOILERPLATE.test(x.trim()));
  return (keep.length ? keep.join(" ") : text).trim();
}

export function sessionTitle(s: CcSession): string {
  const firstLine = (t: string) => t.replace(/[*_`#>]/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const raw = s.customTitle || s.summary || (s.firstPrompt && cleanPrompt(s.firstPrompt)) || (s.lastText ? `${folderOf(s.cwd)}: ${firstLine(s.lastText).slice(0, 70)}` : "(untitled)");
  const m = /^Hand-off brief from the previous session "([^"]+)"/.exec(raw);
  return m ? `${m[1]} ↪ continued` : raw;
}

/** Tag text for the claude.ai project a session came from, or "" for hand-started sessions. */
export const projectTag = (s: Pick<CcSession, "projectName" | "projectId">) => s.projectName || (s.projectId ? "Claude project" : "");

/** Link to the project thread that started the session, when known. */
export const projectLink = (s: Pick<CcSession, "projectId" | "projectThread">) =>
  s.projectId ? `https://claude.ai/code/project/${s.projectId}${s.projectThread ? `?thread=${s.projectThread}` : ""}` : "";
