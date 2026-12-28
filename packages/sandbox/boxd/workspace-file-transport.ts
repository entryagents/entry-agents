import {
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  MAX_WORKSPACE_PREVIEW_BYTES,
  WorkspaceFileAccessError,
  type WorkspaceFileAccessErrorCode,
} from "../workspace-file-access.ts";
import { WORKSPACE_FILE_HELPER } from "./workspace-file-helper.ts";

const MAGIC = Buffer.from("ENTRYFS1");
const HEADER_BYTES = 16;
const MAX_STDERR_BYTES = 4096;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type WorkspaceFileStream = {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  write(data: Uint8Array): void;
  end(): void;
  wait(): Promise<number>;
  close(): void;
};

export type WorkspaceFileStreamFactory = (options: {
  command: string[];
  cwd: string;
  closeStdin: boolean;
}) => WorkspaceFileStream;

type Operation =
  | { kind: "read"; maxBytes: number }
  | { kind: "write"; content: Buffer };

function protocolError(): WorkspaceFileAccessError {
  return new WorkspaceFileAccessError("protocol");
}

async function drainBounded(
  queue: AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of queue) {
    if (chunk.byteLength > maxBytes - length) throw protocolError();
    if (!chunk.byteLength) continue;
    length += chunk.byteLength;
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts, length);
}

const EXIT_CODES: Partial<Record<number, WorkspaceFileAccessErrorCode>> = {
  10: "missing",
  11: "unsafe",
  12: "too_large",
  13: "unsupported",
  14: "io",
  15: "protocol",
  126: "unsupported",
  127: "unsupported",
};

function closeQuietly(stream: WorkspaceFileStream): void {
  try {
    stream.close();
  } catch {
    // Do not hide the original bounded operation result.
  }
}

export async function runWorkspaceFileOperation(
  factory: WorkspaceFileStreamFactory,
  workspaceRoot: string,
  relativePath: string,
  operation: Operation,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Buffer> {
  const amount =
    operation.kind === "read" ? operation.maxBytes : operation.content.length;
  const cap =
    operation.kind === "read"
      ? MAX_WORKSPACE_DOWNLOAD_BYTES
      : MAX_WORKSPACE_PREVIEW_BYTES;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > cap) {
    throw new WorkspaceFileAccessError("too_large");
  }
  if (
    !relativePath ||
    Buffer.byteLength(relativePath) > 4096 ||
    relativePath.includes("\0") ||
    relativePath
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  ) {
    throw new WorkspaceFileAccessError("unsafe");
  }
  let stream: WorkspaceFileStream;
  try {
    stream = factory({
      command: [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        WORKSPACE_FILE_HELPER,
        operation.kind,
        workspaceRoot,
        relativePath,
        String(amount),
      ],
      cwd: "/",
      closeStdin: operation.kind === "read",
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes("supportsInteractiveExec") ||
        error.message.includes("interactive full-duplex"))
    ) {
      throw new WorkspaceFileAccessError("unsupported");
    }
    if (operation.kind === "write") {
      throw new WorkspaceFileAccessError("io", false);
    }
    throw error;
  }
  let terminalConfirmed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new WorkspaceFileAccessError("timeout", terminalConfirmed));
      closeQuietly(stream);
    }, timeoutMs);
  });
  try {
    const exchange = Promise.all([
      drainBounded(
        stream.stdout,
        HEADER_BYTES + (operation.kind === "read" ? amount : 0),
      ),
      drainBounded(stream.stderr, MAX_STDERR_BYTES),
      stream.wait().then((code) => {
        terminalConfirmed = Number.isInteger(code) && code >= 0 && code <= 255;
        if (!terminalConfirmed) throw protocolError();
        return code;
      }),
    ]);
    // A write() may synchronously fail before Promise.race is reached.
    void exchange.catch(() => {});
    if (operation.kind === "write") {
      for (let pos = 0; pos < amount; pos += STREAM_CHUNK_BYTES) {
        stream.write(operation.content.subarray(pos, pos + STREAM_CHUNK_BYTES));
      }
      stream.end();
    }
    const [stdout, stderr, code] = await Promise.race([exchange, timeout]);
    if (code !== 0) {
      if (stdout.length > 0) throw protocolError();
      throw new WorkspaceFileAccessError(EXIT_CODES[code] ?? "io");
    }
    if (
      stderr.length !== 0 ||
      stdout.length < HEADER_BYTES ||
      !stdout.subarray(0, MAGIC.length).equals(MAGIC)
    )
      throw protocolError();
    const declared = stdout.readBigUInt64BE(MAGIC.length);
    const body = stdout.subarray(HEADER_BYTES);
    if (operation.kind === "read") {
      if (declared !== BigInt(body.length) || body.length > amount)
        throw protocolError();
      return body;
    }
    if (declared !== BigInt(amount) || body.length !== 0) throw protocolError();
    return body;
  } catch (error) {
    const unsupported =
      error instanceof Error &&
      (error.message.includes("supportsInteractiveExec") ||
        error.message.includes("interactive full-duplex"));
    if (operation.kind === "write") {
      // The remote process may still be active after transport loss. Never
      // turn a cancellation request into proof of terminal completion.
      const code = unsupported
        ? "unsupported"
        : error instanceof WorkspaceFileAccessError
          ? error.code
          : "io";
      throw new WorkspaceFileAccessError(code, terminalConfirmed);
    }
    if (unsupported) throw new WorkspaceFileAccessError("unsupported");
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    closeQuietly(stream);
  }
}
