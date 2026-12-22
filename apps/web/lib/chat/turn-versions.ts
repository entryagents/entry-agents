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

/** Only a completed tool call can have actually modified the workspace. */
const COMPLETED_TOOL_STATE = "output-available";

/**
 * A file-change part only counts as applied when its state is explicitly the
 * completed state. Missing/undefined states, pending approvals, streaming
 * input, and preliminary (progressive) output must never create a version.
 */
export function isAppliedFileChangePart(part: {
  type?: string;
  toolName?: string;
  state?: string;
  preliminary?: boolean;
  output?: unknown;
}): boolean {
  if (part.state !== COMPLETED_TOOL_STATE) return false;
  if (part.preliminary === true) return false;
  if (isStructuredToolFailureOutput(part.output)) return false;
  return FILE_MODIFYING_TOOL_NAMES.has(getToolName(part));
}

/** Normalized path(s) actually changed by an applied file-change part. */
export function getAppliedChangedFilePaths(
  part: {
    type?: string;
    toolName?: string;
    state?: string;
    preliminary?: boolean;
    output?: unknown;
    input?: Record<string, unknown>;
  },
  cwd = DEFAULT_SANDBOX_CWD,
): string[] {
  if (!isAppliedFileChangePart(part)) return [];
  const input = part.input && typeof part.input === "object" ? part.input : {};
  const rawPath =
    typeof input.filePath === "string" && input.filePath.trim().length > 0
      ? input.filePath
      : typeof input.file_path === "string" && input.file_path.trim().length > 0
        ? input.file_path
        : typeof input.path === "string" && input.path.trim().length > 0
          ? input.path
          : null;
  if (rawPath) {
    const normalized = normalizeVersionFilePath(rawPath, cwd);
    return normalized.length > 0 ? [normalized] : [];
  }
  if (getToolName(part) === "apply_patch") {
    const patchText =
      typeof input.patch === "string"
        ? input.patch
        : typeof input.input === "string"
          ? input.input
          : null;
    if (patchText) {
      return extractPatchFilePaths(patchText)
        .map((p) => normalizeVersionFilePath(p, cwd))
        .filter((p) => p.length > 0);
    }
  }
  return [];
}

export interface TurnVersionEntry {
  versionNumber: number;
  messageId: string;
  files: Set<string>;
  fileList: string[];
}

/** Collapses `.`/`..` segments in a POSIX path without touching the root. */
function normalizePosixPath(input: string): string {
  const isAbsolute = input.startsWith("/");
  const stack: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!isAbsolute) stack.push("..");
      continue;
    }
    stack.push(segment);
  }
  const joined = stack.join("/");
  return isAbsolute ? `/${joined}` : joined;
}

export function normalizeVersionFilePath(
  filePath: string,
  cwd = DEFAULT_SANDBOX_CWD,
): string {
  const trimmed = normalizePosixPath(filePath.trim().replace(/\\/g, "/"));
  const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedCwd.length === 0) return trimmed;
  // Resolve relative paths against cwd before comparing, so "../x" and
  // absolute paths under cwd both map to the same repo-relative entry.
  const absolute = trimmed.startsWith("/")
    ? trimmed
    : normalizePosixPath(`${normalizedCwd}/${trimmed}`);
  if (absolute === normalizedCwd) return "";
  if (absolute.startsWith(`${normalizedCwd}/`)) {
    return absolute.slice(normalizedCwd.length + 1);
  }
  // Outside cwd: keep absolute paths absolute so they cannot collide with a
  // genuinely repo-relative path of the same suffix.
  return absolute;
}

function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = [];
  // `Move to:` lines carry a rename's destination, which is also changed.
  const regex =
    /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/gm;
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
/**
 * Shared gate for "this tool part really changed a file": a completed call of
 * a file-modifying tool whose output is not a structured failure. Both the
 * version map and the turn file-summary panel use it so they never diverge.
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
  if (!Array.isArray(parts)) return files;
  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== "object") continue;
    for (const path of getAppliedChangedFilePaths(
      rawPart as Parameters<typeof getAppliedChangedFilePaths>[0],
      cwd,
    )) {
      files.add(path);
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
