import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { FileEntry, GitInfo, PersistedStore, ShellResult } from "@/types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function pickWorkspaceFolder(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Select workspace folder",
  });
  return typeof selected === "string" ? selected : null;
}

export async function listWorkspaceFiles(root: string): Promise<FileEntry[]> {
  if (!isTauriRuntime()) return [];
  return invoke<FileEntry[]>("list_workspace_files", { root });
}

export async function readWorkspaceFile(
  root: string,
  relPath: string,
): Promise<string> {
  if (!isTauriRuntime()) return "";
  return invoke<string>("read_workspace_file", { root, relPath });
}

export async function writeWorkspaceFile(
  root: string,
  relPath: string,
  content: string,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("write_workspace_file", { root, relPath, content });
}

export async function runShellCommand(
  cwd: string,
  command: string,
): Promise<ShellResult> {
  if (!isTauriRuntime()) {
    return {
      exit_code: 1,
      stdout: "",
      stderr: "Shell commands require the Entry Desktop app runtime",
    };
  }
  return invoke<ShellResult>("run_shell_command", { cwd, command });
}

export async function getGitInfo(cwd: string): Promise<GitInfo> {
  if (!isTauriRuntime()) {
    return { is_repo: false, branch: "", status: "", diff: "" };
  }
  return invoke<GitInfo>("git_status_and_diff", { cwd });
}

export async function openNativeBrowserWindow(
  url: string,
  title: string,
): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke("open_browser_window", { url, title });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await openUrl(url);
}

const LOCAL_FALLBACK_KEY = "entry-desktop-store-v1";

export async function loadPersistedStore(): Promise<PersistedStore | null> {
  try {
    const raw = isTauriRuntime()
      ? await invoke<string>("load_store")
      : (localStorage.getItem(LOCAL_FALLBACK_KEY) ?? "");
    if (!raw) return null;
    return JSON.parse(raw) as PersistedStore;
  } catch {
    return null;
  }
}

export async function startEntryAuth(serverUrl: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Entry Desktop sign-in requires the desktop app");
  }
  return invoke<string>("start_entry_auth", { serverUrl });
}

export async function savePersistedStore(store: PersistedStore): Promise<void> {
  const data = JSON.stringify(store);
  try {
    if (isTauriRuntime()) {
      await invoke("save_store", { data });
    } else {
      localStorage.setItem(LOCAL_FALLBACK_KEY, data);
    }
  } catch {
    // Best-effort local persistence
  }
}
