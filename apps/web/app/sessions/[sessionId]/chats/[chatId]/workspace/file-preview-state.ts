import { FetchError } from "@/lib/swr";
import type { WorkspaceFileContentResponse } from "@/app/api/sessions/[sessionId]/files/content/route";

// Mirrors the relative POSIX file-path normalization at the content endpoint
// for identity checks only. Server ownership and path validation remain authoritative.
export function normalizePreviewPath(value: string): string | null {
  const path = value.trim().replaceAll("\\", "/");
  if (!path || path.includes("\0") || path.startsWith("/")) return null;
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length
    ? segments.join("/") + (path.endsWith("/") ? "/" : "")
    : null;
}

export function resolveFilePreview(
  path: string | null,
  data: WorkspaceFileContentResponse | undefined,
  error: unknown,
  isLoading: boolean,
):
  | { status: "loading" | "unavailable"; data: null }
  | { status: "ready"; data: WorkspaceFileContentResponse } {
  if (error) return { status: "unavailable", data: null };
  if (isLoading) return { status: "loading", data: null };
  const expected = path ? normalizePreviewPath(path) : null;
  if (
    !expected ||
    !data ||
    data.path !== expected ||
    typeof data.content !== "string" ||
    !Number.isFinite(data.size) ||
    data.size < 0 ||
    (data.kind !== undefined &&
      !["text", "image", "pdf", "audio", "video", "binary"].includes(
        data.kind,
      )) ||
    (data.contentBase64 !== undefined &&
      typeof data.contentBase64 !== "string") ||
    (data.mimeType !== undefined && typeof data.mimeType !== "string")
  )
    return { status: "unavailable", data: null };
  return { status: "ready", data };
}

export function filePreviewFailureText(error: unknown): string {
  if (error instanceof FetchError) {
    if (error.status === 413) return "This file is too large to preview.";
    if (error.status === 404) return "This file could not be found.";
  }
  return "Could not load this file.";
}
