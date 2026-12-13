use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".turbo",
    ".venv",
    "__pycache__",
];

#[derive(Serialize)]
pub struct FileEntry {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Serialize)]
pub struct ShellResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Serialize)]
pub struct GitInfo {
    pub is_repo: bool,
    pub branch: String,
    pub status: String,
    pub diff: String,
}

fn resolve_safe_path(root: &str, rel_path: &str) -> Result<PathBuf, String> {
    let base = fs::canonicalize(root).map_err(|e| format!("Invalid workspace: {e}"))?;
    let rel = Path::new(rel_path);
    for comp in rel.components() {
        if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err("Path escapes workspace boundary".to_string());
        }
    }
    Ok(base.join(rel))
}

fn collect_files(base: &Path, dir: &Path, out: &mut Vec<FileEntry>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    items.sort_by_key(|e| e.file_name());

    for entry in items {
        if out.len() >= limit {
            break;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        let is_dir = path.is_dir();
        if is_dir && SKIP_DIRS.iter().any(|s| *s == name_str.as_ref()) {
            continue;
        }
        if let Ok(rel) = path.strip_prefix(base) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            out.push(FileEntry {
                path: rel_str,
                is_dir,
            });
            if is_dir {
                collect_files(base, &path, out, limit);
            }
        }
    }
}

#[tauri::command]
fn list_workspace_files(root: String) -> Result<Vec<FileEntry>, String> {
    let base = fs::canonicalize(&root).map_err(|e| format!("Invalid workspace: {e}"))?;
    let mut out = Vec::new();
    collect_files(&base, &base, &mut out, 600);
    Ok(out)
}

#[tauri::command]
fn read_workspace_file(root: String, rel_path: String) -> Result<String, String> {
    let target = resolve_safe_path(&root, &rel_path)?;
    let bytes = fs::read(&target).map_err(|e| format!("Failed to read {rel_path}: {e}"))?;
    let max_bytes = 256 * 1024;
    if bytes.len() > max_bytes {
        let slice = String::from_utf8_lossy(&bytes[..max_bytes]);
        Ok(format!("{slice}\n\n[Truncated at 256 KB]"))
    } else {
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

#[tauri::command]
fn write_workspace_file(root: String, rel_path: String, content: String) -> Result<(), String> {
    let target = resolve_safe_path(&root, &rel_path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory: {e}"))?;
    }
    fs::write(&target, content).map_err(|e| format!("Failed to write {rel_path}: {e}"))
}

#[tauri::command]
fn run_shell_command(cwd: String, command: String) -> Result<ShellResult, String> {
    let output = if cfg!(target_os = "windows") {
        Command::new("cmd")
            .args(["/C", &command])
            .current_dir(&cwd)
            .output()
    } else {
        Command::new("sh")
            .args(["-c", &command])
            .current_dir(&cwd)
            .output()
    }
    .map_err(|e| format!("Failed to run command: {e}"))?;

    Ok(ShellResult {
        exit_code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

#[tauri::command]
fn git_status_and_diff(cwd: String) -> Result<GitInfo, String> {
    let branch_out = Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(&cwd)
        .output();

    let Ok(branch_res) = branch_out else {
        return Ok(GitInfo {
            is_repo: false,
            branch: String::new(),
            status: String::new(),
            diff: String::new(),
        });
    };

    if !branch_res.status.success() {
        return Ok(GitInfo {
            is_repo: false,
            branch: String::new(),
            status: String::new(),
            diff: String::new(),
        });
    }

    let status_res = Command::new("git")
        .args(["status", "--short"])
        .current_dir(&cwd)
        .output()
        .map_err(|e| format!("git status failed: {e}"))?;

    let diff_res = Command::new("git")
        .args(["diff"])
        .current_dir(&cwd)
        .output()
        .map_err(|e| format!("git diff failed: {e}"))?;

    let mut diff = String::from_utf8_lossy(&diff_res.stdout).into_owned();
    if diff.len() > 120_000 {
        diff.truncate(120_000);
        diff.push_str("\n\n[Diff truncated]");
    }

    Ok(GitInfo {
        is_repo: true,
        branch: String::from_utf8_lossy(&branch_res.stdout).trim().to_string(),
        status: String::from_utf8_lossy(&status_res.stdout).into_owned(),
        diff,
    })
}

#[tauri::command]
fn open_browser_window(app: tauri::AppHandle, url: String, title: String) -> Result<(), String> {
    let parsed: tauri::Url = url
        .parse()
        .map_err(|e| format!("Invalid URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http and https URLs are allowed".to_string());
    }
    let label = format!("browser-{}", std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0));

    WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(title)
        .inner_size(1100.0, 760.0)
        .build()
        .map_err(|e| format!("Failed to open browser window: {e}"))?;
    Ok(())
}

#[tauri::command]
fn load_store(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data dir: {e}"))?;
    let path = dir.join("entry-store.json");
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(path).map_err(|e| format!("Failed to read store: {e}"))
}

#[tauri::command]
fn save_store(app: tauri::AppHandle, data: String) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;
    let path = dir.join("entry-store.json");
    fs::write(path, data).map_err(|e| format!("Failed to save store: {e}"))
}

#[tauri::command]
fn start_entry_auth(app: tauri::AppHandle, server_url: String) -> Result<String, String> {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tauri_plugin_opener::OpenerExt;

    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind local auth port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local port: {e}"))?
        .port();

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let state = format!("st_{nanos:x}_{port:x}");

    let base = server_url.trim_end_matches('/');
    let auth_url = format!("{base}/desktop-auth?port={port}&state={state}");
    app.opener()
        .open_url(&auth_url, None::<&str>)
        .map_err(|e| format!("Failed to open browser: {e}"))?;

    listener
        .set_nonblocking(false)
        .map_err(|e| format!("Listener config failed: {e}"))?;

    let (mut stream, _) = listener
        .accept()
        .map_err(|e| format!("Auth callback failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));

    let mut buf = [0u8; 8192];
    let n = stream
        .read(&mut buf)
        .map_err(|e| format!("Failed reading callback: {e}"))?;
    let req_str = String::from_utf8_lossy(&buf[..n]);
    let first_line = req_str.lines().next().unwrap_or("");
    let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("");

    let mut got_token: Option<String> = None;
    let mut got_state: Option<String> = None;
    if let Some((_, query)) = path_and_query.split_once('?') {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                let decoded = urlencoding_decode(v);
                if k == "token" {
                    got_token = Some(decoded);
                } else if k == "state" {
                    got_state = Some(decoded);
                }
            }
        }
    }

    let ok = got_token.is_some() && got_state.as_deref() == Some(state.as_str());
    let body = if ok {
        "<!doctype html><html><body style='background:#0e0f11;color:#f3f4f6;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center'><h2>Signed in to Entry Desktop</h2><p style='color:#a1a8b3'>You can close this tab and return to Entry.</p></div></body></html>"
    } else {
        "<!doctype html><html><body style='background:#0e0f11;color:#f3f4f6;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div><h2>Sign-in failed</h2><p>Please try again from Entry Desktop.</p></div></body></html>"
    };

    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();

    if ok {
        Ok(got_token.unwrap_or_default())
    } else {
        Err("Sign-in state mismatch or missing token".to_string())
    }
}

fn urlencoding_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            list_workspace_files,
            read_workspace_file,
            write_workspace_file,
            run_shell_command,
            git_status_and_diff,
            open_browser_window,
            load_store,
            save_store,
            start_entry_auth,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Entry Desktop");
}
