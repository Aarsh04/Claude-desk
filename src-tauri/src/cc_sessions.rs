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
/// The prompt snapshot (which names the project) is near the start but can be large.
const PROJECT_SCAN_BYTES: u64 = 1024 * 1024;

fn ident_after<'a>(raw: &'a str, marker: &str) -> Option<&'a str> {
    let i = raw.find(marker)? + marker.len();
    let rest = &raw[i..];
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(rest.len());
    (end > 0).then(|| &rest[..end])
}

/// Project name, `chan_…` id and `cmsg_…` thread from a transcript's raw JSONL text.
/// Project-started sessions carry `Project: "<name>" (id: `chan_…`)` in their prompt snapshot;
/// older ones only have the project id in their wake messages. Hand-started sessions have neither.
fn project_of(raw: &str) -> (String, String, String) {
    let mut name = String::new();
    let mut id = String::new();
    for marker in ["Project: \\\"", "Project: \""] {
        if let Some(i) = raw.find(marker) {
            let rest = &raw[i + marker.len()..];
            let close = if marker.ends_with("\\\"") { "\\\"" } else { "\"" };
            if let Some(end) = rest.find(close) {
                if end <= 120 {
                    name = rest[..end].to_string();
                    let tail = &rest[end..(end + 80).min(rest.len())];
                    if let Some(c) = ident_after(tail, "(id: `") {
                        id = c.to_string();
                    }
                }
            }
            break;
        }
    }
    if id.is_empty() {
        for m in ["<project id=\\\"", "<project id=\""] {
            if let Some(c) = ident_after(raw, m) {
                if c.starts_with("chan_") {
                    id = c.to_string();
                    break;
                }
            }
        }
    }
    let thread = if id.is_empty() { String::new() } else { ident_after(raw, "thread=cmsg_").map(|t| format!("cmsg_{t}")).unwrap_or_default() };
    (name, id, thread)
}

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
    /// The claude.ai project that started this session (Remote Control from a project thread), if any.
    pub project_name: String,
    pub project_id: String,
    pub project_thread: String,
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

/// What the person actually wrote inside an injected wrapper (`<message …>text</message>` or `<note>text</note>`).
pub fn wrapped_text(t: &str) -> String {
    for tag in ["message", "note"] {
        let open = format!("<{tag}");
        let close = format!("</{tag}>");
        let mut rest = t;
        while let Some(i) = rest.find(&open) {
            let after = &rest[i + open.len()..];
            // `<messages>` etc. are other tags.
            if !after.starts_with('>') && !after.starts_with(' ') {
                rest = after;
                continue;
            }
            let Some(gt) = after.find('>') else { break };
            let body = &after[gt + 1..];
            let Some(end) = body.find(&close) else { break };
            let inner = body[..end].trim();
            if !inner.is_empty() && !inner.starts_with('<') {
                return inner.to_string();
            }
            rest = &body[end..];
        }
    }
    String::new()
}

/// Milliseconds since the epoch for an RFC 3339 UTC timestamp like `2026-12-02T18:45:01.123Z`.
fn parse_ts(t: &str) -> Option<u64> {
    let b = t.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[10] != b'T' {
        return None;
    }
    let n = |r: std::ops::Range<usize>| t.get(r)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    let mut ms = 0i64;
    let mut rest = &t[19..];
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        rest = &frac[digits.len()..];
        ms = format!("{:0<3}", &digits[..digits.len().min(3)]).parse().unwrap_or(0);
    }
    let offset_min = match rest {
        "" | "Z" | "z" => 0,
        o if o.len() == 6 && (o.starts_with('+') || o.starts_with('-')) => {
            let sign = if o.starts_with('-') { -1 } else { 1 };
            sign * (o[1..3].parse::<i64>().ok()? * 60 + o[4..6].parse::<i64>().ok()?)
        }
        _ => return None,
    };
    // Days from civil date (Howard Hinnant's algorithm).
    let (yy, m) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + h * 3600 + mi * 60 + se - offset_min * 60;
    u64::try_from(secs * 1000 + ms).ok()
}

pub fn parse_session(path: &Path) -> Option<CcSession> {
    let meta = fs::metadata(path).ok()?;
    let mut s = CcSession {
        id: path.file_stem()?.to_string_lossy().to_string(),
        file: path.to_string_lossy().to_string(),
        modified_ms: meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64,
        ..Default::default()
    };

    let (pn, pi, pt) = project_of(&read_range(path, false, PROJECT_SCAN_BYTES));
    s.project_name = pn;
    s.project_id = pi;
    s.project_thread = pt;

    let mut fallback = String::new();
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
                } else if fallback.is_empty() && !is_tool_result(c) {
                    fallback = clip(&wrapped_text(&t).replace('\n', " "), 200);
                }
            }
        }
        if !s.cwd.is_empty() && !s.first_prompt.is_empty() {
            break;
        }
    }

    if s.first_prompt.is_empty() {
        s.first_prompt = fallback;
    }

    let mut last_activity: u64 = 0;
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
            "ai-title" => {
                if let Some(t) = v.get("aiTitle").or_else(|| v.get("title")).and_then(Value::as_str) {
                    if s.custom_title.is_empty() {
                        s.summary = clip(t, 160);
                    }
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
                // Last real message time. File mtime also moves when Claude Code appends titles,
                // summaries or other metadata to an old session, which made old sessions look new.
                if let Some(ts) = v.get("timestamp").and_then(Value::as_str).and_then(parse_ts) {
                    last_activity = last_activity.max(ts);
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
    if last_activity > 0 && last_activity < s.modified_ms {
        s.modified_ms = last_activity;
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
    let cutoff_ms = cutoff.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let mut out: Vec<CcSession> = files
        .iter()
        .filter_map(|(_, p)| parse_session(p))
        .filter(|s| (!s.first_prompt.is_empty() || !s.last_text.is_empty()) && s.modified_ms >= cutoff_ms)
        .collect();
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    Ok(out)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CcTurn {
    pub role: String,
    pub text: String,
    pub tools: Vec<String>,
    pub timestamp: String,
}

/// The visible conversation of one session (last ~2 MB): what was said, plus tool calls in between.
#[tauri::command]
pub fn cc_transcript(file: String) -> Result<Vec<CcTurn>, String> {
    let path = Path::new(&file);
    // Compare real paths, so symlinked homes or config dirs (and `..`) can't fool the check either way.
    let real = std::fs::canonicalize(path).map_err(|e| format!("Can't open this session's transcript ({file}): {e}"))?;
    let ok_dir = config_dirs().iter().any(|d| real.starts_with(std::fs::canonicalize(d).unwrap_or_else(|_| d.clone())));
    if !ok_dir || real.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err(format!("Not a Claude Code transcript: {file}"));
    }
    let mut out: Vec<CcTurn> = Vec::new();
    for line in read_range(path, true, 2 * 1024 * 1024).lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        if (kind != "user" && kind != "assistant") || v.get("isSidechain") == Some(&Value::Bool(true)) {
            continue;
        }
        let content = v.pointer("/message/content").cloned().unwrap_or(Value::Null);
        let ts = v.get("timestamp").and_then(Value::as_str).unwrap_or("").to_string();
        if kind == "user" {
            if is_tool_result(&content) {
                continue;
            }
            let t = content_text(&content);
            let text = if is_meta_prompt(&t) { wrapped_text(&t) } else { t };
            if text.trim().is_empty() {
                continue;
            }
            out.push(CcTurn { role: "user".into(), text, tools: vec![], timestamp: ts });
        } else {
            let text = content_text(&content);
            let tools: Vec<String> = content
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                        .map(|b| {
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let sum = summarize_tool_input(name, b.get("input").unwrap_or(&Value::Null));
                            if sum.is_empty() { name.to_string() } else { format!("{name}: {}", clip(&sum, 120)) }
                        })
                        .collect()
                })
                .unwrap_or_default();
            // Merge consecutive assistant entries (Claude Code writes one per content block).
            if let Some(last) = out.last_mut().filter(|l| l.role == "assistant") {
                if !text.trim().is_empty() {
                    if !last.text.is_empty() {
                        last.text.push_str("\n\n");
                    }
                    last.text.push_str(&text);
                }
                last.tools.extend(tools);
                last.timestamp = ts;
                continue;
            }
            out.push(CcTurn { role: "assistant".into(), text, tools, timestamp: ts });
        }
    }
    let n = out.len();
    Ok(out.into_iter().skip(n.saturating_sub(200)).collect())
}

/// Open a terminal window in `cwd` running `claude --resume <id>`.
#[tauri::command]
pub fn cc_open_terminal(cwd: String, session_id: String, custom_path: Option<String>) -> Result<(), String> {
    if session_id.is_empty() || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Bad session id".into());
    }
    cc_terminal(cwd, vec!["--resume".into(), session_id], custom_path)
}

/// Open a terminal window in `cwd` running `claude <args…>` (each argument shell-quoted).
#[tauri::command]
pub fn cc_terminal(cwd: String, args: Vec<String>, custom_path: Option<String>) -> Result<(), String> {
    let cwd = match cwd.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join(rest).to_string_lossy().to_string(),
        None => cwd,
    };
    if !Path::new(&cwd).is_dir() {
        return Err(format!("Folder not found: {cwd}"));
    }
    if args.iter().any(|a| a.chars().any(|c| c.is_control() && c != '\n')) {
        return Err("Arguments can't contain control characters".into());
    }
    let bin = custom_path.filter(|p| !p.trim().is_empty()).unwrap_or_else(|| "claude".into());
    let sq = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let quoted: Vec<String> = args.iter().map(|a| sq(a)).collect();
    let cmd = format!("cd {} && {} {}", sq(&cwd), sq(&bin), quoted.join(" "));
    #[cfg(target_os = "macos")]
    {
        let esc = cmd.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n");
        let script = format!("tell application \"Terminal\"\n  activate\n  do script \"{esc}\"\nend tell");
        std::process::Command::new("osascript").arg("-e").arg(script).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        let wq: Vec<String> = args.iter().map(|a| format!("\"{}\"", a.replace('"', "\\\""))).collect();
        let wcmd = format!("cd /d \"{}\" && \"{}\" {}", cwd, bin, wq.join(" "));
        std::process::Command::new("cmd").args(["/c", "start", "cmd", "/k", &wcmd]).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let full = format!("{cmd}; exec $SHELL");
        for (term, flag) in [("x-terminal-emulator", "-e"), ("gnome-terminal", "--"), ("konsole", "-e"), ("xterm", "-e")] {
            if std::process::Command::new(term).arg(flag).args(["sh", "-c", &full]).spawn().is_ok() {
                return Ok(());
            }
        }
        Err("No terminal app found".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_text_finds_the_message() {
        let t = r#"<wake reason="mention"><thread><message from="human" id="x">fix the login bug</message></thread></wake>"#;
        assert_eq!(wrapped_text(t), "fix the login bug");
        assert_eq!(wrapped_text("<session-context>stuff</session-context>"), "");
    }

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

#[cfg(test)]
mod project_check {
    #[test]
    fn finds_the_project() {
        let snap = r###"{"type":"attachment","attachment":{"type":"prompt_snapshot","systemPrompt":"## Where you are\n\nProject: \"Subs Revamp\" (id: `chan_01ABC`)\nTopic: \"x\" ... https://claude.ai/code/project/chan_01ABC?thread=cmsg_01XYZ ..."}}"###;
        assert_eq!(super::project_of(snap), ("Subs Revamp".into(), "chan_01ABC".into(), "cmsg_01XYZ".into()));
        let wake = r#"{"type":"queue-operation","operation":"enqueue","content":"<wake reason=\"mention\"><project id=\"chan_01QQ\" type=\"project\">"}"#;
        assert_eq!(super::project_of(wake), (String::new(), "chan_01QQ".into(), String::new()));
        assert_eq!(super::project_of(r#"{"type":"user","message":{"content":"hello"}}"#), (String::new(), String::new(), String::new()));
    }
}

#[cfg(test)]
mod ts_check {
    #[test]
    fn parses_timestamps() {
        assert_eq!(super::parse_ts("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(super::parse_ts("2026-12-02T18:45:01.123Z"), Some(1_796_237_101_123));
        assert_eq!(super::parse_ts("2026-12-02T20:45:01+02:00"), Some(1_796_237_101_000));
        assert_eq!(super::parse_ts("nope"), None);
    }

    #[test]
    fn uses_last_message_time_not_file_mtime() {
        let d = std::env::temp_dir().join(format!("desk-ts-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("s.jsonl");
        std::fs::write(
            &f,
            [
                r#"{"type":"user","cwd":"/r","timestamp":"2026-11-20T10:00:00.000Z","message":{"role":"user","content":"hi"}}"#,
                r#"{"type":"assistant","timestamp":"2026-11-20T10:00:05.000Z","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"hello"}]}}"#,
                r#"{"type":"ai-title","aiTitle":"Greeting"}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let s = super::parse_session(&f).unwrap();
        assert_eq!(s.modified_ms, super::parse_ts("2026-11-20T10:00:05Z").unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod transcript_check {
    #[test]
    fn opens_a_real_transcript() {
        let f = std::env::var("DESK_TEST_TRANSCRIPT").unwrap_or_default();
        if f.is_empty() { return; }
        let s = super::parse_session(std::path::Path::new(&f)).unwrap();
        eprintln!("PROJECT {:?} {:?} {:?}", s.project_name, s.project_id, s.project_thread);
        let t = super::cc_transcript(f).expect("should open");
        assert!(!t.is_empty());
        assert!(super::cc_transcript("/etc/passwd".into()).is_err());
        assert!(super::cc_transcript(format!("{}/.claude/projects/../x.jsonl", std::env::var("HOME").unwrap())).is_err());
    }
}
