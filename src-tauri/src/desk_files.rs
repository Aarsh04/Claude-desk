//! Files under ~/.claude-desk that the orchestra uses: per-project policy settings, the approval
//! bridge's pending requests, and the helper scripts. Paths from the webview are relative to that
//! folder and may not climb out of it.

use std::fs;
use std::path::{Component, Path, PathBuf};

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

pub(crate) fn desk_root() -> PathBuf {
    home().join(".claude-desk")
}

fn resolve(rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("Refusing path outside ~/.claude-desk: {rel}"));
    }
    Ok(desk_root().join(p))
}

/// Absolute path of ~/.claude-desk (created if missing).
#[tauri::command]
pub fn desk_home() -> Result<String, String> {
    let r = desk_root();
    fs::create_dir_all(&r).map_err(|e| e.to_string())?;
    Ok(r.to_string_lossy().to_string())
}

#[tauri::command]
pub fn desk_write(rel: String, content: String) -> Result<String, String> {
    let p = resolve(&rel)?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("desk-tmp");
    fs::write(&tmp, content).map_err(|e| format!("Could not write {rel}: {e}"))?;
    fs::rename(&tmp, &p).map_err(|e| format!("Could not write {rel}: {e}"))?;
    Ok(p.to_string_lossy().to_string())
}

#[derive(serde::Serialize)]
pub struct DeskFile {
    name: String,
    content: String,
}

/// `.json` files directly in a folder (not answers or temp files), oldest name first.
#[tauri::command]
pub fn desk_read_dir(rel: String) -> Result<Vec<DeskFile>, String> {
    let dir = resolve(&rel)?;
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(vec![]) };
    let mut out: Vec<DeskFile> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") || name.ends_with(".answer.json") {
                return None;
            }
            let content = fs::read_to_string(e.path()).ok()?;
            Some(DeskFile { name, content })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

#[tauri::command]
pub fn desk_remove(rel: String) -> Result<(), String> {
    let p = resolve(&rel)?;
    match fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The `node` binary Claude Code should use to run the bridge and guard scripts.
#[tauri::command]
pub fn find_node() -> Option<String> {
    let path = crate::cc_run::augmented_path();
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| p.is_file()).map(|p| p.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_escapes() {
        assert!(resolve("../x").is_err());
        assert!(resolve("/etc/passwd").is_err());
        assert!(resolve("a/../../b").is_err());
        assert!(resolve("orchestra/p1/settings.json").is_ok());
    }
}
