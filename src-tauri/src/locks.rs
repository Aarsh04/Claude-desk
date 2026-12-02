//! Shared resource locks (Android emulators, HTTP proxies) so parallel Claude Code
//! sessions can see who holds what. Registry: ~/.claude-desk/locks.json, shared with
//! scripts/desk-lock.

use serde::{Deserialize, Serialize};
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const KNOWN: &[&str] = &["emulator-5554", "emulator-5556", "charles:8888", "mitmproxy:8080"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lock {
    pub resource: String,
    pub holder: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub note: String,
    pub claimed_ms: u64,
    pub expires_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResourceStatus {
    pub resource: String,
    pub lock: Option<Lock>,
    pub port: Option<u16>,
    pub port_listening: Option<bool>,
    /// Some(true/false) for emulators when adb is available; None otherwise.
    pub adb_online: Option<bool>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn default_path() -> PathBuf {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap_or_default();
    PathBuf::from(home).join(".claude-desk").join("locks.json")
}

pub fn load(path: &Path) -> Vec<Lock> {
    fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub fn save(path: &Path, locks: &[Lock]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("json.tmp{}", std::process::id()));
    let body = serde_json::to_string_pretty(locks).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Exclusive cross-process lock on `<registry>.lock`, held for the life of the guard.
/// Shared with scripts/desk-lock (python fcntl.flock on the same sidecar).
pub struct RegistryGuard {
    #[cfg(unix)]
    _file: fs::File,
    #[cfg(not(unix))]
    path: PathBuf,
}

fn sidecar(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".lock");
    PathBuf::from(s)
}

#[cfg(unix)]
pub fn lock_registry(path: &Path) -> Result<RegistryGuard, String> {
    use std::os::unix::io::AsRawFd;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let file = fs::OpenOptions::new().create(true).read(true).write(true).open(sidecar(path)).map_err(|e| e.to_string())?;
    loop {
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if rc == 0 {
            break;
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::Interrupted {
            return Err(format!("lock registry: {err}"));
        }
    }
    Ok(RegistryGuard { _file: file })
}

#[cfg(not(unix))]
pub fn lock_registry(path: &Path) -> Result<RegistryGuard, String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let lp = sidecar(path);
    let start = std::time::Instant::now();
    loop {
        match fs::OpenOptions::new().write(true).create_new(true).open(&lp) {
            Ok(_) => return Ok(RegistryGuard { path: lp }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = fs::metadata(&lp).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).map_or(false, |a| a > Duration::from_secs(10));
                if stale {
                    let _ = fs::remove_file(&lp);
                } else if start.elapsed() > Duration::from_secs(15) {
                    return Err("timed out waiting for locks.json.lock".into());
                } else {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

#[cfg(not(unix))]
impl Drop for RegistryGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Locks that are still live at `now`.
pub fn active(locks: Vec<Lock>, now: u64) -> Vec<Lock> {
    locks.into_iter().filter(|l| l.expires_ms > now).collect()
}

pub fn claim_at(path: &Path, resource: &str, holder: &str, cwd: &str, note: &str, ttl_minutes: u64, now: u64) -> Result<Lock, String> {
    let resource = resource.trim();
    let holder = holder.trim();
    if resource.is_empty() || holder.is_empty() {
        return Err("resource and holder are required".into());
    }
    let _guard = lock_registry(path)?;
    let mut locks = active(load(path), now);
    if let Some(l) = locks.iter().find(|l| l.resource == resource) {
        if l.holder != holder {
            return Err(format!("{resource} is held by {} (note: {})", l.holder, l.note));
        }
    }
    locks.retain(|l| l.resource != resource);
    let lock = Lock {
        resource: resource.into(),
        holder: holder.into(),
        cwd: cwd.into(),
        note: note.into(),
        claimed_ms: now,
        expires_ms: now + ttl_minutes.max(1) * 60_000,
    };
    locks.push(lock.clone());
    save(path, &locks)?;
    Ok(lock)
}

/// Removes the lock on `resource`. When `holder` is given and differs from the current
/// holder, refuses unless `force`.
pub fn release_at(path: &Path, resource: &str, holder: Option<&str>, force: bool, now: u64) -> Result<bool, String> {
    let _guard = lock_registry(path)?;
    let locks = active(load(path), now);
    if !force {
        if let Some(l) = locks.iter().find(|l| l.resource == resource) {
            match holder.map(str::trim).filter(|h| !h.is_empty()) {
                Some(h) if h == l.holder => {}
                _ => return Err(format!("{resource} is held by {}; use force to release it anyway", l.holder)),
            }
        }
    }
    let before = locks.len();
    let kept: Vec<Lock> = locks.into_iter().filter(|l| l.resource != resource).collect();
    let removed = kept.len() != before;
    save(path, &kept)?;
    Ok(removed)
}

fn port_of(resource: &str) -> Option<u16> {
    resource.rsplit(|c| c == ':' || c == '-').next()?.parse().ok()
}

fn port_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

fn adb_devices() -> Option<String> {
    let out = Command::new("adb").arg("devices").output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[tauri::command]
pub fn locks_list() -> Vec<ResourceStatus> {
    let locks = active(load(&default_path()), now_ms());
    let mut names: Vec<String> = KNOWN.iter().map(|s| s.to_string()).collect();
    for l in &locks {
        if !names.contains(&l.resource) {
            names.push(l.resource.clone());
        }
    }
    let adb = if names.iter().any(|n| n.starts_with("emulator-")) { adb_devices() } else { None };
    names
        .into_iter()
        .map(|resource| {
            let port = port_of(&resource);
            let adb_online = if resource.starts_with("emulator-") {
                adb.as_ref().map(|out| out.lines().any(|l| l.split_whitespace().next() == Some(resource.as_str()) && l.contains("device")))
            } else {
                None
            };
            ResourceStatus {
                lock: locks.iter().find(|l| l.resource == resource).cloned(),
                port_listening: port.map(port_listening),
                port,
                adb_online,
                resource,
            }
        })
        .collect()
}

#[tauri::command]
pub fn lock_claim(resource: String, holder: String, note: Option<String>, ttl_minutes: Option<u64>, cwd: Option<String>) -> Result<Lock, String> {
    // The app's own working directory ("/" when launched from Finder) says nothing about who holds the lock.
    let cwd = cwd.unwrap_or_default();
    claim_at(&default_path(), &resource, &holder, &cwd, note.as_deref().unwrap_or(""), ttl_minutes.unwrap_or(120), now_ms())
}

#[tauri::command]
pub fn lock_release(resource: String, holder: Option<String>, force: Option<bool>) -> Result<bool, String> {
    release_at(&default_path(), &resource, holder.as_deref(), force.unwrap_or(false), now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("desk-locks-{}-{}", std::process::id(), now_ms() ^ rand_suffix()));
        d.join("locks.json")
    }
    fn rand_suffix() -> u64 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        N.fetch_add(1, Ordering::SeqCst) * 7919
    }

    #[test]
    fn claim_conflict_and_reclaim_by_same_holder() {
        let p = tmp();
        claim_at(&p, "emulator-5554", "A", "/x", "n", 10, 1_000).unwrap();
        assert!(claim_at(&p, "emulator-5554", "B", "/y", "", 10, 2_000).is_err());
        assert!(claim_at(&p, "emulator-5554", "A", "/x", "renew", 10, 2_000).is_ok());
        assert_eq!(load(&p).len(), 1);
    }

    #[test]
    fn expired_lock_can_be_taken() {
        let p = tmp();
        claim_at(&p, "charles:8888", "A", "", "", 1, 0).unwrap();
        assert!(claim_at(&p, "charles:8888", "B", "", "", 1, 60_001).is_ok());
        assert_eq!(load(&p)[0].holder, "B");
    }

    #[test]
    fn release_removes() {
        let p = tmp();
        claim_at(&p, "custom-thing", "A", "", "", 5, 0).unwrap();
        assert!(release_at(&p, "custom-thing", Some("A"), false, 1).unwrap());
        assert!(!release_at(&p, "custom-thing", Some("A"), false, 1).unwrap());
        assert!(load(&p).is_empty());
    }

    #[test]
    fn release_checks_ownership() {
        let p = tmp();
        claim_at(&p, "emulator-5556", "A", "", "", 5, 0).unwrap();
        assert!(release_at(&p, "emulator-5556", Some("B"), false, 1).is_err());
        assert!(release_at(&p, "emulator-5556", None, false, 1).is_err());
        assert_eq!(load(&p).len(), 1);
        assert!(release_at(&p, "emulator-5556", Some("B"), true, 1).unwrap());
        assert!(load(&p).is_empty());
    }

    #[test]
    fn concurrent_claims_exactly_one_wins() {
        let p = tmp();
        let now = now_ms();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let p = p.clone();
                let b = barrier.clone();
                std::thread::spawn(move || {
                    b.wait();
                    claim_at(&p, "emulator-5554", &format!("h{i}"), "", "", 10, now).is_ok()
                })
            })
            .collect();
        let wins = handles.into_iter().map(|h| h.join().unwrap()).filter(|w| *w).count();
        assert_eq!(wins, 1);
        assert_eq!(load(&p).len(), 1);
    }

    #[test]
    fn ports_parse() {
        assert_eq!(port_of("emulator-5556"), Some(5556));
        assert_eq!(port_of("mitmproxy:8080"), Some(8080));
        assert_eq!(port_of("thing"), None);
    }
}
