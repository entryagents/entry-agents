import type { UIMessage } from "ai";

const DEFAULT_SANDBOX_CWD = "/vercel/sandbox";

export const FILE_MODIFYING_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "edit",
  "edit_file",
  "multi_edit",
  "str_replace",
  "delete",
  "delete_file",
  "remove_file",
  "rm",
  "apply_patch",
]);

const EXCLUDED_TOOL_STATES = new Set([
  "output-error",
  "output-denied",
  "input-streaming",
  "approval-requested",
  "approval-responded",
]);

export interface TurnVersionEntry {
  versionNumber: number;
  messageId: string;
  files: Set<string>;
  fileList: string[];
}

export function normalizeVersionFilePath(
  filePath: string,
  cwd = DEFAULT_SANDBOX_CWD,
): string {
  const trimmed = filePath.trim().replace(/\\/g, "/");
  const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  let rel = trimmed;
  if (normalizedCwd.length > 0 && rel === normalizedCwd) {
    rel = "";
  } else if (normalizedCwd.length > 0 && rel.startsWith(`${normalizedCwd}/`)) {
    rel = rel.slice(normalizedCwd.length + 1);
  }
  return rel.replace(/^\.\/+/, "");
}

function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = [];
  const regex = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let match: RegExpExecArray | null = regex.exec(patchText);
  while (match !== null) {
    const candidate = match[1]?.trim();
    if (candidate) {
      paths.push(candidate);
    }
    match = regex.exec(patchText);
  }
  return paths;
}

function getToolName(part: { type?: string; toolName?: string }): string {
  if (typeof part.toolName === "string" && part.toolName.length > 0) {
    return part.toolName;
  }
  if (typeof part.type === "string" && part.type.startsWith("tool-")) {
    return part.type.slice(5);
  }
  return "";
}

/**
 * Extracts normalized relative paths for every file actually created, edited,
 * or deleted by an assistant message. Failed (`output-error`), denied
 * (`output-denied`), and incomplete streaming-input (`input-streaming`) tool
 * calls are excluded so broken/unapplied edits never spawn phantom versions.
 */
function isStructuredToolFailureOutput(output: unknown): boolean {
  if (!output || typeof output !== "object") {
    return false;
  }
  const rec = output as Record<string, unknown>;
  if (rec.success === false || rec.ok === false) {
    return true;
  }
  return false;
}

export function extractChangedFilesFromParts(
  parts: readonly unknown[] | undefined,
  cwd = DEFAULT_SANDBOX_CWD,
): Set<string> {
  const files = new Set<string>();
  if (!Array.isArray(parts) || parts.length === 0) {
    return files;
  }

  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const part = rawPart as {
      type?: string;
      toolName?: string;
      state?: string;
      input?: Record<string, unknown>;
      output?: unknown;
    };

    if (
      typeof part.state === "string" &&
      EXCLUDED_TOOL_STATES.has(part.state)
    ) {
      continue;
    }
    if (isStructuredToolFailureOutput(part.output)) {
      continue;
    }

    const name = getToolName(part);
    if (!FILE_MODIFYING_TOOL_NAMES.has(name)) {
      continue;
    }

    const input =
      part.input && typeof part.input === "object" ? part.input : undefined;
    if (!input) continue;

    const rawPath =
      typeof input.filePath === "string" && input.filePath.trim().length > 0
        ? input.filePath
        : typeof input.file_path === "string" &&
            input.file_path.trim().length > 0
          ? input.file_path
          : typeof input.path === "string" && input.path.trim().length > 0
            ? input.path
            : null;

    if (rawPath) {
      const normalized = normalizeVersionFilePath(rawPath, cwd);
      if (normalized.length > 0) {
        files.add(normalized);
      }
      continue;
    }

    if (name === "apply_patch") {
      const patchText =
        typeof input.patch === "string"
          ? input.patch
          : typeof input.input === "string"
            ? input.input
            : null;
      if (patchText) {
        for (const patchPath of extractPatchFilePaths(patchText)) {
          const normalized = normalizeVersionFilePath(patchPath, cwd);
          if (normalized.length > 0) {
            files.add(normalized);
          }
        }
      }
    }
  }

  return files;
}

/**
 * Single source of truth for chat & workspace turn versions.
 *
 * Assigns strictly sequential version numbers (`v1`, `v2`, `v3`, ...) ONLY to
 * assistant turns that actually modified, added, or deleted at least one file.
 * Conversational, read-only, and failed-edit turns never increment the version
 * counter.
 */
export function extractTurnVersions(
  messages: readonly Pick<UIMessage, "id" | "role" | "parts">[] | undefined,
  cwd = DEFAULT_SANDBOX_CWD,
): TurnVersionEntry[] {
  if (!messages || messages.length === 0) return [];

  const versions: TurnVersionEntry[] = [];
  let nextVersionNumber = 1;

  for (const msg of messages) {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.parts)) {
      continue;
    }

    const files = extractChangedFilesFromParts(msg.parts, cwd);
    if (files.size === 0) {
      continue;
    }

    versions.push({
      versionNumber: nextVersionNumber,
      messageId: msg.id,
      files,
      fileList: Array.from(files),
    });
    nextVersionNumber += 1;
  }

  return versions;
}

/**
 * Maps each file-changing assistant message ID to its sequential version number.
 * Messages that did not change any files are omitted.
 */
export function buildMessageVersionMap(
  messages: readonly Pick<UIMessage, "id" | "role" | "parts">[] | undefined,
  cwd = DEFAULT_SANDBOX_CWD,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of extractTurnVersions(messages, cwd)) {
    map.set(entry.messageId, entry.versionNumber);
  }
  return map;
}

/**
 * Filters workspace diff files for a selected version.
 *
 * Unlike the previous implementation, when an explicit version is selected and
 * none of its files remain in the current uncommitted working tree diff (e.g.
 * because they were committed or reverted), this returns an empty array instead
 * of silently falling back to all uncommitted files from other versions.
 */
export function filterDiffFilesForVersion<T extends { path: string }>(
  diffFiles: readonly T[] | null | undefined,
  activeVersion: TurnVersionEntry | null,
  cwd = DEFAULT_SANDBOX_CWD,
): T[] {
  const all = diffFiles ? [...diffFiles] : [];
  if (!activeVersion) return all;

  return all.filter((file) =>
    activeVersion.files.has(normalizeVersionFilePath(file.path, cwd)),
  );
}
