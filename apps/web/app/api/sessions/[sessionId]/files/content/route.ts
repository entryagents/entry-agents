import {
  acquireWorkspaceOperation,
  WorkspaceOperationBusyError,
} from "@/lib/sandbox/workspace-operation-lease";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import {
  connectSandbox,
  MAX_WORKSPACE_PREVIEW_BYTES,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  WorkspaceFileAccessError,
} from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import { updateSession } from "@/lib/db/sessions";
import { buildHibernatedLifecycleUpdate } from "@/lib/sandbox/lifecycle";
import {
  clearUnavailableSandboxState,
  hasRuntimeSandboxState,
  isSandboxUnavailableError,
} from "@/lib/sandbox/utils";

export type WorkspaceFileContentResponse = {
  path: string;
  content: string;
  size: number;
  kind?: "text" | "image" | "pdf" | "audio" | "video" | "binary";
  mimeType?: string;
  contentBase64?: string;
};

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

// JSON strings may expand individual control characters to six bytes.
const MAX_EDIT_REQUEST_BYTES = MAX_WORKSPACE_PREVIEW_BYTES * 6 + 65_536;

async function readBoundedJson(req: Request): Promise<unknown> {
  const declared = req.headers.get("content-length");
  if (declared && Number(declared) > MAX_EDIT_REQUEST_BYTES) {
    throw new WorkspaceFileAccessError("too_large");
  }
  const reader = req.body?.getReader();
  if (!reader) throw new Error("Invalid JSON body");
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_EDIT_REQUEST_BYTES - bytes) {
        void reader.cancel().catch(() => {});
        throw new WorkspaceFileAccessError("too_large");
      }
      bytes += value.byteLength;
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(parts, bytes),
  );
  return JSON.parse(decoded);
}

function secureFileErrorResponse(
  error: WorkspaceFileAccessError,
  isDownload = false,
): Response {
  switch (error.code) {
    case "missing":
      return Response.json({ error: "File not found" }, { status: 404 });
    case "unsafe":
      return Response.json(
        { error: "Only regular workspace files can be opened" },
        { status: 400 },
      );
    case "too_large":
      return Response.json(
        {
          error: isDownload
            ? "File exceeds maximum download size (32 MB)"
            : "File is too large to preview or edit (5 MB)",
        },
        { status: 413 },
      );
    case "unsupported":
      return Response.json(
        { error: "Secure workspace file access is unavailable" },
        { status: 503 },
      );
    case "timeout":
      return Response.json(
        { error: "Workspace file operation timed out" },
        { status: 504 },
      );
    default:
      return Response.json(
        { error: "Workspace file operation could not be confirmed" },
        { status: 500 },
      );
  }
}

function downloadDisposition(filePath: string): string {
  const basename =
    Array.from(posix.basename(filePath), (char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 ||
        code === 127 ||
        char === '"' ||
        char === String.fromCharCode(92)
        ? "_"
        : char;
    }).join("") || "workspace-file";
  const safe = Array.from(basename, (char) =>
    (char.codePointAt(0) ?? 0) > 126 ? "_" : char,
  ).join("");
  return safe === basename
    ? `attachment; filename="${safe}"`
    : `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(basename).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase())}`;
}

function downloadBody(buffer: Buffer): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream({
    pull(controller) {
      if (position >= buffer.length) {
        controller.close();
        return;
      }
      const end = Math.min(buffer.length, position + 64 * 1024);
      controller.enqueue(buffer.subarray(position, end));
      position = end;
    },
  });
}

function normalizeRequestedFilePath(rawPath: string | null): string | null {
  if (!rawPath) {
    return null;
  }

  const trimmedPath = rawPath.trim();
  if (!trimmedPath || trimmedPath.includes("\0")) {
    return null;
  }

  const normalizedPath = posix.normalize(trimmedPath.replaceAll("\\", "/"));
  if (
    !normalizedPath ||
    normalizedPath === "." ||
    normalizedPath === ".." ||
    normalizedPath.startsWith("../") ||
    Buffer.byteLength(normalizedPath) > 4096 ||
    posix.isAbsolute(normalizedPath)
  ) {
    return null;
  }

  return normalizedPath;
}

function getPreviewMimeType(filePath: string): string | null {
  const extension = posix.extname(filePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mid": "audio/midi",
    ".midi": "audio/midi",
    ".mp3": "audio/mpeg",
    ".oga": "audio/ogg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".weba": "audio/webm",
    ".3gp": "video/3gpp",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".mpeg": "video/mpeg",
    ".mp4": "video/mp4",
    ".ogv": "video/ogg",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".7z": "application/x-7z-compressed",
    ".rar": "application/vnd.rar",
    ".doc": "application/msword",
    ".docx":
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx":
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx":
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return mimeTypes[extension] ?? null;
}

function getPreviewKind(
  mimeType: string | null,
): WorkspaceFileContentResponse["kind"] {
  if (!mimeType) return "binary";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "binary";
}

export async function GET(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;
  const requestedPath = new URL(req.url).searchParams.get("path");
  const filePath = normalizeRequestedFilePath(requestedPath);
  if (!filePath) {
    return Response.json({ error: "Invalid file path" }, { status: 400 });
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox not initialized",
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  const sandboxState = sessionRecord.sandboxState;
  if (!sandboxState) {
    return Response.json({ error: "Sandbox not initialized" }, { status: 400 });
  }

  const isDownload = new URL(req.url).searchParams.get("download") === "1";
  try {
    const sandbox = await connectSandbox(sandboxState, { lightweight: true });
    if (!sandbox.readWorkspaceFile) {
      throw new WorkspaceFileAccessError("unsupported");
    }
    const maxBytes = isDownload
      ? MAX_WORKSPACE_DOWNLOAD_BYTES
      : MAX_WORKSPACE_PREVIEW_BYTES;
    const buffer = await sandbox.readWorkspaceFile(filePath, maxBytes);
    // Independent host-side bound, even if a provider adapter violates its contract.
    if (!Buffer.isBuffer(buffer) || buffer.length > maxBytes) {
      throw new WorkspaceFileAccessError("too_large");
    }
    if (isDownload) {
      return new Response(downloadBody(buffer), {
        headers: {
          "Cache-Control": "no-store",
          "Content-Type":
            getPreviewMimeType(filePath) ?? "application/octet-stream",
          "Content-Disposition": downloadDisposition(filePath),
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    // Derive the validator from exactly the bytes read, not a separate stat.
    const etag = `"${createHash("sha256").update(buffer).digest("hex")}"`;
    const clientEtag = req.headers.get("if-none-match");
    if (clientEtag && clientEtag === etag) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, "Cache-Control": "private, no-cache" },
      });
    }

    const previewMimeType = getPreviewMimeType(filePath);
    const isBinary = Boolean(previewMimeType) || buffer.includes(0);

    if (isBinary) {
      const kind = getPreviewKind(previewMimeType);
      const response: WorkspaceFileContentResponse = {
        path: filePath,
        content: "",
        size: buffer.length,
        kind,
        mimeType: previewMimeType ?? "application/octet-stream",
        contentBase64: buffer.toString("base64"),
      };
      return Response.json(response, {
        headers: {
          ETag: etag,
          "Cache-Control": "private, no-cache",
        },
      });
    }

    const content = buffer.toString("utf-8");
    const response: WorkspaceFileContentResponse = {
      path: filePath,
      content,
      size: buffer.length,
      kind: "text",
      mimeType: "text/plain",
    };

    return Response.json(response, {
      headers: {
        ETag: etag,
        "Cache-Control": "private, no-cache",
      },
    });
  } catch (error) {
    if (error instanceof WorkspaceFileAccessError)
      return secureFileErrorResponse(error, isDownload);
    const message = error instanceof Error ? error.message : String(error);
    if (isSandboxUnavailableError(message)) {
      await updateSession(sessionId, {
        sandboxState: clearUnavailableSandboxState(
          sessionRecord.sandboxState,
          message,
        ),
        ...buildHibernatedLifecycleUpdate(),
      });
      return Response.json(
        { error: "Sandbox is unavailable. Please resume sandbox." },
        { status: 409 },
      );
    }

    console.error("Failed to load workspace file:", error);
    return Response.json(
      { error: "Failed to load workspace file" },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;

  let body: unknown;
  try {
    body = await readBoundedJson(req);
  } catch (error) {
    if (error instanceof WorkspaceFileAccessError)
      return secureFileErrorResponse(error);
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const record =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  const filePath = normalizeRequestedFilePath(
    typeof record.path === "string" ? record.path : null,
  );
  if (!filePath) {
    return Response.json({ error: "Invalid file path" }, { status: 400 });
  }

  if (typeof record.content !== "string") {
    return Response.json(
      { error: "File content must be a string" },
      { status: 400 },
    );
  }

  const byteLength = Buffer.byteLength(record.content, "utf-8");
  if (byteLength > MAX_WORKSPACE_PREVIEW_BYTES) {
    return Response.json(
      { error: "File exceeds maximum editable size (5 MB)" },
      { status: 413 },
    );
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox is not running",
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  if (!sessionRecord.sandboxState) {
    return Response.json({ error: "Sandbox state missing" }, { status: 400 });
  }

  let release: (() => Promise<void>) | undefined;
  let writeStarted = false;
  let retainWriterLease = false;
  try {
    release = await acquireWorkspaceOperation(sessionRecord, "file-edit");
    const sandbox = await connectSandbox(sessionRecord.sandboxState, {
      lightweight: true,
    });
    if (!sandbox.writeWorkspaceFile)
      throw new WorkspaceFileAccessError("unsupported");
    writeStarted = true;
    await sandbox.writeWorkspaceFile(
      filePath,
      Buffer.from(record.content, "utf-8"),
    );
    writeStarted = false;

    const response: WorkspaceFileContentResponse = {
      path: filePath,
      content: record.content,
      size: byteLength,
      kind: "text",
      mimeType: "text/plain",
    };

    return Response.json(response);
  } catch (error) {
    retainWriterLease =
      writeStarted &&
      (!(error instanceof WorkspaceFileAccessError) ||
        !error.terminalConfirmed);
    if (retainWriterLease) {
      // A close/timeout is not a terminal receipt. Keep the exact existing
      // manual-operation marker for reconciliation rather than admitting a
      // competing writer, checkpoint or cleanup.
      return Response.json(
        {
          error:
            "Workspace save could not be confirmed. Workspace recovery is required.",
        },
        { status: 503 },
      );
    }
    if (error instanceof WorkspaceFileAccessError)
      return secureFileErrorResponse(error);
    if (error instanceof WorkspaceOperationBusyError)
      return Response.json({ error: error.message }, { status: 409 });
    const message = error instanceof Error ? error.message : String(error);
    if (isSandboxUnavailableError(message)) {
      await updateSession(sessionId, {
        sandboxState: clearUnavailableSandboxState(
          sessionRecord.sandboxState,
          message,
        ),
        ...buildHibernatedLifecycleUpdate(),
      });
      return Response.json(
        { error: "Sandbox is unavailable. Please resume sandbox." },
        { status: 409 },
      );
    }

    console.error("Failed to save workspace file:", error);
    return Response.json(
      { error: "Failed to save workspace file" },
      { status: 500 },
    );
  } finally {
    if (!retainWriterLease) await release?.();
  }
}
