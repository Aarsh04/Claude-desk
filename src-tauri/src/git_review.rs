//! Review before push: lets Claude Desk show a worker's branch, un-commit it so Android Studio
//! lists every changed file, put the commits back, and open the folder in Android Studio.

use std::path::Path;
use std::process::Command;

fn git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("PATH", crate::cc_run::augmented_path())
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn check_repo(cwd: &str) -> Result<(), String> {
    let p = Path::new(cwd);
    if !p.is_absolute() || !p.is_dir() {
        return Err(format!("Not a folder: {cwd}"));
    }
    git(cwd, &["rev-parse", "--is-inside-work-tree"]).map(|_| ())
}

fn is_sha(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// Where the branch split off: origin's default branch, else main/master.
fn base_of(cwd: &str) -> Result<String, String> {
    for r in ["origin/HEAD", "origin/main", "origin/master", "main", "master"] {
        if let Ok(b) = git(cwd, &["merge-base", "HEAD", r]) {
            if !b.is_empty() {
                return Ok(b);
            }
        }
    }
    Err("Couldn't find the branch's base (no origin/main, main or master).".into())
}

#[derive(serde::Serialize)]
pub struct ReviewInfo {
    branch: String,
    head: String,
    base: String,
    commits: Vec<String>,
    files: Vec<String>,
    /// Staged or unstaged changes not in a commit.
    uncommitted: Vec<String>,
}

#[tauri::command]
pub fn git_review_info(cwd: String) -> Result<ReviewInfo, String> {
    check_repo(&cwd)?;
    let base = base_of(&cwd)?;
    let lines = |s: String| s.lines().map(|l| l.to_string()).filter(|l| !l.is_empty()).collect::<Vec<_>>();
    Ok(ReviewInfo {
        branch: git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"])?,
        head: git(&cwd, &["rev-parse", "HEAD"])?,
        commits: lines(git(&cwd, &["log", "--oneline", &format!("{base}..HEAD")])?),
        files: lines(git(&cwd, &["diff", "--name-status", &base, "HEAD"])?),
        uncommitted: lines(git(&cwd, &["status", "--porcelain"])?),
        base,
    })
}

/// `git reset --soft <base>`: the branch's commits become staged changes, file by file.
#[tauri::command]
pub fn git_uncommit(cwd: String, base: String) -> Result<(), String> {
    check_repo(&cwd)?;
    if !is_sha(&base) {
        return Err("Bad base commit".into());
    }
    git(&cwd, &["merge-base", "--is-ancestor", &base, "HEAD"]).map_err(|_| "The base isn't an ancestor of this branch any more.".to_string())?;
    git(&cwd, &["reset", "--soft", &base]).map(|_| ())
}

/// Put the commits back after a review (`git reset --soft <old head>`). Edits made during
/// the review stay as staged changes on top.
#[tauri::command]
pub fn git_recommit(cwd: String, head: String) -> Result<(), String> {
    check_repo(&cwd)?;
    if !is_sha(&head) {
        return Err("Bad commit".into());
    }
    git(&cwd, &["cat-file", "-e", &format!("{head}^{{commit}}")])?;
    git(&cwd, &["reset", "--soft", &head]).map(|_| ())
}

#[tauri::command]
pub fn open_in_android_studio(cwd: String) -> Result<(), String> {
    check_repo(&cwd)?;
    let status = if cfg!(target_os = "macos") {
        Command::new("open").args(["-a", "Android Studio", &cwd]).status()
    } else if cfg!(windows) {
        Command::new("cmd").args(["/C", "start", "", "studio64", &cwd]).status()
    } else {
        Command::new("studio").arg(&cwd).status()
    }
    .map_err(|e| format!("Could not open Android Studio: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("Could not open Android Studio. Is it installed?".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uncommit_and_recommit_round_trip() {
        let d = std::env::temp_dir().join(format!("desk-review-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let c = d.to_str().unwrap();
        let run = |a: &[&str]| git(c, a).unwrap();
        run(&["init", "-q", "-b", "main"]);
        run(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"]);
        run(&["checkout", "-q", "-b", "feat"]);
        std::fs::write(d.join("a.txt"), "a").unwrap();
        run(&["add", "."]);
        run(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "work"]);
        let info = git_review_info(c.into()).unwrap();
        assert_eq!(info.commits.len(), 1);
        assert_eq!(info.files, vec!["A\ta.txt"]);
        git_uncommit(c.into(), info.base.clone()).unwrap();
        let mid = git_review_info(c.into()).unwrap();
        assert!(mid.commits.is_empty());
        assert_eq!(mid.uncommitted, vec!["A  a.txt"]);
        git_recommit(c.into(), info.head.clone()).unwrap();
        let after = git_review_info(c.into()).unwrap();
        assert_eq!(after.head, info.head);
        assert!(after.uncommitted.is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}
