export const MAX_WORKSPACE_PREVIEW_BYTES = 5_000_000;
export const MAX_WORKSPACE_DOWNLOAD_BYTES = 32_000_000;

export type WorkspaceFileAccessErrorCode =
  | "missing"
  | "unsafe"
  | "too_large"
  | "unsupported"
  | "io"
  | "protocol"
  | "timeout";

export class WorkspaceFileAccessError extends Error {
  constructor(
    public readonly code: WorkspaceFileAccessErrorCode,
    /** False when a started write may not have received a terminal receipt. */
    public readonly terminalConfirmed = true,
  ) {
    super("Secure workspace file access failed");
    this.name = "WorkspaceFileAccessError";
  }
}
