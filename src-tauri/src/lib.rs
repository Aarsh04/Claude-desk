mod cc_run;
mod cc_sessions;
mod fs_tools;
mod watch;
mod locks;

use std::fs;

/// Write a text file chosen by the user in the native save dialog (chat exports, backups).
#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    fs::write(&path, content).map_err(|e| format!("Could not write {path}: {e}"))
}

#[tauri::command]
fn delete_file(path: String) -> Result<(), String> {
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
            get_api_key,
            set_api_key,
            fs_tools::fs_list,
            fs_tools::fs_read,
            fs_tools::fs_search,
            fs_tools::fs_write,
            cc_sessions::cc_sessions,
            cc_run::cc_detect,
            cc_run::cc_run,
            cc_run::cc_cancel,
            watch::gh_pr_events,
            locks::locks_list,
            locks::lock_claim,
            locks::lock_release
        ])
        .run(tauri::generate_context!())
        .expect("error while running Claude Desk");
}
