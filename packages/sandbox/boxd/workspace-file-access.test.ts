import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { WORKSPACE_FILE_HELPER } from "./workspace-file-helper.ts";
import {
  runWorkspaceFileOperation,
  type WorkspaceFileStream,
  type WorkspaceFileStreamFactory,
} from "./workspace-file-transport.ts";
import { WorkspaceFileAccessError } from "../workspace-file-access.ts";
import { BoxdSandbox } from "./sandbox.ts";
import type { Boxd } from "@boxd-sh/sdk";

const magic = Buffer.from("ENTRYFS1");

function frame(body: Buffer, declared = body.length): Buffer {
  const header = Buffer.alloc(16);
  magic.copy(header);
  header.writeBigUInt64BE(BigInt(declared), 8);
  return Buffer.concat([header, body]);
}

describe("kernel-confined workspace file helper (local synthetic files)", () => {
  let scratch: string;
  let workspace: string;
  let neighbor: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "entry-confined-file-test-"));
    workspace = join(scratch, "workspace");
    neighbor = join(scratch, "neighbor");
    mkdirSync(workspace);
    mkdirSync(neighbor);
    mkdirSync(join(workspace, "docs"));
    writeFileSync(join(workspace, "docs", "sample.txt"), "fixture");
    writeFileSync(join(neighbor, "dummy.txt"), "outside synthetic fixture");
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  function invoke(
    operation: "read" | "write",
    path: string,
    amount: number,
    input?: Buffer,
    root = workspace,
  ) {
    return spawnSync(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-c",
        WORKSPACE_FILE_HELPER,
        operation,
        root,
        path,
        String(amount),
      ],
      {
        input,
        timeout: 3_000,
        maxBuffer: 1024 * 1024,
      },
    );
  }

  test("reads byte-exact regular files, empty content and enforces actual size", () => {
    const bytes = Buffer.from([0, 34, 255, 10, 20]);
    writeFileSync(join(workspace, "docs", "binary.bin"), bytes);
    const result = invoke("read", "docs/binary.bin", bytes.length);
    expect(result.status).toBe(0);
    expect(result.stdout.equals(frame(bytes))).toBe(true);
    const tooLarge = invoke("read", "docs/binary.bin", bytes.length - 1);
    expect(tooLarge.status).toBe(12);
    expect(tooLarge.stdout.length).toBe(0);
    writeFileSync(join(workspace, "empty"), "");
    expect(
      invoke("read", "empty", 0).stdout.equals(frame(Buffer.alloc(0))),
    ).toBe(true);
    expect(invoke("read", "not-found", 10).status).toBe(10);
  });

  test("writes exact contents to existing regular inode and allows exclusive new regular file", () => {
    const path = join(workspace, "docs", "sample.txt");
    chmodSync(path, 0o640);
    const before = statSync(path);
    const bytes = Buffer.from("updated ✓");
    const edited = invoke("write", "docs/sample.txt", bytes.length, bytes);
    expect(edited.status).toBe(0);
    expect(edited.stdout.equals(frame(Buffer.alloc(0), bytes.length))).toBe(
      true,
    );
    expect(readFileSync(path)).toEqual(bytes);
    const after = statSync(path);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    const created = invoke("write", "docs/new.txt", 0, Buffer.alloc(0));
    expect(created.status).toBe(0);
    expect(readFileSync(join(workspace, "docs", "new.txt")).length).toBe(0);
    expect(invoke("write", "missing/new.txt", 0, Buffer.alloc(0)).status).toBe(
      10,
    );
  });

  test("actual local helper flows end-to-end through Boxd adapter's bounded stream contract", async () => {
    let rawCalls = 0;
    const forbidden = () => {
      rawCalls++;
      throw new Error("Raw operation not permitted");
    };
    const factory: WorkspaceFileStreamFactory = (options) => {
      const child = spawn(options.command[0]!, options.command.slice(1), {
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const terminal = new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code === null)
            reject(new Error("Local helper ended without exit receipt"));
          else resolve(code);
        });
      });
      if (options.closeStdin) child.stdin.end();
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        write: (chunk) => {
          child.stdin.write(chunk);
        },
        end: () => {
          child.stdin.end();
        },
        wait: () => terminal,
        close: () => {
          if (child.exitCode === null) child.kill();
        },
      };
    };
    const client = {
      machines: {
        streamExec: (
          _id: string,
          options: Parameters<WorkspaceFileStreamFactory>[0],
        ) => factory(options),
        exec: forbidden,
        files: { download: forbidden, upload: forbidden },
      },
    } as unknown as Boxd;
    const sandbox = new BoxdSandbox(client, "fixture-vm", "fixture", {
      workingDirectory: workspace,
    });
    expect(
      (await sandbox.readWorkspaceFile("docs/sample.txt", 16)).toString("utf8"),
    ).toBe("fixture");
    const next = Buffer.from("new exact bytes ✓");
    await sandbox.writeWorkspaceFile("docs/sample.txt", next);
    expect(
      (await sandbox.readWorkspaceFile("docs/sample.txt", 64)).equals(next),
    ).toBe(true);
    expect(
      readFileSync(join(workspace, "docs", "sample.txt")).equals(next),
    ).toBe(true);
    expect(rawCalls).toBe(0);
  });

  test("partial or excess declared input leaves original unchanged", () => {
    expect(
      invoke("write", "docs/sample.txt", 5, Buffer.from("abc")).status,
    ).toBe(15);
    expect(
      invoke("write", "docs/sample.txt", 2, Buffer.from("abc")).status,
    ).toBe(15);
    expect(readFileSync(join(workspace, "docs", "sample.txt"), "utf8")).toBe(
      "fixture",
    );
  });

  test("rejects link, directory and non-regular paths without accessing dummy outside file", () => {
    // Synthetic adjacent fixture only; no real secrets, provider or production data.
    symlinkSync(neighbor, join(workspace, "linked-folder"));
    symlinkSync(
      join(workspace, "docs", "sample.txt"),
      join(workspace, "linked-file"),
    );
    linkSync(
      join(workspace, "docs", "sample.txt"),
      join(workspace, "hardlink"),
    );
    mkdirSync(join(workspace, "folder"));
    const fifo = spawnSync("mkfifo", [join(workspace, "queue")]);
    expect(fifo.status).toBe(0);
    for (const path of [
      "linked-folder/dummy.txt",
      "linked-file",
      "hardlink",
      "folder",
      "queue",
    ]) {
      expect(invoke("read", path, 50).status).toBe(11);
      expect(invoke("write", path, 3, Buffer.from("abc")).status).toBe(11);
    }
    expect(readFileSync(join(neighbor, "dummy.txt"), "utf8")).toBe(
      "outside synthetic fixture",
    );
    const alias = join(scratch, "workspace-alias");
    symlinkSync(workspace, alias);
    expect(invoke("read", "docs/sample.txt", 50, undefined, alias).status).toBe(
      11,
    );
  });
});

async function* queue(...parts: Uint8Array[]) {
  yield* parts;
}

function fakeStream(
  stdout: Uint8Array[],
  options: {
    code?: number;
    stderr?: Uint8Array[];
    wait?: Promise<number>;
  } = {},
) {
  const writes: Buffer[] = [];
  let ended = 0;
  let closed = 0;
  const stream: WorkspaceFileStream = {
    stdout: queue(...stdout),
    stderr: queue(...(options.stderr ?? [])),
    write(chunk) {
      writes.push(Buffer.from(chunk));
    },
    end() {
      ended++;
    },
    wait: () => options.wait ?? Promise.resolve(options.code ?? 0),
    close() {
      closed++;
    },
  };
  return {
    stream,
    writes,
    get ended() {
      return ended;
    },
    get closed() {
      return closed;
    },
  };
}

describe("bounded file transport", () => {
  test("uses fixed argv and raw byte frames, not shell interpolation or path transfers", async () => {
    const bytes = Buffer.from([0, 128, 255, 10]);
    const encoded = frame(bytes);
    const mock = fakeStream([encoded.subarray(0, 7), encoded.subarray(7)]);
    let params: Parameters<WorkspaceFileStreamFactory>[0] | undefined;
    const result = await runWorkspaceFileOperation(
      (options) => {
        params = options;
        return mock.stream;
      },
      "/fixture/root",
      "docs/file name.bin",
      { kind: "read", maxBytes: 4 },
    );
    expect(result).toEqual(bytes);
    expect(params?.command[0]).toBe("/usr/bin/python3");
    expect(params?.command.at(-2)).toBe("docs/file name.bin");
    expect(params?.cwd).toBe("/");
    expect(params?.closeStdin).toBe(true);
    expect(mock.closed).toBe(1);
    expect(mock.writes.length).toBe(0);
  });

  test("rejects invalid framing, oversized responses and helper exits", async () => {
    for (const stdout of [
      Buffer.from("not framed"),
      frame(Buffer.from("x"), 2),
      frame(Buffer.from("12345")),
      Buffer.concat([frame(Buffer.from("x")), Buffer.from("extra")]),
    ]) {
      const mock = fakeStream([stdout]);
      await expect(
        runWorkspaceFileOperation(() => mock.stream, "/fixture", "file", {
          kind: "read",
          maxBytes: 4,
        }),
      ).rejects.toMatchObject({ code: "protocol" });
      expect(mock.closed).toBe(1);
    }
    const missing = fakeStream([], { code: 10 });
    await expect(
      runWorkspaceFileOperation(() => missing.stream, "/fixture", "file", {
        kind: "read",
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: "missing" });
    const unsupported = fakeStream([], { code: 13 });
    await expect(
      runWorkspaceFileOperation(() => unsupported.stream, "/fixture", "file", {
        kind: "read",
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  test("caps writes, chunks stdin and requires the exact terminal acknowledgement", async () => {
    const bytes = Buffer.alloc(130_000, 7);
    const mock = fakeStream([frame(Buffer.alloc(0), bytes.length)]);
    await runWorkspaceFileOperation(() => mock.stream, "/fixture", "file", {
      kind: "write",
      content: bytes,
    });
    expect(Buffer.concat(mock.writes)).toEqual(bytes);
    expect(mock.writes.every((chunk) => chunk.length <= 64 * 1024)).toBe(true);
    expect(mock.ended).toBe(1);
    const wrong = fakeStream([frame(Buffer.alloc(0), 9)]);
    await expect(
      runWorkspaceFileOperation(() => wrong.stream, "/fixture", "file", {
        kind: "write",
        content: bytes,
      }),
    ).rejects.toMatchObject({ code: "protocol", terminalConfirmed: true });
    let called = false;
    await expect(
      runWorkspaceFileOperation(
        () => {
          called = true;
          return mock.stream;
        },
        "/fixture",
        "file",
        { kind: "write", content: Buffer.alloc(5_000_001) },
      ),
    ).rejects.toMatchObject({ code: "too_large", terminalConfirmed: true });
    expect(called).toBe(false);
  });

  test("retains uncertain write classification when transport lacks terminal receipt", async () => {
    const hanging = fakeStream([], { wait: new Promise(() => {}) });
    await expect(
      runWorkspaceFileOperation(
        () => hanging.stream,
        "/fixture",
        "file",
        { kind: "write", content: Buffer.from("x") },
        10,
      ),
    ).rejects.toMatchObject({ code: "timeout", terminalConfirmed: false });
    expect(hanging.closed).toBeGreaterThan(0);
    const malformed = fakeStream([Buffer.alloc(1024)], {
      wait: new Promise(() => {}),
    });
    await expect(
      runWorkspaceFileOperation(() => malformed.stream, "/fixture", "file", {
        kind: "write",
        content: Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: "protocol", terminalConfirmed: false });
    expect(malformed.closed).toBe(1);
  });

  test("Boxd capability never falls back to generic exec/raw file transfer", async () => {
    let rawCalls = 0;
    const forbidden = () => {
      rawCalls++;
      throw new Error("raw operation forbidden");
    };
    const client = {
      machines: {
        exec: forbidden,
        files: { download: forbidden, upload: forbidden },
      },
    } as unknown as Boxd;
    const sandbox = new BoxdSandbox(client, "fixture-vm", "fixture");
    await expect(
      sandbox.readWorkspaceFile("docs/a", 10),
    ).rejects.toBeInstanceOf(WorkspaceFileAccessError);
    await expect(
      sandbox.writeWorkspaceFile("docs/a", Buffer.from("x")),
    ).rejects.toMatchObject({ code: "unsupported", terminalConfirmed: true });
    expect(rawCalls).toBe(0);
  });
});
