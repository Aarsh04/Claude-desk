//! Reads local Claude Code transcripts (~/.claude/projects/<project>/<session>.jsonl)
//! so the app can show every session's state, context size and last message.
//! Read-only: nothing here writes to Claude Code's files.

use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const HEAD_BYTES: u64 = 96 * 1024;
const TAIL_BYTES: u64 = 512 * 1024;

#[derive(Serialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CcSession {
    pub id: String,
    pub file: String,
    pub cwd: String,
    pub git_branch: String,
    pub modified_ms: u64,
    pub first_prompt: String,
    pub summary: String,
    pub custom_title: String,
    pub last_role: String,
    pub last_text: String,
    pub last_stop_reason: String,
    /// Name of a tool the last assistant turn called that has no result yet.
    pub pending_tool: String,
    /// Short text of what the pending tool wants: the question(s) or plan for
    /// AskUserQuestion/ExitPlanMode, else a summary of the tool input.
    pub pending_input: String,
    pub context_tokens: u64,
    pub output_tokens_total: u64,
    pub model: String,
}

fn config_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(d) = std::env::var("CLAUDE_CONFIG_DIR") {
        dirs.push(PathBuf::from(d).join("projects"));
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        dirs.push(PathBuf::from(home).join(".claude").join("projects"));
    }
    dirs
}

fn read_range(path: &Path, from_end: bool, bytes: u64) -> String {
    let Ok(mut f) = File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = Vec::new();
    if from_end && len > bytes {
        let _ = f.seek(SeekFrom::Start(len - bytes));
    }
    let _ = f.take(bytes).read_to_end(&mut buf);
    let s = String::from_utf8_lossy(&buf).to_string();
    // Drop a partial first line when reading from the middle of the file.
    if from_end && len > bytes {
        s.split_once('\n').map(|(_, r)| r.to_string()).unwrap_or_default()
    } else {
        s
    }
}

/// Text of a message's content (string, or the text blocks of an array).
fn content_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn is_tool_result(content: &Value) -> bool {
    content.as_array().map(|a| a.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))).unwrap_or(false)
}

/// Short human summary of a tool call's input, for the "Needs you" inbox.
fn summarize_tool_input(name: &str, input: &Value) -> String {
    let str_of = |k: &str| input.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let text = match name {
        "AskUserQuestion" => {
            let qs = input.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
            let mut out: Vec<String> = qs
                .iter()
                .map(|q| {
                    let mut t = q.get("question").and_then(Value::as_str).unwrap_or("").to_string();
                    let opts: Vec<&str> = q
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|o| o.iter().filter_map(|x| x.get("label").and_then(Value::as_str)).collect())
                        .unwrap_or_default();
                    if !opts.is_empty() {
                        t.push_str(&format!(" [{}]", opts.join(" / ")));
                    }
                    t
                })
                .filter(|t| !t.trim().is_empty())
                .collect();
            if out.is_empty() {
                out.push(str_of("question"));
            }
            out.join("\n")
        }
        "ExitPlanMode" => str_of("plan"),
        _ => {
            let keys = ["command", "file_path", "notebook_path", "path", "url", "pattern", "query", "description", "prompt"];
            match keys.iter().map(|k| str_of(k)).find(|v| !v.trim().is_empty()) {
                Some(v) => v,
                None if input.is_null() => String::new(),
                None => input.to_string(),
            }
        }
    };
    clip(&text, 400)
}

fn clip(s: &str, n: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= n {
        t.to_string()
    } else {
        format!("{}…", t.chars().take(n).collect::<String>())
    }
}

/// Prompts Claude Code injects that aren't what the user typed.
fn is_meta_prompt(t: &str) -> bool {
    let t = t.trim_start();
    // Anything wrapped in a tag (<command-…>, <system-reminder>, injected context) wasn't typed by the user.
    t.is_empty() || t.starts_with('<') || t.starts_with("<command-") || t.starts_with("<local-command") || t.starts_with("Caveat:") || t.starts_with("<system-reminder>")
}

pub fn parse_session(path: &Path) -> Option<CcSession> {
    let meta = fs::metadata(path).ok()?;
    let mut s = CcSession {
        id: path.file_stem()?.to_string_lossy().to_string(),
        file: path.to_string_lossy().to_string(),
        modified_ms: meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64,
        ..Default::default()
    };

    for line in read_range(path, false, HEAD_BYTES).lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if s.cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                s.cwd = c.to_string();
            }
        }
        if s.first_prompt.is_empty() && v.get("type").and_then(Value::as_str) == Some("user") && v.get("isSidechain") != Some(&Value::Bool(true)) {
            if let Some(c) = v.pointer("/message/content") {
                let t = content_text(c);
                if !is_tool_result(c) && !is_meta_prompt(&t) {
                    s.first_prompt = clip(&t, 200);
                }
            }
        }
        if !s.cwd.is_empty() && !s.first_prompt.is_empty() {
            break;
        }
    }

    let mut open_tools: Vec<(String, String, String)> = Vec::new();
    for line in read_range(path, true, TAIL_BYTES).lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "summary" => {
                if let Some(t) = v.get("summary").and_then(Value::as_str) {
                    s.summary = clip(t, 160);
                }
            }
            "custom-title" => {
                if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
                    s.custom_title = clip(t, 160);
                }
            }
            "user" | "assistant" => {
                if v.get("isSidechain") == Some(&Value::Bool(true)) {
                    continue;
                }
                if let Some(b) = v.get("gitBranch").and_then(Value::as_str) {
                    s.git_branch = b.to_string();
                }
                if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                    s.cwd = c.to_string();
                }
                let Some(msg) = v.get("message") else { continue };
                let content = msg.get("content").cloned().unwrap_or(Value::Null);
                if kind == "assistant" {
                    if let Some(u) = msg.get("usage") {
                        let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                        let ctx = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens") + n("output_tokens");
                        if ctx > 0 {
                            s.context_tokens = ctx;
                        }
                        s.output_tokens_total += n("output_tokens");
                    }
                    if let Some(m) = msg.get("model").and_then(Value::as_str) {
                        if m != "<synthetic>" {
                            s.model = m.to_string();
                        }
                    }
                    if let Some(items) = content.as_array() {
                        for b in items {
                            if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                                let name = b.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                                let summary = summarize_tool_input(&name, b.get("input").unwrap_or(&Value::Null));
                                open_tools.push((b.get("id").and_then(Value::as_str).unwrap_or("").to_string(), name, summary));
                            }
                        }
                    }
                    s.last_stop_reason = msg.get("stop_reason").and_then(Value::as_str).unwrap_or("").to_string();
                } else if let Some(items) = content.as_array() {
                    for b in items {
                        if let Some(id) = b.get("tool_use_id").and_then(Value::as_str) {
                            open_tools.retain(|(t, _, _)| t != id);
                        }
                    }
                }
                let text = content_text(&content);
                if kind == "user" && (is_tool_result(&content) || is_meta_prompt(&text)) {
                    s.last_role = "tool".into();
                    continue;
                }
                s.last_role = kind.to_string();
                if !text.trim().is_empty() {
                    s.last_text = clip(&text, 400);
                }
            }
            _ => {}
        }
    }
    if let Some((_, n, i)) = open_tools.last() {
        s.pending_tool = n.clone();
        s.pending_input = i.clone();
    }
    Some(s)
}

/// All local Claude Code sessions touched within `days`, newest first.
#[tauri::command]
pub fn cc_sessions(days: Option<u64>, limit: Option<usize>) -> Result<Vec<CcSession>, String> {
    let cutoff = SystemTime::now() - Duration::from_secs(days.unwrap_or(14) * 86_400);
    let mut files: Vec<(SystemTime, PathBuf)> = Vec::new();
    for root in config_dirs() {
        let Ok(projects) = fs::read_dir(&root) else { continue };
        for p in projects.flatten() {
            let Ok(entries) = fs::read_dir(p.path()) else { continue };
            for e in entries.flatten() {
                let path = e.path();
                if path.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                    continue;
                }
                if let Ok(m) = e.metadata().and_then(|m| m.modified()) {
                    if m >= cutoff && !files.iter().any(|(_, f)| f == &path) {
                        files.push((m, path));
                    }
                }
            }
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(limit.unwrap_or(150));
    Ok(files.iter().filter_map(|(_, p)| parse_session(p)).filter(|s| !s.first_prompt.is_empty() || !s.last_text.is_empty()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_transcript() {
        let dir = std::env::temp_dir().join(format!("cc-sess-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("abc-123.jsonl");
        let lines = [
            r#"{"type":"user","cwd":"/work/app","gitBranch":"main","message":{"role":"user","content":"<command-name>/clear</command-name>"}}"#,
            r#"{"type":"user","cwd":"/work/app","gitBranch":"main","message":{"role":"user","content":"Auth: add login screen"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"On it."},{"type":"tool_use","id":"t1","name":"Edit","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":10,"cache_read_input_tokens":50000,"cache_creation_input_tokens":100,"output_tokens":40}}}"#,
            r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#,
            r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":"sub-agent noise"}}"#,
            r#"{"type":"assistant","gitBranch":"feat/login","message":{"role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"Done. Should I also add tests?"}],"stop_reason":"end_turn","usage":{"input_tokens":5,"cache_read_input_tokens":60000,"cache_creation_input_tokens":0,"output_tokens":20}}}"#,
            r#"{"type":"summary","summary":"Login screen work","leafUuid":"x"}"#,
        ];
        fs::write(&f, lines.join("\n")).unwrap();
        let s = parse_session(&f).unwrap();
        assert_eq!(s.id, "abc-123");
        assert_eq!(s.cwd, "/work/app");
        assert_eq!(s.git_branch, "feat/login");
        assert_eq!(s.first_prompt, "Auth: add login screen");
        assert_eq!(s.summary, "Login screen work");
        assert_eq!(s.last_role, "assistant");
        assert_eq!(s.last_text, "Done. Should I also add tests?");
        assert_eq!(s.last_stop_reason, "end_turn");
        assert_eq!(s.context_tokens, 60025);
        assert_eq!(s.pending_tool, "");
        assert_eq!(s.model, "claude-opus-5-5");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn captures_pending_input() {
        let q = serde_json::json!({"questions":[{"question":"Which DB?","options":[{"label":"Postgres"},{"label":"SQLite"}]}]});
        assert_eq!(summarize_tool_input("AskUserQuestion", &q), "Which DB? [Postgres / SQLite]");
        assert_eq!(summarize_tool_input("ExitPlanMode", &serde_json::json!({"plan":"1. do it"})), "1. do it");
        assert_eq!(summarize_tool_input("Bash", &serde_json::json!({"command":"rm -rf build","description":"clean"})), "rm -rf build");
        assert_eq!(summarize_tool_input("Edit", &serde_json::json!({"file_path":"/a/b.rs","old_string":"x"})), "/a/b.rs");

        let dir = std::env::temp_dir().join(format!("cc-sess-pi-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("q-1.jsonl");
        let lines = [
            r#"{"type":"user","cwd":"/w","message":{"role":"user","content":"pick a db"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t9","name":"AskUserQuestion","input":{"questions":[{"question":"Which DB?","options":[]}]}}],"stop_reason":"tool_use"}}"#,
        ];
        fs::write(&f, lines.join("\n")).unwrap();
        let s = parse_session(&f).unwrap();
        assert_eq!(s.pending_tool, "AskUserQuestion");
        assert_eq!(s.pending_input, "Which DB?");
        fs::remove_dir_all(dir).ok();
    }
}

#[cfg(test)]
mod live {
    /// `cargo test live_dump -- --ignored --nocapture` prints the sessions on this machine.
    #[test]
    #[ignore]
    fn live_dump() {
        for s in super::cc_sessions(Some(30), Some(10)).unwrap() {
            println!("{} | {} | ctx {} | last {} {:?} | stop {} | tool {} | {}", s.id, s.cwd, s.context_tokens, s.last_role, s.last_text.chars().take(60).collect::<String>(), s.last_stop_reason, s.pending_tool, s.first_prompt.chars().take(60).collect::<String>());
        }
    }
}
