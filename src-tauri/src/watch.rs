//! Watchers: read-only polling of a GitHub PR through the local `gh` CLI. Only fixed
//! `gh api` GET paths are run, built from a validated `owner/repo` and a PR number.

use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchEvent {
    pub id: String,
    pub kind: String,
    pub author: String,
    pub body: String,
    pub url: String,
    pub created_at: String,
}

fn valid_repo(repo: &str) -> bool {
    let parts: Vec<&str> = repo.split('/').collect();
    parts.len() == 2
        && parts.iter().all(|p| {
            !p.is_empty() && p.len() <= 100 && !p.starts_with('.') && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        })
}

fn find_gh() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["gh.exe", "gh"] } else { &["gh"] };
    for dir in std::env::split_paths(&crate::cc_run::augmented_path()) {
        for n in names {
            let p = dir.join(n);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn gh_get(gh: &PathBuf, path: &str) -> Result<Value, String> {
    let out = Command::new(gh)
        .args(["api", "-H", "Accept: application/vnd.github+json", path])
        .env("PATH", crate::cc_run::augmented_path())
        .output()
        .map_err(|e| format!("could not run gh: {e}"))?;
    if !out.status.success() {
        return Err(format!("gh api {path} failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

fn st(v: &Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn login(v: &Value) -> String {
    v.get("user").and_then(|u| u.get("login")).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn id_of(v: &Value) -> String {
    v.get("id").map(|x| x.to_string()).unwrap_or_default()
}

fn arr(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

/// Normalize the four GitHub responses. Pure, so it is unit tested.
pub fn normalize(reviews: &Value, issue_comments: &Value, review_comments: &Value, checks: &Value) -> Vec<WatchEvent> {
    let mut out = Vec::new();
    for r in arr(reviews) {
        let state = st(&r, "state");
        if state == "PENDING" {
            continue;
        }
        out.push(WatchEvent {
            id: format!("review:{}", id_of(&r)),
            kind: format!("review {}", state.to_lowercase()),
            author: login(&r),
            body: truncate(&st(&r, "body"), 500),
            url: st(&r, "html_url"),
            created_at: st(&r, "submitted_at"),
        });
    }
    for c in arr(issue_comments) {
        out.push(WatchEvent {
            id: format!("comment:{}", id_of(&c)),
            kind: "comment".into(),
            author: login(&c),
            body: truncate(&st(&c, "body"), 500),
            url: st(&c, "html_url"),
            created_at: st(&c, "created_at"),
        });
    }
    for c in arr(review_comments) {
        out.push(WatchEvent {
            id: format!("review_comment:{}", id_of(&c)),
            kind: format!("review comment on {}", st(&c, "path")),
            author: login(&c),
            body: truncate(&st(&c, "body"), 500),
            url: st(&c, "html_url"),
            created_at: st(&c, "created_at"),
        });
    }
    for r in checks.get("check_runs").map(arr).unwrap_or_default() {
        let concl = st(&r, "conclusion");
        if !matches!(concl.as_str(), "failure" | "timed_out" | "cancelled" | "action_required") {
            continue;
        }
        let summary = r.get("output").map(|o| st(o, "summary")).unwrap_or_default();
        out.push(WatchEvent {
            id: format!("check:{}", id_of(&r)),
            kind: format!("check {concl}: {}", st(&r, "name")),
            author: r.get("app").map(|a| st(a, "slug")).unwrap_or_default(),
            body: truncate(&summary, 500),
            url: st(&r, "html_url"),
            created_at: st(&r, "completed_at"),
        });
    }
    out
}

/// Reviews, comments and failing checks on a PR, via the user's signed-in `gh`.
#[tauri::command]
pub async fn gh_pr_events(repo: String, number: u32) -> Result<Vec<WatchEvent>, String> {
    if !valid_repo(&repo) || number == 0 {
        return Err("Use owner/repo and a PR number.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let gh = find_gh().ok_or("GitHub CLI (gh) not found. Install it and run `gh auth login`.")?;
        let base = format!("repos/{repo}");
        let reviews = gh_get(&gh, &format!("{base}/pulls/{number}/reviews?per_page=100"))?;
        let ic = gh_get(&gh, &format!("{base}/issues/{number}/comments?per_page=100"))?;
        let rc = gh_get(&gh, &format!("{base}/pulls/{number}/comments?per_page=100"))?;
        let pr = gh_get(&gh, &format!("{base}/pulls/{number}"))?;
        let sha = pr.get("head").map(|h| st(h, "sha")).unwrap_or_default();
        let checks = if !sha.is_empty() && sha.chars().all(|c| c.is_ascii_hexdigit()) {
            gh_get(&gh, &format!("{base}/commits/{sha}/check-runs?per_page=100")).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        Ok(normalize(&reviews, &ic, &rc, &checks))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repo_validation() {
        assert!(valid_repo("octo/hello-world"));
        assert!(!valid_repo("octo"));
        assert!(!valid_repo("../x/y"));
        assert!(!valid_repo("a/b; rm -rf"));
        assert!(!valid_repo("a/.."));
    }

    #[test]
    fn normalizes_events() {
        let reviews = json!([
            {"id": 1, "state": "CHANGES_REQUESTED", "body": "fix", "user": {"login": "amy"}, "html_url": "u", "submitted_at": "t"},
            {"id": 2, "state": "PENDING", "body": "", "user": {"login": "me"}}
        ]);
        let ic = json!([{"id": 3, "body": "x".repeat(600), "user": {"login": "bob"}, "html_url": "u", "created_at": "t"}]);
        let rc = json!([{"id": 4, "body": "nit", "path": "a.rs", "user": {"login": "cy"}}]);
        let checks = json!({"check_runs": [
            {"id": 5, "name": "ci", "conclusion": "failure", "app": {"slug": "github-actions"}},
            {"id": 6, "name": "lint", "conclusion": "success"}
        ]});
        let ev = normalize(&reviews, &ic, &rc, &checks);
        let ids: Vec<&str> = ev.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["review:1", "comment:3", "review_comment:4", "check:5"]);
        assert_eq!(ev[0].kind, "review changes_requested");
        assert_eq!(ev[1].body.chars().count(), 501);
        assert_eq!(ev[3].kind, "check failure: ci");
    }
}
