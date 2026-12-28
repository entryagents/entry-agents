import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
// Register before importing server-side modules so vanilla Bun remains isolated.
mock.module("server-only", () => ({}));
const realSandbox = await import("@entry-agents/sandbox");
const {
  WorkspaceFileAccessError,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  MAX_WORKSPACE_PREVIEW_BYTES,
} = realSandbox;
const { WorkspaceOperationBusyError } =
  await import("@/lib/sandbox/workspace-operation-lease");
const realLibSessionContext =
  await import("@/app/api/sessions/_lib/session-context");
const realDbSessions = await import("@/lib/db/sessions");
const realSandboxUtils = await import("@/lib/sandbox/utils");

type AuthResult =
  | {
      ok: true;
      userId: string;
    }
  | {
      ok: false;
      response: Response;
    };

type TestSandboxState = {
  type: string;
  sandboxId?: string;
};

type OwnedSessionResult =
  | {
      ok: true;
      sessionRecord: {
        id: string;
        userId: string;
        sandboxState: TestSandboxState | null;
      };
    }
  | {
      ok: false;
      response: Response;
    };

type TestStats = {
  isDirectory(): boolean;
  isFile(): boolean;
  size: number;
};

const connectCalls: TestSandboxState[] = [];
const secureReadCalls: Array<{ path: string; maxBytes: number }> = [];
const secureWriteCalls: Array<{ path: string; content: Buffer }> = [];
const leaseCalls: string[] = [];
let releaseCount = 0;
let secureCapability = true;
let writeError: Error | null = null;
let leaseError: Error | null = null;
let rawCalls = 0;
const updateCalls: Array<{
  sessionId: string;
  patch: Record<string, unknown>;
}> = [];

let authResult: AuthResult = { ok: true, userId: "user-1" };
let ownedSessionResult: OwnedSessionResult = {
  ok: true,
  sessionRecord: {
    id: "session-1",
    userId: "user-1",
    sandboxState: {
      type: "vercel",
      sandboxId: "sbx-1",
    },
  },
};
let connectSandboxError: Error | null = null;
let statImplementation: (path: string) => Promise<TestStats>;
let binaryFixture: Buffer | null = null;
let readFileImplementation: (
  path: string,
  encoding: "utf-8",
) => Promise<string>;

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: async () => authResult,
  requireOwnedSessionWithSandboxGuard: async () => ownedSessionResult,
}));

mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: async (sandboxState: TestSandboxState) => {
    if (connectSandboxError) throw connectSandboxError;
    connectCalls.push(sandboxState);
    const forbidden = () => {
      rawCalls++;
      throw new Error("Raw sandbox file path operation forbidden in API");
    };
    return {
      workingDirectory: "/workspace",
      stat: forbidden,
      readFile: forbidden,
      readFileBuffer: forbidden,
      writeFile: forbidden,
      ...(secureCapability
        ? {
            readWorkspaceFile: async (path: string, maxBytes: number) => {
              secureReadCalls.push({ path, maxBytes });
              const stats = await statImplementation(path);
              if (!stats.isFile()) throw new WorkspaceFileAccessError("unsafe");
              if (stats.size > maxBytes)
                throw new WorkspaceFileAccessError("too_large");
              return (
                binaryFixture ??
                Buffer.from(
                  await readFileImplementation(path, "utf-8"),
                  "utf-8",
                )
              );
            },
            writeWorkspaceFile: async (path: string, content: Buffer) => {
              secureWriteCalls.push({ path, content });
              if (writeError) throw writeError;
            },
          }
        : {}),
    };
  },
}));

mock.module("@/lib/sandbox/workspace-operation-lease", () => ({
  WorkspaceOperationBusyError,
  acquireWorkspaceOperation: async (_session: unknown, label: string) => {
    leaseCalls.push(label);
    if (leaseError) throw leaseError;
    return async () => {
      releaseCount++;
    };
  },
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  updateSession: async (sessionId: string, patch: Record<string, unknown>) => {
    updateCalls.push({ sessionId, patch });
  },
}));

mock.module("@/lib/sandbox/lifecycle", () => ({
  buildHibernatedLifecycleUpdate: () => ({ lifecycleState: "hibernated" }),
}));

mock.module("@/lib/sandbox/utils", () => ({
  ...realSandboxUtils,
  clearSandboxState: () => null,
  clearUnavailableSandboxState: () => null,
  hasRuntimeSandboxState: (state: TestSandboxState | null) =>
    Boolean(state?.sandboxId),
  isSandboxUnavailableError: (message: string) =>
    message.toLowerCase().includes("sandbox unavailable"),
}));

let routeImportVersion = 0;

async function loadRouteModule() {
  routeImportVersion += 1;
  return import(`./route?test=${routeImportVersion}`);
}

function createContext(sessionId = "session-1") {
  return {
    params: Promise.resolve({ sessionId }),
  };
}

describe("/api/sessions/[sessionId]/files/content", () => {
  beforeEach(() => {
    connectCalls.length = 0;
    secureReadCalls.length = 0;
    secureWriteCalls.length = 0;
    leaseCalls.length = 0;
    releaseCount = 0;
    secureCapability = true;
    writeError = null;
    leaseError = null;
    rawCalls = 0;
    updateCalls.length = 0;
    connectSandboxError = null;
    binaryFixture = null;
    authResult = { ok: true, userId: "user-1" };
    ownedSessionResult = {
      ok: true,
      sessionRecord: {
        id: "session-1",
        userId: "user-1",
        sandboxState: {
          type: "vercel",
          sandboxId: "sbx-1",
        },
      },
    };
    statImplementation = async () => ({
      isDirectory: () => false,
      isFile: () => true,
      size: 42,
    });
    readFileImplementation = async () => "export const answer = 42;\n";
  });

  test("returns auth failures from the session guard", async () => {
    authResult = {
      ok: false,
      response: Response.json({ error: "Not authenticated" }, { status: 401 }),
    };
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=apps/web/lib/test.ts",
      ),
      createContext(),
    );

    expect(response.status).toBe(401);
    expect(connectCalls).toHaveLength(0);
  });

  test("rejects invalid or traversing paths before connecting to the sandbox", async () => {
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=../secrets.txt",
      ),
      createContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("Invalid file path");
    expect(connectCalls).toHaveLength(0);
    expect(secureReadCalls).toHaveLength(0);
  });

  test("returns a normalized file preview for valid workspace files", async () => {
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=apps%5Cweb%5Clib%5Ctest%20file.ts",
      ),
      createContext(),
    );
    const body = (await response.json()) as {
      path: string;
      content: string;
      size: number;
      kind: string;
      mimeType: string;
    };

    expect(response.status).toBe(200);
    expect(body).toEqual({
      path: "apps/web/lib/test file.ts",
      content: "export const answer = 42;\n",
      size: Buffer.byteLength("export const answer = 42;\n"),
      kind: "text",
      mimeType: "text/plain",
    });
    expect(connectCalls).toEqual([
      {
        type: "vercel",
        sandboxId: "sbx-1",
      },
    ]);
    expect(secureReadCalls).toEqual([
      {
        path: "apps/web/lib/test file.ts",
        maxBytes: MAX_WORKSPACE_PREVIEW_BYTES,
      },
    ]);
    expect(rawCalls).toBe(0);
    expect(rawCalls).toBe(0);
  });

  test("returns an inline preview for supported binary files", async () => {
    statImplementation = async () => ({
      isDirectory: () => false,
      isFile: () => true,
      size: 4,
    });
    readFileImplementation = async () => "\0PNG";
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=images/logo.png",
      ),
      createContext(),
    );
    const body = (await response.json()) as {
      kind: string;
      mimeType: string;
      contentBase64: string;
    };

    expect(response.status).toBe(200);
    expect(body.kind).toBe("image");
    expect(body.mimeType).toBe("image/png");
    expect(body.contentBase64).toBe(Buffer.from("\0PNG").toString("base64"));
  });

  test("returns exact private MP4 preview bytes and authenticated download", async () => {
    // Supply the locally rendered MP4 for the full delivery smoke test. In
    // ordinary CI the binary transport contract does not require FFmpeg.
    const fixturePath = process.env.ENTRY_VIDEO_TEST_LOCAL_MP4;
    const bytes = fixturePath
      ? readFileSync(fixturePath)
      : Buffer.from([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109]);
    binaryFixture = bytes;
    statImplementation = async () => ({
      isDirectory: () => false,
      isFile: () => true,
      size: bytes.length,
    });
    const { GET } = await loadRouteModule();
    const url =
      "http://localhost/api/sessions/session-1/files/content?path=video/output/preview.mp4";
    const preview = await GET(new Request(url), createContext());
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Cache-Control")).toContain("private");
    const body = (await preview.json()) as {
      kind: string;
      mimeType: string;
      size: number;
      contentBase64: string;
    };
    expect(body).toMatchObject({
      kind: "video",
      mimeType: "video/mp4",
      size: bytes.length,
    });
    expect(Buffer.from(body.contentBase64, "base64").equals(bytes)).toBe(true);

    const download = await GET(
      new Request(url + "&download=1"),
      createContext(),
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("Cache-Control")).toBe("no-store");
    expect(download.headers.get("Content-Type")).toBe("video/mp4");
    expect(download.headers.get("Content-Disposition")).toBe(
      'attachment; filename="preview.mp4"',
    );
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);

    authResult = {
      ok: false,
      response: Response.json({ error: "Not authenticated" }, { status: 401 }),
    };
    expect(
      (await GET(new Request(url + "&download=1"), createContext())).status,
    ).toBe(401);
    expect(connectCalls).toHaveLength(2);
    expect(secureReadCalls.map((call) => call.maxBytes)).toEqual([
      MAX_WORKSPACE_PREVIEW_BYTES,
      MAX_WORKSPACE_DOWNLOAD_BYTES,
    ]);
    expect(rawCalls).toBe(0);
  });

  test("rejects directories instead of trying to read them", async () => {
    statImplementation = async () => ({
      isDirectory: () => true,
      isFile: () => false,
      size: 0,
    });
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=apps/web/components",
      ),
      createContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("Only regular workspace files can be opened");
    expect(rawCalls).toBe(0);
  });

  test("returns not found when the file is missing", async () => {
    statImplementation = async () => {
      throw new WorkspaceFileAccessError("missing");
    };
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=apps/web/lib/missing.ts",
      ),
      createContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expect(body.error).toBe("File not found");
    expect(rawCalls).toBe(0);
  });

  test("marks the session hibernated when the sandbox is unavailable", async () => {
    connectSandboxError = new Error("sandbox unavailable: connection closed");
    const { GET } = await loadRouteModule();

    const response = await GET(
      new Request(
        "http://localhost/api/sessions/session-1/files/content?path=apps/web/lib/test.ts",
      ),
      createContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toBe("Sandbox is unavailable. Please resume sandbox.");
    expect(updateCalls).toEqual([
      {
        sessionId: "session-1",
        patch: {
          sandboxState: null,
          lifecycleState: "hibernated",
        },
      },
    ]);
  });
  test("unsupported provider file capability fails closed with no raw fallback", async () => {
    secureCapability = false;
    const { GET, PUT } = await loadRouteModule();
    const url = "http://localhost/api/sessions/session-1/files/content";
    expect(
      (await GET(new Request(url + "?path=docs/a"), createContext())).status,
    ).toBe(503);
    expect(
      (
        await PUT(
          new Request(url, {
            method: "PUT",
            body: JSON.stringify({ path: "docs/a", content: "x" }),
          }),
          createContext(),
        )
      ).status,
    ).toBe(503);
    expect(rawCalls).toBe(0);
    expect(releaseCount).toBe(1);
  });

  test("owned-session guard rejects read and write before adapter operations", async () => {
    ownedSessionResult = {
      ok: false,
      response: Response.json({ error: "Not found" }, { status: 404 }),
    };
    const { GET, PUT } = await loadRouteModule();
    const url = "http://localhost/api/sessions/session-1/files/content";
    expect(
      (await GET(new Request(url + "?path=docs/a"), createContext())).status,
    ).toBe(404);
    expect(
      (
        await PUT(
          new Request(url, {
            method: "PUT",
            body: JSON.stringify({ path: "docs/a", content: "x" }),
          }),
          createContext(),
        )
      ).status,
    ).toBe(404);
    expect(connectCalls).toHaveLength(0);
    expect(leaseCalls).toHaveLength(0);
  });

  test("independent host read limit and exact byte validator prevent false success", async () => {
    const { GET } = await loadRouteModule();
    const url =
      "http://localhost/api/sessions/session-1/files/content?path=docs/a";
    binaryFixture = Buffer.alloc(MAX_WORKSPACE_PREVIEW_BYTES + 1);
    expect((await GET(new Request(url), createContext())).status).toBe(413);
    binaryFixture = Buffer.from("first");
    const first = await GET(new Request(url), createContext());
    const etag = first.headers.get("ETag")!;
    expect(first.status).toBe(200);
    expect(
      (
        await GET(
          new Request(url, { headers: { "if-none-match": etag } }),
          createContext(),
        )
      ).status,
    ).toBe(304);
    binaryFixture = Buffer.from("other");
    const changed = await GET(
      new Request(url, { headers: { "if-none-match": etag } }),
      createContext(),
    );
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
    expect(rawCalls).toBe(0);
  });

  test("download has separate bounded size and safe filename headers", async () => {
    const { GET } = await loadRouteModule();
    const url =
      "http://localhost/api/sessions/session-1/files/content?download=1&path=";
    statImplementation = async () => ({
      isFile: () => true,
      isDirectory: () => false,
      size: MAX_WORKSPACE_DOWNLOAD_BYTES + 1,
    });
    expect(
      (await GET(new Request(url + "big.bin"), createContext())).status,
    ).toBe(413);
    statImplementation = async () => ({
      isFile: () => true,
      isDirectory: () => false,
      size: 3,
    });
    binaryFixture = Buffer.from([0, 1, 255]);
    const response = await GET(
      new Request(url + encodeURIComponent("weird\nfile-é.bin")),
      createContext(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).not.toContain("\n");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(
      Buffer.from(await response.arrayBuffer()).equals(binaryFixture),
    ).toBe(true);
  });

  test("PUT uses exact relative bytes under lease and refuses oversized input", async () => {
    const { PUT } = await loadRouteModule();
    const url = "http://localhost/api/sessions/session-1/files/content";
    const response = await PUT(
      new Request(url, {
        method: "PUT",
        body: JSON.stringify({
          path: "docs/example.txt",
          content: "fixture ✓",
        }),
      }),
      createContext(),
    );
    expect(response.status).toBe(200);
    expect(secureWriteCalls).toEqual([
      { path: "docs/example.txt", content: Buffer.from("fixture ✓") },
    ]);
    expect(leaseCalls).toEqual(["file-edit"]);
    expect(releaseCount).toBe(1);
    const oversize = await PUT(
      new Request(url, {
        method: "PUT",
        body: JSON.stringify({
          path: "docs/example.txt",
          content: "x".repeat(MAX_WORKSPACE_PREVIEW_BYTES + 1),
        }),
      }),
      createContext(),
    );
    expect(oversize.status).toBe(413);
    expect(secureWriteCalls).toHaveLength(1);
    const unbounded = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new Uint8Array(MAX_WORKSPACE_PREVIEW_BYTES * 6 + 65_537),
        );
        controller.close();
      },
    });
    const request = new Request(url, {
      method: "PUT",
      body: unbounded,
      duplex: "half",
    } as RequestInit);
    expect((await PUT(request, createContext())).status).toBe(413);
    expect(leaseCalls).toHaveLength(1);
  });

  test("confirmed writer rejection releases lease, uncertain writer does not clear it", async () => {
    const { PUT } = await loadRouteModule();
    const url = "http://localhost/api/sessions/session-1/files/content";
    const req = () =>
      new Request(url, {
        method: "PUT",
        body: JSON.stringify({ path: "docs/a", content: "x" }),
      });
    writeError = new WorkspaceFileAccessError("unsafe", true);
    expect((await PUT(req(), createContext())).status).toBe(400);
    expect(releaseCount).toBe(1);
    writeError = new WorkspaceFileAccessError("timeout", false);
    const uncertain = await PUT(req(), createContext());
    expect(uncertain.status).toBe(503);
    expect(releaseCount).toBe(1);
    expect(updateCalls).toHaveLength(0);
    expect(rawCalls).toBe(0);
  });
  test("busy workspace lease blocks PUT before sandbox connection", async () => {
    leaseError = new WorkspaceOperationBusyError();
    const { PUT } = await loadRouteModule();
    const response = await PUT(
      new Request("http://localhost/api/sessions/session-1/files/content", {
        method: "PUT",
        body: JSON.stringify({ path: "docs/a", content: "x" }),
      }),
      createContext(),
    );
    expect(response.status).toBe(409);
    expect(connectCalls).toHaveLength(0);
    expect(releaseCount).toBe(0);
  });
});
