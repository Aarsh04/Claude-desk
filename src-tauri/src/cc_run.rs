//! Runs the local Claude Code CLI (`claude -p`) as the chat backend, so chats use the
//! user's Claude plan sign-in instead of an API key. Output is stream-json, forwarded
//! line by line to the frontend over a Tauri channel.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use tauri::ipc::Channel;

fn runs() -> &'static Mutex<HashMap<String, Child>> {
    static RUNS: OnceLock<Mutex<HashMap<String, Child>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

/// GUI apps on macOS don't get the shell's PATH, so add the usual install locations.
pub(crate) fn augmented_path() -> String {
    let h = home();
    let mut extra: Vec<PathBuf> = vec![
        h.join(".claude/local"),
        h.join(".local/bin"),
        h.join(".npm-global/bin"),
        h.join(".bun/bin"),
        h.join(".volta/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ];
    if let Ok(entries) = std::fs::read_dir(h.join(".nvm/versions/node")) {
        for e in entries.flatten() {
            extra.push(e.path().join("bin"));
        }
    }
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            extra.push(PathBuf::from(appdata).join("npm"));
        }
    }
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut all: Vec<PathBuf> = std::env::split_paths(&current).collect();
    for e in extra {
        if !all.contains(&e) {
            all.push(e);
        }
    }
    std::env::join_paths(all).map(|p| p.to_string_lossy().to_string()).unwrap_or_default()
}

fn find_claude(custom: Option<&str>) -> Option<PathBuf> {
    if let Some(c) = custom.filter(|c| !c.trim().is_empty()) {
        let p = PathBuf::from(c.trim());
        return p.exists().then_some(p);
    }
    let names: &[&str] = if cfg!(windows) { &["claude.cmd", "claude.exe", "claude"] } else { &["claude"] };
    for dir in std::env::split_paths(&augmented_path()) {
        for n in names {
            let p = dir.join(n);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

#[derive(Serialize)]
pub struct Detected {
    path: String,
    version: String,
}

/// Find the Claude Code CLI and report its version.
#[tauri::command]
pub fn cc_detect(custom_path: Option<String>) -> Result<Detected, String> {
    let bin = find_claude(custom_path.as_deref()).ok_or("Claude Code isn't installed, or isn't on the usual paths. Install it from claude.com/claude-code, or set its path in Settings.")?;
    let out = Command::new(&bin).arg("--version").env("PATH", augmented_path()).output().map_err(|e| e.to_string())?;
    Ok(Detected { path: bin.to_string_lossy().to_string(), version: String::from_utf8_lossy(&out.stdout).trim().to_string() })
}

#[derive(Deserialize)]
pub struct AttachFile {
    name: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOptions {
    run_id: String,
    custom_path: Option<String>,
    args: Vec<String>,
    /// Working folder (a linked folder). Defaults to a scratch folder for the run.
    cwd: Option<String>,
    /// The prompt, sent on stdin. `{{ATTACH_DIR}}` is replaced with the attachment folder.
    prompt: String,
    #[serde(default)]
    files: Vec<AttachFile>,
    /// Keep ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN from the environment. Off by default, so chats bill the Claude plan.
    #[serde(default)]
    allow_api_key_env: bool,
}

/// `~/…` → the home folder. Chat folders under ~/.claude-desk are created on demand.
fn expand_cwd(c: &str) -> PathBuf {
    let p = match c.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(c),
    };
    if p.starts_with(home().join(".claude-desk")) {
        let _ = std::fs::create_dir_all(&p);
    }
    p
}

/// Start `claude -p …` and stream its stdout lines to `on_event`. Ends with a `__exit` event.
#[tauri::command]
pub fn cc_run(opts: RunOptions, on_event: Channel<String>) -> Result<(), String> {
    let bin = find_claude(opts.custom_path.as_deref()).ok_or("Claude Code CLI not found. Set its path in Settings.")?;
    if runs().lock().unwrap_or_else(|p| p.into_inner()).contains_key(&opts.run_id) {
        // A second run with the same id would share (and delete) the first one's scratch dir.
        return Err("A run with this id is already in progress.".into());
    }
    let scratch = std::env::temp_dir().join("claude-desk").join(opts.run_id.replace(['/', '\\', '.'], "_"));
    std::fs::create_dir_all(&scratch).map_err(|e| e.to_string())?;
    for f in &opts.files {
        let name = PathBuf::from(&f.name).file_name().map(|n| n.to_owned()).ok_or("Bad file name")?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(&f.data).map_err(|e| e.to_string())?;
        std::fs::write(scratch.join(name), bytes).map_err(|e| e.to_string())?;
    }
    let mut args = opts.args.clone();
    let cwd = match &opts.cwd {
        Some(c) if !c.is_empty() => {
            if !opts.files.is_empty() {
                args.push("--add-dir".into());
                args.push(scratch.to_string_lossy().to_string());
            }
            expand_cwd(c)
        }
        _ => scratch.clone(),
    };
    let dir = scratch.to_string_lossy().to_string();
    let prompt = opts.prompt.replace("{{ATTACH_DIR}}", &dir);
    let args: Vec<String> = args.into_iter().map(|a| a.replace("{{ATTACH_DIR}}", &dir)).collect();

    let mut cmd = Command::new(&bin);
    if !opts.allow_api_key_env {
        // With these set, Claude Code bills the API key instead of the signed-in Claude plan.
        cmd.env_remove("ANTHROPIC_API_KEY").env_remove("ANTHROPIC_AUTH_TOKEN");
    }
    cmd.args(&args)
        .current_dir(&cwd)
        .env("PATH", augmented_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        // Own process group, so Stop can kill the CLI *and* the tools/subshells it spawned.
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&scratch);
            return Err(format!("Could not start Claude Code: {e}"));
        }
    };
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    let run_id = opts.run_id.clone();
    runs().lock().unwrap().insert(run_id.clone(), child);

    std::thread::spawn(move || {
        let _ = stdin.write_all(prompt.as_bytes());
        drop(stdin);
    });
    let err_handle = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if !line.trim().is_empty() && on_event.send(line).is_err() {
                break;
            }
        }
        let child = runs().lock().unwrap().remove(&run_id);
        let code = child.and_then(|mut c| c.wait().ok()).and_then(|s| s.code()).unwrap_or(-1);
        let stderr = err_handle.join().unwrap_or_default();
        let tail: String = stderr.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
        let _ = on_event.send(serde_json::json!({ "type": "__exit", "code": code, "stderr": tail }).to_string());
        let _ = std::fs::remove_dir_all(&scratch);
    });
    Ok(())
}

/// Kill the whole process tree of a run (the CLI plus the shells/tools it started).
fn kill_tree(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill").args(["-TERM", &format!("-{pid}")]).stderr(Stdio::null()).status();
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).creation_flags(0x0800_0000).status();
    }
}

/// Stop a running turn.
#[tauri::command]
pub fn cc_cancel(run_id: String) -> Result<(), String> {
    if let Some(child) = runs().lock().unwrap_or_else(|p| p.into_inner()).get_mut(&run_id) {
        kill_tree(child.id());
        // Already-exited children report an error here; that's fine.
        let _ = child.kill();
    }
    Ok(())
}
