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
        ])
        .run(tauri::generate_context!())
        .expect("error while running Entry Desktop");
}
