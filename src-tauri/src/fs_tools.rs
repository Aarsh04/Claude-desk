//! File tools Claude can call on a folder the user picked. Every path is resolved
//! inside that folder; anything that escapes it (.., symlinks) is refused.

use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use walkdir::WalkDir;

const MAX_READ_BYTES: u64 = 400_000;
const MAX_LIST: usize = 500;
const MAX_HITS: usize = 200;
const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "build", "dist", ".gradle", ".idea", ".next", "__pycache__", ".venv", "Pods"];

fn resolve(root: &str, rel: &str, must_exist: bool) -> Result<PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|e| format!("Folder not found: {e}"))?;
    let rel = Path::new(rel.trim_start_matches(['/', '\\']));
    if rel.components().any(|c| matches!(c, Component::ParentDir | Component::Prefix(_))) {
        return Err("Paths must stay inside the folder (no '..').".into());
    }
    let joined = root.join(rel);
    let checked = if must_exist || fs::symlink_metadata(&joined).is_ok() {
        // Existing paths (including a symlink at the target itself) are fully resolved,
        // so writing through a symlink that points outside the folder is refused.
        fs::canonicalize(&joined).map_err(|_| format!("Not found: {}", rel.display()))?
    } else {
        // For new files, check the deepest existing ancestor is inside the root *before*
        // creating directories, so a symlinked parent can't make us mkdir outside it.
        let parent = joined.parent().ok_or("Bad path")?;
        let mut existing = parent;
        while fs::symlink_metadata(existing).is_err() {
            existing = existing.parent().ok_or("Bad path")?;
        }
        let existing_c = fs::canonicalize(existing).map_err(|e| e.to_string())?;
        if !existing_c.starts_with(&root) {
            return Err("That path points outside the folder.".into());
        }
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        fs::canonicalize(parent).map_err(|e| e.to_string())?.join(joined.file_name().ok_or("Bad path")?)
    };
    if !checked.starts_with(&root) {
        return Err("That path points outside the folder.".into());
    }
    Ok(checked)
}

fn rel_to(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn skip(entry: &walkdir::DirEntry) -> bool {
    entry.depth() > 0 && entry.file_type().is_dir() && SKIP_DIRS.contains(&entry.file_name().to_string_lossy().as_ref())
}

#[derive(Serialize)]
pub struct Listing {
    entries: Vec<String>,
    truncated: bool,
}

/// List files under a directory (recursively up to `depth`), directories end in '/'.
#[tauri::command]
pub fn fs_list(root: String, path: String, depth: Option<usize>) -> Result<Listing, String> {
    let base = resolve(&root, &path, true)?;
    let root_c = fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for e in WalkDir::new(&base).min_depth(1).max_depth(depth.unwrap_or(2).clamp(1, 6)).sort_by_file_name().into_iter().filter_entry(|e| !skip(e)) {
        let Ok(e) = e else { continue };
        if entries.len() >= MAX_LIST {
            truncated = true;
            break;
        }
        let mut s = rel_to(&root_c, e.path());
        if e.file_type().is_dir() {
            s.push('/');
        }
        entries.push(s);
    }
    Ok(Listing { entries, truncated })
}

/// Read a UTF-8 text file.
#[tauri::command]
pub fn fs_read(root: String, path: String) -> Result<String, String> {
    let p = resolve(&root, &path, true)?;
    let meta = fs::metadata(&p).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("That's a directory; use list_files.".into());
    }
    if meta.len() > MAX_READ_BYTES {
        return Err(format!("File is {} KB; too large to read whole.", meta.len() / 1024));
    }
    let bytes = fs::read(&p).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "Not a text file.".into())
}

#[derive(Serialize)]
pub struct Hit {
    path: String,
    line: usize,
    text: String,
}

/// Case-insensitive substring search across text files.
#[tauri::command]
pub fn fs_search(root: String, query: String, path: Option<String>) -> Result<Vec<Hit>, String> {
    let base = resolve(&root, path.as_deref().unwrap_or(""), true)?;
    let root_c = fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let q = query.to_lowercase();
    if q.is_empty() {
        return Err("Empty query.".into());
    }
    let mut hits = Vec::new();
    for e in WalkDir::new(&base).into_iter().filter_entry(|e| !skip(e)).flatten() {
        if !e.file_type().is_file() || e.metadata().map(|m| m.len() > MAX_READ_BYTES).unwrap_or(true) {
            continue;
        }
        let Ok(text) = fs::read_to_string(e.path()) else { continue };
        let rel = rel_to(&root_c, e.path());
        for (i, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q) {
                hits.push(Hit { path: rel.clone(), line: i + 1, text: line.trim().chars().take(200).collect() });
                if hits.len() >= MAX_HITS {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}

/// Create or overwrite a text file.
#[tauri::command]
pub fn fs_write(root: String, path: String, content: String) -> Result<usize, String> {
    let p = resolve(&root, &path, false)?;
    fs::write(&p, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(content.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_inside_root() {
        let dir = std::env::temp_dir().join(format!("cd-fs-{}", std::process::id()));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/a.txt"), "Hello World\nsecond").unwrap();
        let root = dir.to_string_lossy().to_string();

        assert_eq!(fs_read(root.clone(), "src/a.txt".into()).unwrap(), "Hello World\nsecond");
        assert!(fs_read(root.clone(), "../etc/passwd".into()).is_err());
        assert!(fs_read(root.clone(), "/etc/passwd".into()).is_err()); // treated as relative, so not found

        let hits = fs_search(root.clone(), "world".into(), None).unwrap();
        assert_eq!((hits[0].path.as_str(), hits[0].line), ("src/a.txt", 1));

        fs_write(root.clone(), "new/dir/b.md".into(), "x".into()).unwrap();
        let list = fs_list(root.clone(), "".into(), Some(3)).unwrap();
        assert!(list.entries.contains(&"new/dir/b.md".to_string()));
        assert!(list.entries.contains(&"src/".to_string()));
        assert!(fs_write(root, "../escape.txt".into(), "x".into()).is_err());
        fs::remove_dir_all(dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_escapes() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!("cd-fs-sym-{}", std::process::id()));
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "s").unwrap();
        symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
        symlink(&outside, root.join("out")).unwrap();
        let r = root.to_string_lossy().to_string();
        assert!(fs_write(r.clone(), "link.txt".into(), "pwned".into()).is_err());
        assert_eq!(fs::read_to_string(outside.join("secret.txt")).unwrap(), "s");
        assert!(fs_write(r.clone(), "out/new/x.txt".into(), "x".into()).is_err());
        assert!(!outside.join("new").exists());
        assert!(fs_read(r, "out/secret.txt".into()).is_err());
        fs::remove_dir_all(base).ok();
    }
}
