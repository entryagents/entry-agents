export type PermissionMode = "plan" | "ask" | "auto" | "full";

export type RightTab = "browser" | "files" | "git" | "terminal";

export interface FileEntry {
  path: string;
  is_dir: boolean;
}

export interface ShellResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

export interface GitInfo {
  is_repo: boolean;
  branch: string;
  status: string;
  diff: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error" | "denied";
  output?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: ToolCallRecord[];
  createdAt: number;
}

export interface Session {
  id: string;
  title: string;
  workspacePath: string | null;
  mode: PermissionMode;
  messages: ChatMessage[];
  updatedAt: number;
}

export interface EntryUser {
  id: string;
  email: string;
  name: string;
  planName?: string;
  balanceCents?: number;
}

export interface EntryModel {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface AppSettings {
  entryServerUrl: string;
  entryToken: string;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  alwaysAllowTools: string[];
}

export interface PendingPermission {
  id: string;
  toolName: string;
  summary: string;
  resolve: (decision: "allow_once" | "allow_always" | "deny") => void;
}

export interface PersistedStore {
  sessions: Session[];
  activeSessionId: string | null;
  settings: AppSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  entryServerUrl: "https://entry-agents.dev",
  entryToken: "",
  apiBaseUrl: "https://openrouter.ai/api/v1",
  apiKey: "",
  model: "anthropic/claude-sonnet-4",
  alwaysAllowTools: [],
};
