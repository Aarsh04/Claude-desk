import { useEffect, useRef, useState } from "react";
import { checkForUpdates, installAndRelaunch, runUpdate, useUpdates } from "../lib/updates";
import { useSettings } from "../lib/settings";
import { isTauri } from "../lib/claude";

/** Settings → Updates: check, pull + build with live progress, then relaunch into the new build. */
export function UpdatePanel() {
  const u = useUpdates();
  const s = useSettings();
  const [repoDraft, setRepoDraft] = useState(s.sourceRepo);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (isTauri() && !u.checkedAt && !u.checking) void checkForUpdates();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [u.log.length]);

  if (!isTauri()) return null;
  const st = u.status;
  return (
    <>
      <label className="field-label">Updates</label>
      <div className="row-btns">
        <input
          className="text-input grow"
          value={repoDraft}
          placeholder="~/claude-desk"
          title="The folder Claude Desk was built from"
          onChange={(e) => setRepoDraft(e.target.value)}
          onBlur={() => s.update({ sourceRepo: repoDraft.trim() })}
        />
        <button className="btn" onClick={() => checkForUpdates()} disabled={u.checking || u.running}>
          {u.checking ? "Checking…" : "Check"}
        </button>
      </div>
      <div className="muted small">
        {st
          ? st.behind
            ? `${st.behind} new commit${st.behind === 1 ? "" : "s"} on ${st.branch}.`
            : `Up to date with ${st.branch}${u.checkedAt ? ` (checked ${new Date(u.checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})` : ""}.`
          : "Builds from your source folder, then swaps the app and relaunches."}
        {st?.dirty && " The source folder has local changes; the pull may stop if they clash."}
      </div>
      {st && st.behind > 0 && <pre className="needs-input">{st.commits.slice(0, 12).join("\n")}</pre>}

      <div className="row-btns" style={{ marginTop: 6 }}>
        {!u.ready && (
          <button className="btn primary" onClick={() => runUpdate()} disabled={u.running || (!!st && st.behind === 0 && !u.error)}>
            {u.running ? "Updating…" : "Update"}
          </button>
        )}
        {u.ready && (
          <button className="btn primary" onClick={installAndRelaunch} title="Quits Claude Desk, swaps in the new build and opens it. Running chats and workers stop.">
            Restart to finish update
          </button>
        )}
        {u.step && <span className="muted small">{u.step}</span>}
      </div>
      {u.ready && <div className="muted small">Restarting stops any reply or Project-mode worker that is running.</div>}
      {u.error && <div className="error-box" style={{ whiteSpace: "pre-wrap" }}>{u.error}</div>}
      {(u.running || u.log.length > 0) && (
        <pre ref={logRef} className="needs-input update-log">
          {u.log.slice(-60).join("\n")}
        </pre>
      )}
    </>
  );
}

/** Sidebar button: shows when an update is available or in progress. */
export function UpdateButton({ onOpen }: { onOpen: () => void }) {
  const u = useUpdates();
  if (!u.running && !u.ready && !(u.status && u.status.behind > 0)) return null;
  const label = u.ready ? "Restart to update" : u.running ? "Updating…" : "Update available";
  return (
    <button className="btn small update-btn" onClick={u.ready ? installAndRelaunch : onOpen} title={u.running ? u.step : "Open Settings → Updates"}>
      ⬆ {label}
    </button>
  );
}

/** Dev flow: always-visible bottom-left button. One press pulls, installs, builds, swaps the app and restarts. */
export function DevUpdateBar() {
  const u = useUpdates();
  const [showLog, setShowLog] = useState(false);
  if (!isTauri()) return null;
  const behind = u.status?.behind ?? 0;
  const last = u.log[u.log.length - 1];
  return (
    <div className="dev-update">
      <button
        className={`btn small dev-update-btn ${behind ? "has-update" : ""}`}
        disabled={u.running}
        onClick={() => (u.ready ? installAndRelaunch() : runUpdate({ restart: true }))}
        title="git pull, npm install, build, then restart into the new build (works even with no new commits)"
      >
        {u.running ? "⟳ Updating…" : u.ready ? "⟳ Restart now" : `⟳ Update & restart${behind ? ` (${behind} new)` : ""}`}
      </button>
      {(u.running || u.error || u.log.length > 0) && (
        <button className="link-btn small" onClick={() => setShowLog(!showLog)}>
          {showLog ? "hide log" : "log"}
        </button>
      )}
      {u.running && (
        <div className="muted small truncate" title={last}>
          {u.step}
          {last ? `: ${last}` : ""}
        </div>
      )}
      {u.error && !u.running && <div className="error-box small dev-update-err">{u.error.slice(-600)}</div>}
      {showLog && <pre className="needs-input update-log">{u.log.slice(-80).join("\n")}</pre>}
    </div>
  );
}
