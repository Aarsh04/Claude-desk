import { useEffect, useState } from "react";
import type { Project } from "../lib/types";
import { DEFAULT_POLICY, MAX_WORKERS, defaultOrchestra, type OrchestraConfig } from "../lib/orchestra";
import {
  clearFinished,
  continueWorker,
  handoffOrchestrator,
  saveConfig,
  spentToday,
  startProjectMode,
  stopOrchestrator,
  stopWorker,
  tellOrchestrator,
  useOrchestra,
} from "../lib/orchestraRun";
import { useUI } from "../lib/store";
import { isTauri } from "../lib/claude";
import { useSettings } from "../lib/settings";

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** Rules textarea that saves on blur. */
function RulesField({ value, onSave, placeholder }: { value: string[]; onSave: (v: string[]) => void; placeholder: string }) {
  const [text, setText] = useState(value.join("\n"));
  useEffect(() => setText(value.join("\n")), [value.join("\n")]); // eslint-disable-line react-hooks/exhaustive-deps
  return <textarea className="orch-rules" value={text} placeholder={placeholder} spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={() => onSave(lines(text))} />;
}

/** Project mode: planner chat + code orchestrator + up to 5 workers, with a permission policy set once. */
export function OrchestraPanel({ project }: { project: Project }) {
  const cfg: OrchestraConfig = project.orchestra ?? defaultOrchestra();
  const on = !!project.orchestra?.enabled;
  const workers = useOrchestra((s) => s.workers[project.id]) ?? [];
  const busy = useOrchestra((s) => !!s.busy[project.id]);
  const status = useOrchestra((s) => s.status[project.id]);
  const orchCtx = useOrchestra((s) => s.orchContext?.[project.id] ?? 0);
  const spent = useOrchestra(() => spentToday(project.id));
  const backend = useSettings((s) => s.backend);
  const [showPolicy, setShowPolicy] = useState(false);
  const notify = useUI((s) => s.notify);

  const start = async () => {
    if (!isTauri()) return notify("Project mode runs Claude Code, so it works in the desktop app.");
    if (backend !== "claude-code") notify("Tip: switch Settings → Backend to Claude Code so the planner runs on your plan too.");
    try {
      const chatId = await startProjectMode(project.id);
      useUI.getState().openChat(chatId);
    } catch (e) {
      notify(String(e));
    }
  };

  if (!on)
    return (
      <div className="orch-section">
        <label className="field-label">Project mode</label>
        <div className="muted small">
          A planner chat you talk to, plus one Claude Code orchestrator in the linked repo that runs up to {MAX_WORKERS} workers. One permission policy covers all of
          them, so routine steps (commit, push a feature branch, tests) never ask again.
        </div>
        <button className="btn small" style={{ marginTop: 6 }} onClick={start} disabled={!project.folder} title={project.folder ? "" : "Link the repo folder first"}>
          Turn on Project mode
        </button>
        {!project.folder && <div className="muted small">Link the repo folder above first.</div>}
      </div>
    );

  const running = workers.filter((w) => w.status === "running").length;
  const queued = workers.filter((w) => w.status === "queued").length;

  return (
    <div className="orch-section">
      <label className="field-label">
        Project mode <span className="muted small">on</span>
      </label>
      <div className="row-btns">
        <button className="btn small primary" onClick={start}>
          Open planner
        </button>
        <button
          className="btn small"
          disabled={busy}
          onClick={() => {
            const m = prompt("Message for the code orchestrator");
            if (m?.trim()) void tellOrchestrator(project.id, m.trim());
          }}
        >
          Message orchestrator
        </button>
        {cfg.orchestratorSessionId && project.folder && (
          <button
            className="btn small"
            title="Read and talk to the code orchestrator directly"
            onClick={() =>
              useUI.getState().setScope({ kind: "cc", id: cfg.orchestratorSessionId!, file: "", cwd: project.folder!, title: `${project.name} · orchestrator`, from: "sessions" })
            }
          >
            Open orchestrator
          </button>
        )}
        {busy && (
          <button className="btn small" onClick={() => stopOrchestrator(project.id)}>
            Stop
          </button>
        )}
      </div>
      <div className="muted small" style={{ marginTop: 4 }}>
        {status || (cfg.orchestratorSessionId ? "Orchestrator idle" : "Orchestrator starts on the planner's first hand-off")} · {running}/{cfg.maxWorkers} workers running
        {queued ? `, ${queued} queued` : ""} · ${spent.toFixed(2)} today{cfg.dailyBudgetUsd ? ` of $${cfg.dailyBudgetUsd.toFixed(2)}` : ""}
      </div>

      {cfg.orchestratorSessionId && orchCtx > 0 && (
        <div className={`small ${orchCtx > 150_000 ? "warn-text" : "muted"}`} style={{ marginTop: 4 }}>
          Orchestrator context: {Math.round(orchCtx / 1000)}k tokens{orchCtx > 150_000 ? ". Getting long." : ""}{" "}
          <button
            className="link-btn small"
            disabled={busy}
            title="It writes everything to orchestra/state.md, then the next hand-off starts a fresh session that reads it"
            onClick={() => handoffOrchestrator(project.id).catch((e) => notify(String(e)))}
          >
            Hand off to a fresh session
          </button>
        </div>
      )}

      {workers.length > 0 && (
        <div className="orch-workers">
          {workers.map((w) => (
            <div key={w.name} className="orch-worker">
              <div className="row">
                <b className="truncate grow">{w.name}</b>
                <span className={`orch-badge ${w.status}`}>{w.status}</span>
                {(w.status === "running" || w.status === "queued") && (
                  <button className="link-btn" onClick={() => stopWorker(project.id, w.name)}>
                    Stop
                  </button>
                )}
                {w.sessionId && w.status !== "running" && (
                  <button
                    className="link-btn"
                    onClick={() => {
                      const m = prompt(`Follow-up for ${w.name}`);
                      if (m?.trim()) continueWorker(project.id, w.name, m.trim());
                    }}
                  >
                    Follow up
                  </button>
                )}
                {w.sessionId && w.cwd && (
                  <button
                    className="link-btn"
                    onClick={() =>
                      useUI.getState().setScope({ kind: "cc", id: w.sessionId!, file: "", cwd: w.cwd!, title: `${project.name}: ${w.name}`, from: "sessions" })
                    }
                  >
                    Open
                  </button>
                )}
              </div>
              <div className="task" title={w.task}>
                {w.lastText || w.task}
              </div>
            </div>
          ))}
          <button className="link-btn small" onClick={() => clearFinished(project.id)}>
            Clear finished
          </button>
        </div>
      )}

      <label className="field-label">Max workers at once</label>
      <select value={cfg.maxWorkers} onChange={(e) => saveConfig(project.id, { maxWorkers: Number(e.target.value) })}>
        {[1, 2, 3, 4, 5].map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>

      <label className="field-label">
        Daily budget (USD) <span className="muted small">API-equivalent cost; on a Claude plan it isn't billed, but it caps runaway work</span>
      </label>
      <input
        className="text-input"
        type="number"
        min={0}
        step={1}
        placeholder="No limit"
        defaultValue={cfg.dailyBudgetUsd ?? ""}
        onBlur={(e) => saveConfig(project.id, { dailyBudgetUsd: Number(e.target.value) > 0 ? Number(e.target.value) : undefined })}
      />

      <label className="checks-inline">
        <input type="checkbox" checked={cfg.autoRelay} onChange={(e) => saveConfig(project.id, { autoRelay: e.target.checked })} /> Relay between planner and orchestrator automatically
      </label>

      <label className="field-label">
        Permission policy{" "}
        <button className="link-btn small" onClick={() => setShowPolicy(!showPolicy)}>
          {showPolicy ? "Hide" : `Edit (${cfg.policy.allow.length + cfg.always.length} allowed, ${cfg.policy.deny.length} denied)`}
        </button>
      </label>
      <div className="muted small">
        Applies to the orchestrator and every worker. Anything not allowed shows up once in Needs you. Always blocked, whatever you allow: force pushes, pushes to
        main/master, rm -rf outside the repo, reading production secrets.
      </div>
      {showPolicy && (
        <>
          <label className="field-label">Allowed without asking (one Claude Code rule per line)</label>
          <RulesField value={cfg.policy.allow} placeholder="Bash(git commit:*)" onSave={(allow) => saveConfig(project.id, { policy: { ...cfg.policy, allow } })} />
          <label className="field-label">Always denied</label>
          <RulesField value={cfg.policy.deny} placeholder="Bash(git push --force:*)" onSave={(deny) => saveConfig(project.id, { policy: { ...cfg.policy, deny } })} />
          <div className="row-btns">
            <button className="link-btn small" onClick={() => saveConfig(project.id, { policy: { allow: [...DEFAULT_POLICY.allow], deny: [...DEFAULT_POLICY.deny] } })}>
              Reset to defaults
            </button>
          </div>
          {cfg.always.length > 0 && (
            <>
              <label className="field-label">Added from Needs you</label>
              <div className="orch-always">
                {cfg.always.map((r) => (
                  <code key={r}>
                    {r}
                    <button className="icon-btn small" title="Remove" onClick={() => saveConfig(project.id, { always: cfg.always.filter((x) => x !== r) })}>
                      ✕
                    </button>
                  </code>
                ))}
              </div>
            </>
          )}
        </>
      )}

      <div className="row-btns" style={{ marginTop: 8 }}>
        <button className="link-btn small" onClick={() => saveConfig(project.id, { enabled: false })}>
          Turn off Project mode
        </button>
        {cfg.orchestratorSessionId && (
          <button className="link-btn small" title="The next hand-off starts a fresh orchestrator session" onClick={() => saveConfig(project.id, { orchestratorSessionId: undefined })}>
            New orchestrator session
          </button>
        )}
      </div>
    </div>
  );
}
