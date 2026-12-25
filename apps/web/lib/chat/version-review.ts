import type { UIMessage } from "ai";
import type { DiffFile } from "@/lib/diff/compute-diff";
import {
  getAppliedChangedFilePaths,
  normalizeVersionFilePath,
  type TurnVersionEntry,
} from "./turn-versions";

export type RecordedOperation = {
  kind: "write" | "edit" | "delete" | "other";
  startLine?: number;
  oldText?: string;
  newText?: string;
  truncated?: boolean;
};
export type VersionReviewFile = DiffFile & {
  historySource: "commit" | "recorded";
  recordedOperations?: RecordedOperation[];
};
export function storedMessageParts(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (
    value &&
    typeof value === "object" &&
    "parts" in value &&
    Array.isArray(value.parts)
  )
    return value.parts;
  return [];
}
export function getRecordedCommit(
  parts: readonly unknown[],
): { sha: string; url?: string } | null {
  for (let index = parts.length - 1; index >= 0; index--) {
    const raw = parts[index];
    if (!raw || typeof raw !== "object") continue;
    const part = raw as {
      type?: string;
      data?: {
        status?: string;
        committed?: boolean;
        commitSha?: string;
        url?: string;
      };
    };
    if (
      part.type === "data-commit" &&
      part.data?.status === "success" &&
      part.data.committed === true &&
      typeof part.data.commitSha === "string" &&
      /^[a-f0-9]{40}$/i.test(part.data.commitSha)
    )
      return {
        sha: part.data.commitSha,
        ...(typeof part.data.url === "string" ? { url: part.data.url } : {}),
      };
  }
  return null;
}
const MAX_RECORDED_TEXT = 60_000;
function operationFromPart(part: Record<string, unknown>): RecordedOperation {
  const name =
    typeof part.toolName === "string"
      ? part.toolName
      : String(part.type ?? "").replace(/^tool-/, "");
  const input = (
    part.input && typeof part.input === "object" ? part.input : {}
  ) as Record<string, unknown>;
  const output = (
    part.output && typeof part.output === "object" ? part.output : {}
  ) as Record<string, unknown>;
  const kind = ["edit", "edit_file", "str_replace", "multi_edit"].includes(name)
    ? "edit"
    : ["write", "write_file"].includes(name)
      ? "write"
      : ["delete", "delete_file", "remove_file", "rm"].includes(name)
        ? "delete"
        : "other";
  const old =
    kind === "edit" && typeof input.oldString === "string"
      ? input.oldString
      : undefined;
  const next =
    kind === "edit" && typeof input.newString === "string"
      ? input.newString
      : kind === "write" && typeof input.content === "string"
        ? input.content
        : undefined;
  return {
    kind,
    ...(typeof output.startLine === "number"
      ? { startLine: output.startLine }
      : {}),
    ...(old !== undefined ? { oldText: old.slice(0, MAX_RECORDED_TEXT) } : {}),
    ...(next !== undefined
      ? { newText: next.slice(0, MAX_RECORDED_TEXT) }
      : {}),
    ...((old?.length ?? 0) > MAX_RECORDED_TEXT ||
    (next?.length ?? 0) > MAX_RECORDED_TEXT
      ? { truncated: true }
      : {}),
  };
}
/** Historical review is sourced from the chosen turn, never from the current
 * branch/working tree diff. A missing Git commit patch still shows the exact
 * recorded file list and recorded tool evidence, without inventing a patch. */
export function resolveVersionReviewFiles(
  version: TurnVersionEntry,
  message: Pick<UIMessage, "id" | "parts"> | undefined,
  commitFiles: readonly DiffFile[] = [],
  cwd?: string,
): VersionReviewFile[] {
  const ops = new Map<string, RecordedOperation[]>();
  for (const raw of message?.id === version.messageId ? message.parts : []) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as unknown as Record<string, unknown>;
    const paths = getAppliedChangedFilePaths(
      part as Parameters<typeof getAppliedChangedFilePaths>[0],
      cwd,
    );
    for (const path of paths) {
      const list = ops.get(path) ?? [];
      list.push(operationFromPart(part));
      ops.set(path, list);
    }
  }
  return version.fileList.map((path) => {
    const exact = commitFiles.find(
      (file) =>
        normalizeVersionFilePath(file.path, cwd) === path ||
        (file.oldPath && normalizeVersionFilePath(file.oldPath, cwd) === path),
    );
    const recordedOperations = ops.get(path) ?? [];
    if (exact)
      return { ...exact, path, historySource: "commit", recordedOperations };
    return {
      path,
      status:
        recordedOperations.at(-1)?.kind === "delete" ? "deleted" : "modified",
      additions: 0,
      deletions: 0,
      diff: "",
      historySource: "recorded",
      recordedOperations,
    };
  });
}
type GitHubFile = {
  filename: string;
  status?: string;
  previous_filename?: string;
  additions: number;
  deletions: number;
  patch?: string;
};
/** GitHub's file.patch is hunks only. Supply the real path headers and don't
 * invent missing binary/truncated diffs. */
export function githubCommitFileToDiff(file: GitHubFile): DiffFile {
  const status =
    file.status === "added" ||
    file.status === "removed" ||
    file.status === "renamed"
      ? file.status === "removed"
        ? "deleted"
        : file.status
      : "modified";
  const oldPath = file.previous_filename ?? file.filename;
  const plainPath = !/[\r\n\t]/.test(file.filename + oldPath);
  const patch =
    file.patch && plainPath
      ? [
          `diff --git a/${oldPath} b/${file.filename}`,
          status === "added" ? "--- /dev/null" : `--- a/${oldPath}`,
          status === "deleted" ? "+++ /dev/null" : `+++ b/${file.filename}`,
          file.patch,
        ].join("\n")
      : "";
  return {
    path: file.filename,
    status,
    additions: file.additions,
    deletions: file.deletions,
    diff: patch,
    ...(file.previous_filename ? { oldPath: file.previous_filename } : {}),
  };
}
