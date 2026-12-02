mod cc_run;
mod cc_sessions;
mod fs_tools;
mod watch;
mod locks;
mod desk_files;
mod git_review;
mod update;

use std::fs;

/// Write a text file chosen by the user in the native save dialog (chat exports, backups).
#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    check_target(&path)?;
    fs::write(&path, content).map_err(|e| format!("Could not write {path}: {e}"))
}

/// Paths from the webview must be absolute, free of `..`, and never a directory.
fn check_target(path: &str) -> Result<(), String> {
    let p = std::path::Path::new(path);
    if path.is_empty() || !p.is_absolute() {
        return Err(format!("Refusing non-absolute path: {path}"));
    }
    if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(format!("Refusing path with '..': {path}"));
    }
    if fs::symlink_metadata(p).map(|m| m.is_dir()).unwrap_or(false) {
        return Err(format!("Refusing to touch a directory: {path}"));
    }
    Ok(())
}

/// Current text of a file, or None if it doesn't exist (used to check a file before reverting it).
#[tauri::command]
fn read_text_file(path: String) -> Result<Option<String>, String> {
    check_target(&path)?;
    match fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read {path}: {e}")),
    }
}

#[tauri::command]
fn delete_file(path: String) -> Result<(), String> {
    check_target(&path)?;
    if !fs::symlink_metadata(&path).map(|m| m.is_file() || m.file_type().is_symlink()).unwrap_or(false) {
        return Err(format!("Not a regular file: {path}"));
    }
    fs::remove_file(&path).map_err(|e| format!("Could not delete {path}: {e}"))
}

const KEYRING_SERVICE: &str = "dev.aarsh.claudedesk";
const KEYRING_USER: &str = "anthropic-api-key";

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

/// Read the API key from the OS keychain (macOS Keychain, Windows Credential Manager, Secret Service).
#[tauri::command]
fn get_api_key() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Store the API key in the OS keychain; an empty key deletes it.
#[tauri::command]
fn set_api_key(key: String) -> Result<(), String> {
    let e = entry()?;
    if key.is_empty() {
        match e.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    } else {
        e.set_password(&key).map_err(|err| err.to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            write_text_file,
            delete_file,
            read_text_file,
            get_api_key,
            set_api_key,
            fs_tools::fs_list,
            fs_tools::fs_read,
            fs_tools::fs_search,
            fs_tools::fs_write,
            cc_sessions::cc_sessions,
            cc_sessions::cc_transcript,
            cc_sessions::cc_open_terminal,
            cc_sessions::cc_terminal,
            cc_run::cc_detect,
            cc_run::cc_run,
            cc_run::cc_cancel,
            watch::gh_pr_events,
            locks::locks_list,
            locks::lock_claim,
            locks::lock_release,
            desk_files::desk_home,
            desk_files::desk_write,
            desk_files::desk_read_dir,
            desk_files::desk_remove,
            desk_files::find_node,
            git_review::git_review_info,
            git_review::git_uncommit,
            git_review::git_recommit,
            git_review::open_in_android_studio,
            update::update_check,
            update::update_run,
            update::update_install
        ])
        .run(tauri::generate_context!())
        .expect("error while running Claude Desk");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_commands_refuse_bad_paths() {
        let dir = std::env::temp_dir().join(format!("cd-lib-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().to_string();
        assert!(delete_file(d.clone()).is_err());
        assert!(dir.exists());
        assert!(write_text_file(d.clone(), "x".into()).is_err());
        assert!(delete_file("relative.txt".into()).is_err());
        assert!(write_text_file(format!("{d}/../x.txt"), "x".into()).is_err());
        let f = format!("{d}/a.txt");
        write_text_file(f.clone(), "x".into()).unwrap();
        delete_file(f.clone()).unwrap();
        assert!(!std::path::Path::new(&f).exists());
        fs::remove_dir_all(dir).ok();
    }
}
