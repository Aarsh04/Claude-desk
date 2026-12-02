//! In-app updates for a build-from-source install: check the source repo (default ~/claude-desk)
//! for new commits, pull + build with live progress, then swap the installed app and relaunch.

use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::ipc::Channel;

static RUNNING: AtomicBool = AtomicBool::new(false);

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

fn repo_path(repo: Option<String>) -> Result<PathBuf, String> {
    let r = repo.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "~/claude-desk".into());
    let p = match r.trim().strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(r.trim()),
    };
    if !p.join("src-tauri").join("tauri.conf.json").is_file() || !p.join(".git").exists() {
        return Err(format!("{} isn't a Claude Desk source checkout. Set the folder in Settings → Updates.", p.display()));
    }
    Ok(p)
}

fn git(repo: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env("PATH", crate::cc_run::augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[derive(Serialize)]
pub struct UpdateStatus {
    repo: String,
    branch: String,
    behind: usize,
    /// New commits, newest first (one line each).
    commits: Vec<String>,
    /// Local changes in the source folder (an update could conflict with them).
    dirty: bool,
}

#[tauri::command]
pub fn update_check(repo: Option<String>) -> Result<UpdateStatus, String> {
    let r = repo_path(repo)?;
    let branch = git(&r, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    git(&r, &["fetch", "--quiet", "origin", &branch]).map_err(|e| format!("Couldn't reach GitHub: {e}"))?;
    let range = format!("HEAD..origin/{branch}");
    let log = git(&r, &["log", "--oneline", "--no-decorate", &range])?;
    let commits: Vec<String> = log.lines().map(str::to_string).filter(|l| !l.is_empty()).collect();
    let dirty = !git(&r, &["status", "--porcelain", "--untracked-files=no"])?.is_empty();
    Ok(UpdateStatus { repo: r.to_string_lossy().to_string(), branch, behind: commits.len(), commits, dirty })
}

fn run_step(repo: &Path, label: &str, prog: &str, args: &[&str], on: &Channel<String>) -> Result<(), String> {
    let _ = on.send(serde_json::json!({ "step": label }).to_string());
    let mut child = Command::new(prog)
        .args(args)
        .current_dir(repo)
        .env("PATH", crate::cc_run::augmented_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("CI", "true")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{label}: couldn't start {prog}: {e}"))?;
    let err = child.stderr.take().unwrap();
    let on2 = on.clone();
    let t = std::thread::spawn(move || {
        let mut tail = Vec::new();
        for l in BufReader::new(err).lines().map_while(Result::ok) {
            let _ = on2.send(serde_json::json!({ "line": l }).to_string());
            tail.push(l);
            if tail.len() > 30 {
                tail.remove(0);
            }
        }
        tail
    });
    for l in BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok) {
        let _ = on.send(serde_json::json!({ "line": l }).to_string());
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let tail = t.join().unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        Err(format!("{label} failed:\n{}", tail.join("\n")))
    }
}

/// Where the fresh build lands.
fn built_app(repo: &Path) -> PathBuf {
    repo.join("src-tauri/target/release/bundle/macos/Claude Desk.app")
}

/// git pull, npm install, build. Streams `{step}` / `{line}` events, then `{done, ok, error?}`.
#[tauri::command]
pub fn update_run(repo: Option<String>, on_event: Channel<String>) -> Result<(), String> {
    let r = repo_path(repo)?;
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("An update is already running.".into());
    }
    std::thread::spawn(move || {
        let bundles: &[&str] = if cfg!(target_os = "macos") { &["run", "tauri", "build", "--", "--bundles", "app"] } else { &["run", "tauri", "build"] };
        let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
        let res = run_step(&r, "Pulling changes", "git", &["pull", "--ff-only"], &on_event)
            .and_then(|_| run_step(&r, "Installing dependencies", npm, &["install", "--no-audit", "--no-fund"], &on_event))
            .and_then(|_| run_step(&r, "Building the app (a few minutes)", npm, bundles, &on_event));
        let ready = res.is_ok() && cfg!(target_os = "macos") && built_app(&r).is_dir();
        let msg = match &res {
            Ok(()) => serde_json::json!({ "done": true, "ok": true, "canInstall": ready }),
            Err(e) => serde_json::json!({ "done": true, "ok": false, "error": e }),
        };
        let _ = on_event.send(msg.to_string());
        RUNNING.store(false, Ordering::SeqCst);
    });
    Ok(())
}

/// The installed app bundle this process runs from (…/Claude Desk.app), if any.
fn current_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let b = exe.parent()?.parent()?.parent()?.to_path_buf();
    (b.extension().and_then(|e| e.to_str()) == Some("app")).then_some(b)
}

/// macOS: once this app quits, move the old bundle to the Trash folder, copy the new build in, and open it.
#[tauri::command]
pub fn update_install(app: tauri::AppHandle, repo: Option<String>) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Automatic install is macOS only for now. The new build is in src-tauri/target/release/bundle.".into());
    }
    let r = repo_path(repo)?;
    let built = built_app(&r);
    if !built.is_dir() {
        return Err("No fresh build found. Run the update first.".into());
    }
    let target = current_bundle().unwrap_or_else(|| PathBuf::from("/Applications/Claude Desk.app"));
    if target.starts_with(&r) {
        return Err("This copy runs from the build folder itself; open the one in /Applications instead.".into());
    }
    let q = |p: &Path| format!("'{}'", p.to_string_lossy().replace('\'', "'\\''"));
    let trash = home().join(".Trash").join(format!("Claude Desk (old {}).app", std::process::id()));
    let script = format!(
        "while kill -0 {pid} 2>/dev/null; do sleep 0.3; done\n\
         if [ -e {t} ]; then mv {t} {trash} || exit 1; fi\n\
         cp -R {b} {t} && open {t}\n",
        pid = std::process::id(),
        t = q(&target),
        b = q(&built),
        trash = q(&trash),
    );
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c").arg(script).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn().map_err(|e| format!("Couldn't start the installer: {e}"))?;
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_checkouts() {
        assert!(repo_path(Some("/".into())).is_err());
        assert!(repo_path(Some(std::env::temp_dir().to_string_lossy().to_string())).is_err());
    }
}
