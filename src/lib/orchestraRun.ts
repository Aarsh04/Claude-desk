import { create } from "zustand";
import { db } from "./db";
import { ccStreamReply, utf8ToBase64, type CcPlan } from "./ccBackend";
import { useSettings } from "./settings";
import { useUI } from "./store";
import type { Project } from "./types";
import {
  BIN_DIR,
  bridgeMcp,
  dayKey,
  defaultOrchestra,
  orchDir,
  orchestratorPrompt,
  overBudget,
  parseContinues,
  parseSpawns,
  PERMISSION_TOOL,
  policySettings,
  startable,
  stateTemplate,
  STATE_FILE,
  stripBlocks,
  suggestRule,
  uniqueName,
  workerPrompt,
  type OrchestraConfig,
  type WorkerState,
} from "./orchestra";
import bridgeSrc from "../../orchestra/desk-approve.mjs?raw";
import guardSrc from "../../orchestra/desk-guard.mjs?raw";
import deskLockSrc from "../../scripts/desk-lock?raw";

/** A tool call outside the project policy, waiting in "Needs you". */
export interface Approval {
  id: string;
  projectId: string;
  projectName: string;
  tool: string;
  input: Record<string, unknown>;
  who: string;
  cwd: string;
  at: number;
  rule: string;
}

interface OrchState {
  workers: Record<string, WorkerState[]>;
  /** Projects whose orchestrator turn is running. */
  busy: Record<string, boolean>;
  /** Messages for an orchestrator that was busy; sent together on its next turn. */
  inbox: Record<string, string[]>;
  approvals: Approval[];
  /** API-equivalent spend per project per day: `${projectId}|${day}` → USD. */
  spend: Record<string, number>;
  status: Record<string, string>;
  /** The orchestrator session's context size after its last turn (tokens). */
  orchContext: Record<string, number>;
  set: (fn: (s: OrchState) => Partial<OrchState>) => void;
}

const KEY = "claude-desk.orchestra";
function load(): Pick<OrchState, "workers" | "spend"> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    // Anything that was running when the app closed was stopped with it.
    const workers: Record<string, WorkerState[]> = {};
    for (const [k, list] of Object.entries((v.workers ?? {}) as Record<string, WorkerState[]>))
      workers[k] = list.map((w) => (w.status === "running" ? { ...w, status: "stopped" as const, endedAt: Date.now() } : w));
    return { workers, spend: v.spend ?? {} };
  } catch {
    return { workers: {}, spend: {} };
  }
}

export const useOrchestra = create<OrchState>((set) => ({
  ...load(),
  busy: {},
  inbox: {},
  approvals: [],
  status: {},
  orchContext: {},
  set: (fn) => set(fn),
}));

useOrchestra.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ workers: s.workers, spend: s.spend }));
  } catch {
    /* ignore */
  }
});

const controllers = new Map<string, AbortController>();
const wkey = (projectId: string, name: string) => `${projectId}/${name}`;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export function spentToday(projectId: string, now = Date.now()) {
  return useOrchestra.getState().spend[`${projectId}|${dayKey(now)}`] ?? 0;
}

function addSpend(projectId: string, usd: number) {
  if (!usd) return;
  const k = `${projectId}|${dayKey(Date.now())}`;
  useOrchestra.getState().set((s) => ({ spend: { ...s.spend, [k]: (s.spend[k] ?? 0) + usd } }));
}

const setStatus = (projectId: string, text: string) => useOrchestra.getState().set((s) => ({ status: { ...s.status, [projectId]: text } }));

function patchWorker(projectId: string, name: string, patch: Partial<WorkerState>) {
  useOrchestra.getState().set((s) => ({
    workers: { ...s.workers, [projectId]: (s.workers[projectId] ?? []).map((w) => (w.name === name ? { ...w, ...patch } : w)) },
  }));
}

export async function getConfig(projectId: string): Promise<{ project: Project; cfg: OrchestraConfig } | null> {
  const project = await db.projects.get(projectId);
  if (!project?.orchestra?.enabled) return null;
  return { project, cfg: project.orchestra };
}

export async function saveConfig(projectId: string, patch: Partial<OrchestraConfig>) {
  const p = await db.projects.get(projectId);
  if (!p) return;
  const orchestra = { ...(p.orchestra ?? defaultOrchestra()), ...patch };
  await db.projects.update(projectId, { orchestra, updatedAt: Date.now() });
  if (orchestra.enabled) await writePolicyFiles({ ...p, orchestra }).catch(() => {});
}

interface Paths {
  home: string;
  node: string;
  bridge: string;
  guard: string;
  deskLock: string;
  settings: string;
  pendingDir: string;
  alwaysFile: string;
}

async function paths(projectId: string): Promise<Paths> {
  const home = await invoke<string>("desk_home");
  const node = await invoke<string | null>("find_node");
  if (!node) throw new Error("Project mode needs Node.js for its approval bridge. Install it (brew install node) and try again.");
  const dir = orchDir(projectId);
  const abs = (rel: string) => `${home}/${rel}`;
  return {
    home,
    node,
    bridge: abs(`${BIN_DIR}/desk-approve.mjs`),
    guard: abs(`${BIN_DIR}/desk-guard.mjs`),
    deskLock: abs(`${BIN_DIR}/desk-lock`),
    settings: abs(`${dir}/settings.json`),
    pendingDir: abs(`${dir}/pending`),
    alwaysFile: abs(`${dir}/always.json`),
  };
}

/** Write the helper scripts and the project's policy (settings + always-allow list). */
export async function writePolicyFiles(project: Project): Promise<Paths> {
  const cfg = project.orchestra ?? defaultOrchestra();
  const p = await paths(project.id);
  const dir = orchDir(project.id);
  await invoke("desk_write", { rel: `${BIN_DIR}/desk-approve.mjs`, content: bridgeSrc });
  await invoke("desk_write", { rel: `${BIN_DIR}/desk-guard.mjs`, content: guardSrc });
  await invoke("desk_write", { rel: `${BIN_DIR}/desk-lock`, content: deskLockSrc });
  await invoke("desk_write", { rel: `${dir}/always.json`, content: JSON.stringify(cfg.always, null, 2) });
  await invoke("desk_write", { rel: `${dir}/settings.json`, content: JSON.stringify(policySettings(cfg, p), null, 2) });
  return p;
}

const STREAM = ["-p", "--output-format", "stream-json", "--verbose"];

function basePlan(p: Paths, label: string, cfg: OrchestraConfig, extra: string[], prompt: string, cwd: string): CcPlan {
  const mcp = bridgeMcp(p, label);
  return {
    args: [
      ...STREAM,
      ...extra,
      "--settings",
      p.settings,
      "--mcp-config",
      "{{ATTACH_DIR}}/__desk_mcp.json",
      "--permission-prompt-tool",
      PERMISSION_TOOL,
      "--permission-mode",
      "acceptEdits",
      ...(cfg.model ? ["--model", cfg.model] : []),
    ],
    prompt,
    cwd,
    files: [{ name: "__desk_mcp.json", data: utf8ToBase64(JSON.stringify(mcp)) }],
  };
}

function budgetBlock(projectId: string, cfg: OrchestraConfig): string | null {
  const spent = spentToday(projectId);
  return overBudget(spent, cfg.dailyBudgetUsd)
    ? `Daily budget reached ($${spent.toFixed(2)} of $${cfg.dailyBudgetUsd!.toFixed(2)}). Raise it in the project panel to continue.`
    : null;
}

/** Relay hops (orchestrator → planner) in the last hour, to stop a runaway back-and-forth. */
const hops: Record<string, number[]> = {};
const HOP_LIMIT = 30;

async function toPlanner(project: Project, text: string, _label?: string) {
  const cfg = project.orchestra;
  if (!cfg?.plannerChatId) return;
  const msg = `[Code orchestrator]\n${text}`;
  const now = Date.now();
  hops[project.id] = (hops[project.id] ?? []).filter((t) => now - t < 3_600_000);
  if (cfg.autoRelay && hops[project.id].length < HOP_LIMIT) {
    hops[project.id].push(now);
    const { sendMessage } = await import("./actions");
    await sendMessage(cfg.plannerChatId, msg);
  } else {
    const { uid } = await import("./db");
    await db.messages.add({ id: uid(), chatId: cfg.plannerChatId, role: "user", text: msg, createdAt: now });
    if (cfg.autoRelay) useUI.getState().notify("Paused auto-relay: the planner and orchestrator went back and forth 30 times this hour.");
  }
}

/** Send a message to the project's code orchestrator (queued if it is mid-turn). */
export async function tellOrchestrator(projectId: string, message: string) {
  const st = useOrchestra.getState();
  if (st.busy[projectId]) {
    st.set((s) => ({ inbox: { ...s.inbox, [projectId]: [...(s.inbox[projectId] ?? []), message] } }));
    return;
  }
  const got = await getConfig(projectId);
  if (!got) return;
  const { project, cfg } = got;
  if (!project.folder) {
    useUI.getState().notify("Link the project to its repo folder first (project panel → Linked folder).");
    return;
  }
  const blocked = budgetBlock(projectId, cfg);
  if (blocked) {
    await toPlanner(project, blocked);
    return;
  }
  const notes = st.inbox[projectId] ?? [];
  if (notes.length) message = [...notes, message].join("\n\n---\n\n");
  st.set((s) => ({ busy: { ...s.busy, [projectId]: true }, inbox: { ...s.inbox, [projectId]: [] } }));
  setStatus(projectId, "Orchestrator is working…");
  try {
    const p = await writePolicyFiles(project);
    const first = !cfg.orchestratorSessionId;
    const prompt = first
      ? `(You're a fresh orchestrator session. If ${STATE_FILE} exists, read it first: it holds the goal, workers, findings and decisions so far. If it doesn't exist, create it from this template:)\n\n${stateTemplate(project.name)}\n\n---\n\n${message}`
      : message;
    const extra = first
      ? ["--name", `${project.name} · orchestrator`, "--append-system-prompt", orchestratorPrompt({ projectName: project.name, maxWorkers: cfg.maxWorkers, deskLock: p.deskLock })]
      : ["--resume", cfg.orchestratorSessionId!];
    const abort = new AbortController();
    controllers.set(wkey(projectId, "__orchestrator"), abort);
    const r = await ccStreamReply({
      plan: basePlan(p, `${project.name} · orchestrator`, cfg, extra, prompt, project.folder),
      customPath: useSettings.getState().claudePath,
      signal: abort.signal,
      onStatus: (s) => setStatus(projectId, `Orchestrator: ${s}`),
    });
    addSpend(projectId, r.equivalentCostUsd);
    if (r.sessionId && r.sessionId !== cfg.orchestratorSessionId) await saveConfig(projectId, { orchestratorSessionId: r.sessionId });
    void refreshOrchContext(projectId, r.sessionId);
    for (const s of parseSpawns(r.text)) queueWorker(projectId, s.name, s.task);
    for (const c of parseContinues(r.text)) continueWorker(projectId, c.name, c.message);
    const report = stripBlocks(r.text, ["desk-spawn", "desk-continue"]);
    if (report) await toPlanner(project, report);
  } catch (e) {
    await toPlanner(project, `The orchestrator turn failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    controllers.delete(wkey(projectId, "__orchestrator"));
    useOrchestra.getState().set((s) => ({ busy: { ...s.busy, [projectId]: false } }));
    setStatus(projectId, "");
  }
  pump(projectId);
  const queued = useOrchestra.getState().inbox[projectId] ?? [];
  if (queued.length) {
    useOrchestra.getState().set((s) => ({ inbox: { ...s.inbox, [projectId]: [] } }));
    await tellOrchestrator(projectId, queued.join("\n\n---\n\n"));
  }
}

export function queueWorker(projectId: string, name: string, task: string) {
  const list = useOrchestra.getState().workers[projectId] ?? [];
  const unique = uniqueName(name, list.map((w) => w.name));
  useOrchestra.getState().set((s) => ({
    workers: { ...s.workers, [projectId]: [...(s.workers[projectId] ?? []), { name: unique, task, status: "queued", costUsd: 0 }] },
  }));
  pump(projectId);
}

/** Start queued workers while there is room under the cap. */
export async function pump(projectId: string) {
  const got = await getConfig(projectId);
  if (!got) return;
  for (const w of startable(useOrchestra.getState().workers[projectId] ?? [], got.cfg.maxWorkers)) {
    patchWorker(projectId, w.name, { status: "running", startedAt: Date.now() });
    void runWorker(projectId, w.name, w.task, false);
  }
}

export function continueWorker(projectId: string, name: string, message: string) {
  const w = (useOrchestra.getState().workers[projectId] ?? []).find((x) => x.name === name);
  if (!w) return void tellOrchestrator(projectId, `[Desk] There is no worker named "${name}".`);
  if (w.status === "running" || w.status === "queued") return patchWorker(projectId, name, { followUp: [w.followUp, message].filter(Boolean).join("\n\n") });
  if (!w.sessionId) return queueWorker(projectId, name, `${w.task}\n\nFollow-up: ${message}`);
  patchWorker(projectId, name, { status: "running", startedAt: Date.now() });
  void runWorker(projectId, name, message, true);
}

async function runWorker(projectId: string, name: string, prompt: string, resume: boolean, mode: "work" | "ask" = "work") {
  const got = await getConfig(projectId);
  if (!got?.project.folder) return patchWorker(projectId, name, { status: "failed", lastText: "No linked repo folder." });
  const { project, cfg } = got;
  const repo = got.project.folder;
  const blocked = budgetBlock(projectId, cfg);
  if (blocked) {
    patchWorker(projectId, name, { status: "queued", startedAt: undefined });
    return toPlanner(project, blocked);
  }
  const w = (useOrchestra.getState().workers[projectId] ?? []).find((x) => x.name === name)!;
  const abort = new AbortController();
  controllers.set(wkey(projectId, name), abort);
  let outcome: Partial<WorkerState> = {};
  let report = "";
  try {
    const p = await writePolicyFiles(project);
    const label = `${project.name}: ${name}`;
    const cwd = resume && w.cwd ? w.cwd : repo;
    const extra = resume && w.sessionId ? ["--resume", w.sessionId] : ["-w", name, "--name", label, "--append-system-prompt", workerPrompt({ projectName: project.name, name, deskLock: p.deskLock })];
    const left = cfg.dailyBudgetUsd ? Math.max(0.5, cfg.dailyBudgetUsd - spentToday(projectId)) : 0;
    if (left) extra.push("--max-budget-usd", left.toFixed(2));
    const r = await ccStreamReply({
      plan: basePlan(p, label, cfg, extra, prompt, cwd),
      customPath: useSettings.getState().claudePath,
      signal: abort.signal,
      onStatus: (s) => patchWorker(projectId, name, { lastText: s }),
    });
    addSpend(projectId, r.equivalentCostUsd);
    report = r.text.trim();
    outcome = {
      status: "done",
      sessionId: r.sessionId,
      cwd: w.cwd ?? `${repo.replace(/\/+$/, "")}/.claude/worktrees/${name}`,
      costUsd: w.costUsd + r.equivalentCostUsd,
      lastText: report.slice(0, 400),
      ...(mode === "ask" ? {} : { report: report.slice(0, 4000) }),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    report = msg;
    outcome = { status: abort.signal.aborted ? "stopped" : "failed", lastText: msg.slice(0, 400) };
  } finally {
    controllers.delete(wkey(projectId, name));
  }
  const cur = (useOrchestra.getState().workers[projectId] ?? []).find((x) => x.name === name);
  const follow = cur?.followUp;
  const asks = cur?.asks ?? [];
  patchWorker(projectId, name, { ...outcome, endedAt: Date.now(), followUp: undefined, asks: undefined });
  pump(projectId);
  if (mode === "ask") {
    // The planner asked; the answer goes back to the planner (and the orchestrator hears about it next turn).
    await toPlanner(project, `[Worker ${name} answered]\n${report || "(no answer)"}`, `Worker ${name} answered`);
    noteForOrchestrator(projectId, `[The planner asked worker ${name}]\nQ: ${prompt.slice(0, 400)}\nA: ${report.slice(0, 800)}`);
  } else if (outcome.status !== "stopped") {
    await tellOrchestrator(projectId, `[Worker ${name} ${outcome.status}]\n${report || "(no report)"}`);
  }
  if (outcome.status !== "done") return;
  if (asks.length) return void askWorker(projectId, name, asks.join("\n\n"));
  if (follow) continueWorker(projectId, name, follow);
}

/** The planner asks a worker a question. Runs now if the worker is free, else after its current turn. */
export async function askWorker(projectId: string, name: string, question: string) {
  const w = (useOrchestra.getState().workers[projectId] ?? []).find((x) => x.name === name);
  const got = await getConfig(projectId);
  if (!got) return;
  if (!w) return toPlanner(got.project, `[Desk] There is no worker named "${name}". Workers: ${(useOrchestra.getState().workers[projectId] ?? []).map((x) => x.name).join(", ") || "none"}.`);
  if (w.status === "running" || w.status === "queued" || !w.sessionId) {
    if (!w.sessionId && w.status !== "running" && w.status !== "queued")
      return toPlanner(got.project, `[Desk] Worker ${name} never started a session, so it can't be asked. Its task: ${w.task.slice(0, 300)}`);
    return patchWorker(projectId, name, { asks: [...(w.asks ?? []), question] });
  }
  patchWorker(projectId, name, { status: "running", startedAt: Date.now() });
  void runWorker(projectId, name, `Question from the planner. Answer it from what you did and what's in your worktree; don't change any files.\n\n${question}`, true, "ask");
}

/** Live status for the planner's system prompt, so "how's it going" needs no round trip. */
export function orchestraStatus(projectId: string, now = Date.now(), changes?: Record<string, string>): string {
  const st = useOrchestra.getState();
  const ws = st.workers[projectId] ?? [];
  const mins = (t?: number) => (t ? `${Math.max(0, Math.round((now - t) / 60000))}m` : "");
  const rows = ws.map((w) =>
    [
      `- ${w.name}: ${w.status}${w.startedAt ? ` (${w.status === "running" ? "for " + mins(w.startedAt) : "ended " + mins(w.endedAt) + " ago"})` : ""}. Task: ${w.task.slice(0, 200)}`,
      w.cwd || w.sessionId ? `  Worktree: ${w.cwd ?? `.claude/worktrees/${w.name}`}` : "",
      changes?.[w.name] ? `  Changed files: ${changes[w.name]}` : "",
      w.status === "running" && w.lastText ? `  Doing now: ${w.lastText.slice(0, 200)}` : "",
      w.report ? `  Last report:\n${w.report.slice(0, 1500).replace(/^/gm, "    ")}` : "",
      w.asks?.length ? `  Your questions waiting for it: ${w.asks.length}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const notes = (st.inbox[projectId] ?? []).length;
  return [
    "<orchestra_status>",
    `Code orchestrator: ${st.busy[projectId] ? "working" : "idle"}${notes ? `, ${notes} messages queued for it` : ""}. Spent today: $${spentToday(projectId, now).toFixed(2)}.`,
    rows.length ? rows.join("\n") : "No workers yet.",
    `Pending approvals for the user: ${st.approvals.filter((a) => a.projectId === projectId).length}.`,
    "</orchestra_status>",
  ].join("\n");
}

/** orchestraStatus plus each worker's changed files (committed and uncommitted), read from its worktree. */
export async function orchestraStatusWithChanges(projectId: string): Promise<string> {
  const changes: Record<string, string> = {};
  for (const w of useOrchestra.getState().workers[projectId] ?? []) {
    if (!w.cwd) continue;
    try {
      const i = await invoke<{ branch: string; files: string[]; uncommitted: string[] }>("git_review_info", { cwd: w.cwd });
      const files = [...new Set([...i.files.map((f) => f.split("\t").pop() ?? f), ...i.uncommitted.map((f) => f.slice(3))])];
      changes[w.name] = `${files.slice(0, 25).join(", ") || "none"}${files.length > 25 ? ` (+${files.length - 25} more)` : ""} (branch ${i.branch}${i.uncommitted.length ? `, ${i.uncommitted.length} uncommitted` : ""})`;
    } catch {
      /* worktree gone or not a repo */
    }
  }
  return orchestraStatus(projectId, Date.now(), changes);
}

/** Read the orchestrator session's context size from its transcript (what Claude Code itself counts). */
async function refreshOrchContext(projectId: string, sessionId: string) {
  try {
    const all = await invoke<{ id: string; contextTokens: number }[]>("cc_sessions", { days: 2, limit: 300 });
    const s = all.find((x) => x.id === sessionId);
    if (s) useOrchestra.getState().set((st) => ({ orchContext: { ...st.orchContext, [projectId]: s.contextTokens } }));
  } catch {
    /* not critical */
  }
}

/**
 * Hand the orchestrator off to a fresh session: it first brings orchestra/state.md fully up to date,
 * then the next hand-off starts a new session that reads it. Keeps the orchestrator's context small.
 */
export async function handoffOrchestrator(projectId: string) {
  if (useOrchestra.getState().busy[projectId]) throw new Error("The orchestrator is busy. Try again when it's idle.");
  const got = await getConfig(projectId);
  if (!got?.cfg.orchestratorSessionId) return;
  await tellOrchestrator(
    projectId,
    `[Desk] You're being handed off to a fresh session to keep context small. Bring ${STATE_FILE} fully up to date now: goal, every worker (name, branch, status), findings with file:line, decisions, open questions, and what to do next. Then reply with one line saying it's done.`,
  );
  await saveConfig(projectId, { orchestratorSessionId: undefined });
  useOrchestra.getState().set((st) => ({ orchContext: { ...st.orchContext, [projectId]: 0 } }));
}

/** One turn in an orchestrator or worker session, typed by the user in Desk, under the project's policy. */
export async function directTurn(
  projectId: string,
  sessionId: string,
  cwd: string,
  prompt: string,
  cbs: { signal?: AbortSignal; onText?: (t: string) => void; onStatus?: (s: string) => void },
) {
  const got = await getConfig(projectId);
  if (!got) throw new Error("Project mode is off for this project.");
  const p = await writePolicyFiles(got.project);
  const r = await ccStreamReply({
    plan: basePlan(p, `${got.project.name} (you)`, got.cfg, ["--include-partial-messages", "--resume", sessionId], prompt, cwd),
    customPath: useSettings.getState().claudePath,
    ...cbs,
  });
  addSpend(projectId, r.equivalentCostUsd);
  return r;
}

/** A note for the orchestrator's next turn, without starting one (e.g. the user talked to a worker directly). */
export function noteForOrchestrator(projectId: string, note: string) {
  useOrchestra.getState().set((s) => ({ inbox: { ...s.inbox, [projectId]: [...(s.inbox[projectId] ?? []), note] } }));
}

/** Which project-mode session this is, if any. */
export async function orchestraSessionOwner(sessionId: string): Promise<{ projectId: string; who: string } | null> {
  for (const p of await db.projects.toArray()) {
    if (p.orchestra?.orchestratorSessionId === sessionId) return { projectId: p.id, who: "the code orchestrator" };
    const w = (useOrchestra.getState().workers[p.id] ?? []).find((x) => x.sessionId === sessionId);
    if (w) return { projectId: p.id, who: `worker ${w.name}` };
  }
  return null;
}

export function stopWorker(projectId: string, name: string) {
  const c = controllers.get(wkey(projectId, name));
  if (c) c.abort();
  else patchWorker(projectId, name, { status: "stopped", endedAt: Date.now() });
}

export function stopOrchestrator(projectId: string) {
  controllers.get(wkey(projectId, "__orchestrator"))?.abort();
}

export function clearFinished(projectId: string) {
  useOrchestra.getState().set((s) => ({
    workers: { ...s.workers, [projectId]: (s.workers[projectId] ?? []).filter((w) => w.status === "running" || w.status === "queued") },
  }));
}

/** Create (or open) the planner chat for a project and switch Project mode on. */
export async function startProjectMode(projectId: string): Promise<string> {
  const p = await db.projects.get(projectId);
  if (!p) throw new Error("Project not found");
  const cfg = p.orchestra ?? defaultOrchestra();
  if (cfg.plannerChatId && (await db.chats.get(cfg.plannerChatId))) {
    if (!cfg.enabled) await saveConfig(projectId, { enabled: true });
    return cfg.plannerChatId;
  }
  const { createChat } = await import("./actions");
  const { plannerPrompt } = await import("./orchestra");
  const chatId = await createChat({ projectId, title: `${p.name} · planner` });
  // Read-only on the repo (Read/Grep/Glob + git log/diff/show) so lookups need no hand-off.
  await db.chats.update(chatId, { folder: p.folder, allowEdits: false, orchestraRole: "planner", chatInstructions: plannerPrompt(p.name), pinned: true });
  await saveConfig(projectId, { ...cfg, enabled: true, plannerChatId: chatId });
  return chatId;
}

// ---- Approvals ("Needs you") ----

interface BridgeRequest {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  who: string;
  cwd: string;
  at: number;
}

export async function pollApprovals() {
  const projects = (await db.projects.toArray()).filter((p) => p.orchestra?.enabled);
  const found: Approval[] = [];
  for (const p of projects) {
    let files: { name: string; content: string }[] = [];
    try {
      files = await invoke("desk_read_dir", { rel: `${orchDir(p.id)}/pending` });
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const r = JSON.parse(f.content) as BridgeRequest;
        found.push({ ...r, projectId: p.id, projectName: p.name, rule: suggestRule(r.tool, r.input ?? {}) });
      } catch {
        /* half-written; next poll */
      }
    }
  }
  const prev = useOrchestra.getState().approvals;
  const same = prev.length === found.length && prev.every((a, i) => a.id === found[i].id);
  if (!same) {
    const fresh = found.filter((a) => !prev.some((x) => x.id === a.id));
    useOrchestra.getState().set(() => ({ approvals: found }));
    if (fresh.length) notifyApproval(fresh[0]);
  }
}

function notifyApproval(a: Approval) {
  if (typeof Notification === "undefined") return;
  const show = () => {
    try {
      new Notification(`${a.who} needs your OK`, { body: a.rule });
    } catch {
      /* unsupported */
    }
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") Notification.requestPermission().then((p) => p === "granted" && show()).catch(() => {});
}

export async function answerApproval(a: Approval, answer: "once" | "always" | "deny", rule?: string) {
  if (answer === "always") {
    const p = await db.projects.get(a.projectId);
    const cfg = p?.orchestra;
    const rr = (rule ?? a.rule).trim();
    if (cfg && rr && !cfg.always.includes(rr)) await saveConfig(a.projectId, { always: [...cfg.always, rr] });
  }
  const content = JSON.stringify(answer === "deny" ? { allow: false, message: "The user said no to this. Don't retry it; report back instead." } : { allow: true });
  // "Always" also clears other waiting requests that the same rule covers.
  const r = (rule ?? a.rule).trim();
  const batch = answer === "always" ? useOrchestra.getState().approvals.filter((x) => x.id === a.id || (x.projectId === a.projectId && x.rule === r)) : [a];
  for (const x of batch) await invoke("desk_write", { rel: `${orchDir(x.projectId)}/pending/${x.id}.answer.json`, content });
  const done = new Set(batch.map((x) => x.id));
  useOrchestra.getState().set((s) => ({ approvals: s.approvals.filter((x) => !done.has(x.id)) }));
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startApprovalPolling() {
  if (timer) return;
  timer = setInterval(() => void pollApprovals().catch(() => {}), 1500);
}
