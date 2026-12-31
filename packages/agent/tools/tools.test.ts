import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as realAiModule from "ai";
import type { ToolNeedsApprovalFunction } from "./utils";
import { wrapExternalFileContent } from "./content-boundary";

const sandboxRegistry = new Map<string, Record<string, unknown>>();

mock.module("ai", () => {
  class MockToolLoopAgent {
    constructor(_config: unknown) {}

    stream() {
      throw new Error(
        "MockToolLoopAgent.stream should not be called in this test",
      );
    }
  }

  const gateway = (modelId: string) => ({ modelId });

  return {
    // Spread the real module first so exports this mock does not override
    // stay available: bun's mock.module is global for the whole `bun test`
    // process, so a partial mock here would replace "ai" for every file
    // loaded afterwards.
    ...realAiModule,
    tool: <T extends Record<string, unknown>>(definition: T) => definition,
    gateway,
    stepCountIs: (count: number) => ({ count }),
    ToolLoopAgent: MockToolLoopAgent,
    // Needed because some tool modules transitively import
    // ../models (sharedProvider), which destructures these from "ai"
    // at module top-level -- missing here fails the whole import even
    // though this test never exercises that code path directly.
    defaultSettingsMiddleware: (_settings: unknown) => ({
      kind: "default-settings-middleware",
    }),
    wrapLanguageModel: ({ model }: { model: unknown }) => model,
    getToolName: (part: { toolName?: string; type?: string }) => {
      if (part.toolName) {
        return part.toolName;
      }

      if (typeof part.type === "string" && part.type.startsWith("tool-")) {
        return part.type.slice(5);
      }

      return "";
    },
    isToolUIPart: (part: unknown) => {
      if (!part || typeof part !== "object") {
        return false;
      }

      const candidate = part as { type?: unknown };
      return (
        typeof candidate.type === "string" && candidate.type.startsWith("tool-")
      );
    },
  };
});

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: async (state: { sandboxId?: string }) => {
    if (!state.sandboxId) {
      throw new Error("Missing sandboxId in test sandbox state.");
    }

    const sandbox = sandboxRegistry.get(state.sandboxId);
    if (!sandbox) {
      throw new Error(`Unknown test sandbox: ${state.sandboxId}`);
    }

    return sandbox;
  },
  tryConnectVercelSandboxDirect: async () => null,
}));

const { askUserQuestionTool } = await import("./ask-user-question");
const { bashTool, commandNeedsApproval } = await import("./bash");
const { MAX_BODY_LENGTH, isAllowedWebUrl, webFetchTool } =
  await import("./fetch");
const { globTool } = await import("./glob");
const { grepTool } = await import("./grep");
const { readFileTool } = await import("./read");
const { hashFileContent } = await import("./read-ceilings");
const { skillTool } = await import("./skill");
const { taskTool } = await import("./task");
const { todoWriteTool } = await import("./todo");
const { editFileTool, writeFileTool } = await import("./write");
const { buildSystemPrompt } = await import("../system-prompt");

function createContext(sandbox: Record<string, unknown>) {
  const sandboxId = `sandbox-${sandboxRegistry.size + 1}`;
  sandboxRegistry.set(sandboxId, sandbox);

  return {
    sandbox: {
      state: { type: "vercel" as const, sandboxId },
      workingDirectory:
        typeof sandbox.workingDirectory === "string"
          ? sandbox.workingDirectory
          : "/repo",
    },
    approval: {},
    model: "test-model",
  };
}

function executionOptions(experimental_context?: unknown) {
  return {
    toolCallId: "tool-call-1",
    messages: [],
    experimental_context,
  };
}

async function getNeedsApprovalResult<TArgs>(
  needsApproval: boolean | ToolNeedsApprovalFunction<TArgs> | undefined,
  args: TArgs,
  experimental_context: unknown,
) {
  if (typeof needsApproval === "function") {
    return await Promise.resolve(
      needsApproval(args, executionOptions(experimental_context)),
    );
  }
  return needsApproval ?? false;
}

async function createFsSandbox() {
  const workingDirectory = await mkdtemp(path.join(tmpdir(), "agent-tools-"));

  const sandbox = {
    workingDirectory,
    stat: (filePath: string) => stat(filePath),
    readFile: (filePath: string, encoding: BufferEncoding) =>
      readFile(filePath, { encoding }),
    writeFile: (filePath: string, content: string, encoding: BufferEncoding) =>
      writeFile(filePath, content, { encoding }),
    mkdir: (dirPath: string, options: { recursive: boolean }) =>
      mkdir(dirPath, options),
  };

  return { sandbox, workingDirectory };
}

describe("tools execute behavior", () => {
  test("readFileTool returns numbered lines for offset/limit", async () => {
    const { sandbox, workingDirectory } = await createFsSandbox();
    const filePath = path.join(workingDirectory, "notes.txt");
    await writeFile(filePath, "line-1\nline-2\nline-3", "utf-8");

    const result = await readFileTool().execute?.(
      { filePath, offset: 2, limit: 2 },
      executionOptions(createContext(sandbox)),
    );

    expect(result).toEqual({
      success: true,
      path: "notes.txt",
      totalLines: 3,
      startLine: 2,
      endLine: 3,
      // Read-gate state hash of the FULL file content (read-state.ts)
      contentHash: hashFileContent("line-1\nline-2\nline-3"),
      // File content is wrapped in a prompt-injection boundary
      // (upstream #875); the numbered lines live inside it.
      content: wrapExternalFileContent("notes.txt", "2: line-2\n3: line-3"),
    });
  });

  test("readFileTool rejects reading directories", async () => {
    const { sandbox, workingDirectory } = await createFsSandbox();

    const result = await readFileTool().execute?.(
      { filePath: workingDirectory },
      executionOptions(createContext(sandbox)),
    );

    expect(result).toEqual({
      success: false,
      error: "Cannot read a directory. Use glob or ls command instead.",
    });
  });

  test("readFileTool requires approval for dotenv files", async () => {
    const baseContext = {
      sandbox: { workingDirectory: "/repo" },
      model: "test-model",
    };

    const dotenvApproval = await getNeedsApprovalResult(
      readFileTool().needsApproval,
      { filePath: ".env.local" },
      baseContext,
    );
    expect(dotenvApproval).toBe(true);

    const nestedDotenvApproval = await getNeedsApprovalResult(
      readFileTool().needsApproval,
      { filePath: "apps/web/.env.example" },
      baseContext,
    );
    expect(nestedDotenvApproval).toBe(true);

    const regularFileApproval = await getNeedsApprovalResult(
      readFileTool().needsApproval,
      { filePath: "README.md" },
      baseContext,
    );
    expect(regularFileApproval).toBe(false);
  });

  test("writeFileTool creates parent directories and writes content", async () => {
    const { sandbox, workingDirectory } = await createFsSandbox();
    const relativePath = "nested/output.txt";

    const result = await writeFileTool().execute?.(
      { filePath: relativePath, content: "hello" },
      executionOptions(createContext(sandbox)),
    );

    const expectedPath = path.join(workingDirectory, relativePath);
    const written = await readFile(expectedPath, "utf-8");

    expect(written).toBe("hello");
    expect(result).toEqual({
      success: true,
      path: relativePath,
      contentHash: hashFileContent("hello"),
      bytesWritten: 5,
    });
  });

  test("editFileTool rejects ambiguous replacement unless replaceAll is true", async () => {
    const { sandbox, workingDirectory } = await createFsSandbox();
    const filePath = path.join(workingDirectory, "src.txt");
    await writeFile(filePath, "alpha\nalpha\nomega", "utf-8");

    // Read gate (read-state.ts): edits require a prior read of the
    // current on-disk content. One shared context so the read counts.
    const context = createContext(sandbox);
    await readFileTool().execute?.({ filePath }, executionOptions(context));

    const result = await editFileTool().execute?.(
      { filePath, oldString: "alpha", newString: "beta" },
      executionOptions(context),
    );

    expect(result).toEqual({
      success: false,
      error:
        "oldString found 2 times. Use replaceAll=true or provide more context to make it unique.",
    });
  });

  test("editFileTool replaces all matches and reports first start line", async () => {
    const { sandbox, workingDirectory } = await createFsSandbox();
    const filePath = path.join(workingDirectory, "src.txt");
    await writeFile(filePath, "alpha\nalpha\nomega", "utf-8");

    // Read gate (read-state.ts): edits require a prior read of the
    // current on-disk content. One shared context so the read counts.
    const context = createContext(sandbox);
    await readFileTool().execute?.({ filePath }, executionOptions(context));

    const result = await editFileTool().execute?.(
      { filePath, oldString: "alpha", newString: "beta", replaceAll: true },
      executionOptions(context),
    );

    const content = await readFile(filePath, "utf-8");
    expect(content).toBe("beta\nbeta\nomega");
    expect(result).toEqual({
      success: true,
      path: "src.txt",
      contentHash: hashFileContent("beta\nbeta\nomega"),
      replacements: 2,
      startLine: 1,
    });
  });

  test("grepTool parses grep output and truncates long content", async () => {
    let executedCommand = "";
    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        executedCommand = command;
        return {
          success: true,
          exitCode: 0,
          stdout:
            "/repo/src/a.ts:12:match-a\n/repo/src/b.ts:7:" + "x".repeat(300),
          stderr: "",
        };
      },
    };

    const result = await grepTool().execute?.(
      {
        pattern: "match",
        path: "src",
        glob: "*.ts",
        caseSensitive: false,
      },
      executionOptions(createContext(sandbox)),
    );

    expect(executedCommand).toContain("--include='*.ts'");
    expect(executedCommand).toContain(" -i ");
    expect(result).toMatchObject({
      success: true,
      pattern: "match",
      matchCount: 2,
      filesWithMatches: 2,
    });

    const firstMatch =
      result && typeof result === "object" && "matches" in result
        ? (result.matches as Array<{ file: string; content: string }>)[0]
        : undefined;
    const secondMatch =
      result && typeof result === "object" && "matches" in result
        ? (result.matches as Array<{ file: string; content: string }>)[1]
        : undefined;

    expect(firstMatch?.file).toBe("src/a.ts");
    expect(secondMatch?.content.length).toBe(200);
  });

  test("globTool parses find output into sorted file metadata", async () => {
    let executedCommand = "";
    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        executedCommand = command;
        return {
          success: true,
          exitCode: 0,
          stdout:
            "1700000000\t12\t/repo/src/a.ts\n1690000000\t20\t/repo/src/b.ts",
          stderr: "",
        };
      },
    };

    const result = await globTool().execute?.(
      { pattern: "src/**/*.ts", path: ".", limit: 2 },
      executionOptions(createContext(sandbox)),
    );

    expect(executedCommand).toContain("head -n 2");
    expect(executedCommand).toContain("-name '*.ts'");
    expect(result).toEqual({
      success: true,
      pattern: "src/**/*.ts",
      baseDir: "src",
      count: 2,
      files: [
        {
          path: "src/a.ts",
          size: 12,
          modifiedAt: "2023-11-14T22:13:20.000Z",
        },
        {
          path: "src/b.ts",
          size: 20,
          modifiedAt: "2023-07-22T04:26:40.000Z",
        },
      ],
    });
  });

  async function collectBashOutputs(
    input: Parameters<NonNullable<ReturnType<typeof bashTool>["execute"]>>[0],
    options: Parameters<NonNullable<ReturnType<typeof bashTool>["execute"]>>[1],
  ) {
    const result = bashTool().execute?.(input, options);
    if (!result) {
      throw new Error("bashTool.execute returned undefined");
    }
    const items: unknown[] = [];
    if (
      typeof result === "object" &&
      result !== null &&
      Symbol.asyncIterator in result
    ) {
      for await (const chunk of result as AsyncIterable<unknown>) {
        items.push(chunk);
      }
      return { items, final: items[items.length - 1] };
    }
    const single = await result;
    return { items: [single], final: single };
  }

  test("bashTool handles detached and non-detached execution", async () => {
    const noDetachSandbox = {
      workingDirectory: "/repo",
      exec: async () => ({
        success: true,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        truncated: true,
      }),
    };

    const { final: detachedUnsupported } = await collectBashOutputs(
      { command: "npm run dev", detached: true },
      executionOptions(createContext(noDetachSandbox)),
    );

    expect(detachedUnsupported).toEqual({
      success: false,
      exitCode: null,
      stdout: "",
      stderr:
        "Detached mode is not supported in this sandbox environment. Only cloud sandboxes support background processes.",
    });

    const detachedSandbox = {
      ...noDetachSandbox,
      execDetached: async () => ({ commandId: "cmd-1" }),
    };

    const { final: detachedResult } = await collectBashOutputs(
      { command: "npm run dev", detached: true },
      executionOptions(createContext(detachedSandbox)),
    );

    expect(detachedResult).toEqual({
      success: true,
      exitCode: null,
      stdout:
        "Background task started (command ID: cmd-1, log: /tmp/entry_pids/cmd-1.log). Continue with other work — you will be automatically reminded with the exit code and output tail as soon as it finishes, or inspect live output anytime via process_status.",
      stderr: "",
      backgroundTaskId: "cmd-1",
      logPath: "/tmp/entry_pids/cmd-1.log",
    });

    const { final: normalResult } = await collectBashOutputs(
      { command: "ls" },
      executionOptions(createContext(noDetachSandbox)),
    );

    expect(normalResult).toEqual({
      success: true,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      truncated: true,
      hint: "Tip: use the `dir_list` tool instead of bash `ls`.",
    });
  });

  test("bashTool clamps timeout_ms to 210,000ms and preserves partial output on timeout", async () => {
    let seenTimeoutMs = 0;
    const timeoutSandbox = {
      workingDirectory: "/repo",
      exec: async (
        _cmd: string,
        _cwd: string,
        timeoutMs: number,
        _opts?: unknown,
      ) => {
        seenTimeoutMs = timeoutMs;
        return {
          success: false,
          exitCode: null,
          stdout: "installing packages...",
          stderr: "Command timed out after 210s.",
          truncated: false,
          timedOut: true,
        };
      },
    };

    const { final } = await collectBashOutputs(
      { command: "bun install", timeout_ms: 900_000 },
      executionOptions(createContext(timeoutSandbox)),
    );

    expect(seenTimeoutMs).toBe(210_000);
    expect(final).toMatchObject({
      success: false,
      exitCode: null,
      stdout: "installing packages...",
      stderr: "Command timed out after 210s.",
      timedOut: true,
    });
  });

  test("bashTool streams preliminary stdout/stderr updates before returning final output", async () => {
    const streamingSandbox = {
      workingDirectory: "/repo",
      exec: async (
        _cmd: string,
        _cwd: string,
        _timeoutMs: number,
        opts?: {
          onOutput?: (update: {
            stdout: string;
            stderr: string;
            elapsedMs: number;
          }) => void;
        },
      ) => {
        opts?.onOutput?.({ stdout: "chunk-1\n", stderr: "", elapsedMs: 50 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          success: true,
          exitCode: 0,
          stdout: "chunk-1\nchunk-2\n",
          stderr: "",
          truncated: false,
        };
      },
    };

    const { items, final } = await collectBashOutputs(
      { command: "bun run build" },
      executionOptions(createContext(streamingSandbox)),
    );

    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items[0]).toMatchObject({
      success: true,
      exitCode: null,
      stdout: "chunk-1\n",
    });
    expect(final).toMatchObject({
      success: true,
      exitCode: 0,
      stdout: "chunk-1\nchunk-2\n",
    });
  });

  test("commandNeedsApproval flags curl, rm -rf, and dotenv commands", () => {
    expect(commandNeedsApproval("ls -la")).toBe(false);
    expect(commandNeedsApproval("git status --short")).toBe(false);
    expect(commandNeedsApproval("npm install")).toBe(false);
    expect(commandNeedsApproval("bun install")).toBe(false);
    expect(commandNeedsApproval("custom-command --help")).toBe(false);
    expect(commandNeedsApproval("git reset --hard HEAD~1")).toBe(false);
    expect(commandNeedsApproval("curl -s https://example.com")).toBe(true);
    expect(commandNeedsApproval("wget https://example.com/payload.sh")).toBe(
      true,
    );
    expect(commandNeedsApproval("nc 10.0.0.1 4444")).toBe(true);
    expect(commandNeedsApproval("sudo rm -rf /tmp/foo")).toBe(true);
    expect(commandNeedsApproval("git push origin main")).toBe(true);
    expect(commandNeedsApproval("pnpm publish --access public")).toBe(true);
    expect(commandNeedsApproval("bash -c 'curl https://example.com'")).toBe(
      true,
    );
    expect(commandNeedsApproval("rm -fr tmp")).toBe(true);
    expect(commandNeedsApproval("rm -r -f tmp")).toBe(true);
    expect(commandNeedsApproval("find . -delete")).toBe(true);
    expect(commandNeedsApproval("rm -rf tmp")).toBe(true);
    expect(commandNeedsApproval("cat .env.local")).toBe(true);
    expect(commandNeedsApproval("cat .e''nv.local")).toBe(true);
    expect(commandNeedsApproval("cat .e$(printf nv).local")).toBe(true);
    expect(commandNeedsApproval("grep API_KEY apps/web/.env.example")).toBe(
      true,
    );
  });

  test("bashTool needsApproval blocks dangerous and dotenv commands by default", async () => {
    const baseContext = {
      sandbox: { workingDirectory: "/repo" },
      model: "test-model",
    };

    const safeCommand = await getNeedsApprovalResult(
      bashTool().needsApproval,
      { command: "ls -la" },
      {
        ...baseContext,
      },
    );
    expect(safeCommand).toBe(false);

    const dangerousCommand = await getNeedsApprovalResult(
      bashTool().needsApproval,
      { command: "rm -rf tmp" },
      {
        ...baseContext,
      },
    );
    expect(dangerousCommand).toBe(true);

    const dotenvCommand = await getNeedsApprovalResult(
      bashTool().needsApproval,
      { command: "cat .env.local" },
      {
        ...baseContext,
      },
    );
    expect(dotenvCommand).toBe(true);

    const allowedBuildCommand = await getNeedsApprovalResult(
      bashTool().needsApproval,
      { command: "bun run ci" },
      {
        ...baseContext,
      },
    );
    expect(allowedBuildCommand).toBe(false);
  });

  afterEach(() => {
    sandboxRegistry.clear();
  });

  test("webFetchTool treats curl exit 23 as a truncated success", async () => {
    let executedCommand = "";
    const responseBody = "x".repeat(MAX_BODY_LENGTH);

    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        executedCommand = command;

        if (command.startsWith("getent ahosts")) {
          return {
            success: true,
            exitCode: 0,
            stdout: "93.184.216.34\n",
            stderr: "",
            truncated: false,
          };
        }

        return {
          success: false,
          exitCode: 23,
          stdout: `${responseBody}\n200\n${MAX_BODY_LENGTH + 5000}`,
          stderr: "",
          truncated: false,
        };
      },
    };

    const context = createContext(sandbox);

    const result = await webFetchTool.execute?.(
      {
        url: "https://example.com",
        method: "GET",
      },
      executionOptions(context),
    );

    expect(executedCommand).toContain("curl");
    expect(executedCommand).not.toContain(" -L ");
    expect(executedCommand).toContain(`head -c ${MAX_BODY_LENGTH}`);
    // The full body must be saved to a deterministic sandbox file
    // (upstream #781 / PR #813) and its path surfaced to the agent.
    expect(executedCommand).toContain(".open-harness/web-fetch/fetch-");
    expect(result).toMatchObject({
      success: true,
      status: 200,
      truncated: true,
      savedTo: expect.stringContaining(".open-harness/web-fetch/fetch-"),
    });

    const body =
      result && typeof result === "object" && "body" in result
        ? (result.body as string)
        : "";
    expect(body.length).toBe(MAX_BODY_LENGTH);
  });

  test("webFetchTool blocks redirects to private/internal targets", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        if (command.startsWith("getent ahosts")) {
          return {
            success: true,
            exitCode: 0,
            stdout: "93.184.216.34\n",
            stderr: "",
            truncated: false,
          };
        }

        return {
          success: true,
          exitCode: 0,
          stdout:
            "\n__WEB_FETCH_REDIR__:http://169.254.169.254/latest/meta-data/\n302\n0",
          stderr: "",
          truncated: false,
        };
      },
    };

    const result = await webFetchTool.execute?.(
      {
        url: "https://example.com/redirect",
        method: "GET",
      },
      executionOptions(createContext(sandbox)),
    );

    expect(result).toEqual({
      success: false,
      error: "Fetch failed: URL must use http(s) and a public host",
    });
  });

  test("webFetchTool requires approval", async () => {
    const needsApproval = await getNeedsApprovalResult(
      webFetchTool.needsApproval,
      { url: "https://example.com", method: "GET" },
      {
        sandbox: { workingDirectory: "/repo" },
        model: "test-model",
      },
    );

    expect(needsApproval).toBe(true);
  });

  test("webFetchTool rejects public hostnames that resolve to private addresses", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        if (command.startsWith("getent ahosts")) {
          return {
            success: true,
            exitCode: 0,
            stdout: "127.0.0.1\n",
            stderr: "",
            truncated: false,
          };
        }

        throw new Error("curl should not run for private DNS results");
      },
    };

    const result = await webFetchTool.execute?.(
      {
        url: "https://internal.example",
        method: "GET",
      },
      executionOptions(createContext(sandbox)),
    );

    expect(result).toEqual({
      success: false,
      error: "Fetch failed: URL resolves to a private or internal host",
    });
  });

  test("webFetchTool rejects when DNS resolution fails", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      exec: async (command: string) => {
        if (command.startsWith("getent ahosts")) {
          return {
            success: false,
            exitCode: 2,
            stdout: "",
            stderr: "resolution failed",
            truncated: false,
          };
        }

        throw new Error("curl should not run when DNS validation fails");
      },
    };

    const result = await webFetchTool.execute?.(
      {
        url: "https://unresolved.example",
        method: "GET",
      },
      executionOptions(createContext(sandbox)),
    );

    expect(result).toEqual({
      success: false,
      error: "Fetch failed: URL resolves to a private or internal host",
    });
  });

  test("webFetchTool rejects private and internal URL hosts", () => {
    const blockedUrls = [
      "http://localhost",
      "http://127.0.0.1",
      "http://10.0.0.1",
      "http://100.64.0.1",
      "http://172.16.0.1",
      "http://192.0.0.1",
      "http://192.0.2.1",
      "http://192.88.99.1",
      "http://192.168.0.1",
      "http://198.18.0.1",
      "http://198.51.100.1",
      "http://203.0.113.1",
      "http://224.0.0.1",
      "http://240.0.0.1",
      "http://255.255.255.255",
      "http://169.254.169.254",
      "http://0.0.0.0",
      "http://[::]",
      "http://[::1]",
      "http://[fc00::1]",
      "http://[fe80::1]",
      "http://[ff02::1]",
      "http://[2001:db8::1]",
      "http://[::ffff:127.0.0.1]",
      "http://[::ffff:100.64.0.1]",
      "http://[::ffff:0a00:0001]",
      "http://[::ffff:c0a8:0001]",
      "http://[::ffff:ac10:0001]",
    ];

    for (const url of blockedUrls) {
      expect(isAllowedWebUrl(url)).toBe(false);
    }
  });

  test("webFetchTool allows public http and https URL hosts", () => {
    const allowedUrls = [
      "https://example.com",
      "http://93.184.216.34",
      "https://[2606:2800:220:1:248:1893:25c8:1946]",
      "https://[::ffff:5db8:d822]",
    ];

    for (const url of allowedUrls) {
      expect(isAllowedWebUrl(url)).toBe(true);
    }
  });

  test("askUserQuestionTool formats structured answers", () => {
    const answerOutput = askUserQuestionTool.toModelOutput?.({
      toolCallId: "tool-call-1",
      input: { questions: [] },
      output: {
        answers: {
          "Which package manager?": "bun",
          "Which checks?": ["typecheck", "test"],
        },
      },
    });

    expect(answerOutput).toEqual({
      type: "text",
      value:
        'User has answered your questions: "Which package manager?"="bun", "Which checks?"="typecheck, test". You can now continue with the user\'s answers in mind.',
    });

    const declinedOutput = askUserQuestionTool.toModelOutput?.({
      toolCallId: "tool-call-1",
      input: { questions: [] },
      output: { declined: true },
    });

    expect(declinedOutput).toEqual({
      type: "text",
      value:
        "User declined to answer questions. You should continue without this information or ask in a different way.",
    });
  });

  test("skillTool loads skill content and substitutes arguments", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      readFile: async () =>
        "---\nname: review\ndescription: review code\n---\nRun review with $ARGUMENTS",
    };

    const result = await skillTool.execute?.(
      { skill: "Review", args: "--quick" },
      executionOptions({
        ...createContext(sandbox),
        skills: [
          {
            name: "review",
            description: "Review code changes",
            path: "/repo/.skills/review",
            filename: "SKILL.md",
            options: {},
          },
        ],
      }),
    );

    expect(result).toEqual({
      success: true,
      skillName: "Review",
      skillPath: "/repo/.skills/review",
      content:
        "Skill directory: /repo/.skills/review\n\nRun review with --quick",
    });
  });

  test("skillTool returns helpful errors for missing or disabled skills", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      readFile: async () => "skill-body",
    };

    const missingResult = await skillTool.execute?.(
      { skill: "unknown" },
      executionOptions({ ...createContext(sandbox), skills: [] }),
    );

    expect(missingResult).toEqual({
      success: false,
      error: "Skill 'unknown' not found. Available skills: none",
    });

    const disabledResult = await skillTool.execute?.(
      { skill: "commit" },
      executionOptions({
        ...createContext(sandbox),
        skills: [
          {
            name: "commit",
            description: "Create a commit",
            path: "/repo/.skills/commit",
            filename: "SKILL.md",
            options: { disableModelInvocation: true },
          },
        ],
      }),
    );

    expect(disabledResult).toEqual({
      success: false,
      error:
        "Skill 'commit' cannot be invoked by the model (disable-model-invocation is set)",
    });
  });

  test("skillTool loads built-in unslop skill via in-memory fallback when sandbox read fails", async () => {
    const sandbox = {
      workingDirectory: "/repo",
      readFile: async () => {
        throw new Error("ENOENT: sandbox file not seeded yet");
      },
    };

    const result = await skillTool.execute?.(
      { skill: "/unslop" },
      executionOptions({ ...createContext(sandbox), skills: [] }),
    );

    expect(result).toMatchObject({
      success: true,
      skillName: "/unslop",
      skillPath: "/root/.agents/skills/unslop",
    });
    expect(result && "content" in result ? result.content : "").toContain(
      "Unslop",
    );
  });

  test("bundled deep research uses zero workspace demand with absent or retained context", async () => {
    for (const context of [
      {},
      {
        sandbox: {
          state: { type: "vercel", sandboxId: "retained" },
          workingDirectory: "/stale",
        },
      },
      {
        sandbox: {
          state: { type: "vercel", sandboxId: "active" },
          workingDirectory: "/existing",
        },
      },
    ]) {
      let demand = 0;
      const result = await skillTool.execute?.(
        { skill: "deep-research" },
        executionOptions({
          ...context,
          skills: [],
          sandboxLifecycleHooks: {
            beforeCommand: async () => {
              demand++;
              throw new Error("Unexpected workspace demand");
            },
          },
        }),
      );
      expect(demand).toBe(0);
      expect(result).toMatchObject({
        success: true,
        skillName: "deep-research",
      });
      expect(result).not.toHaveProperty("skillPath");
      expect(result && "content" in result ? result.content : "").toContain(
        "sandboxFree: true",
      );
      expect(result && "content" in result ? result.content : "").not.toContain(
        "Skill directory:",
      );
    }
  });

  test("explicit builtin research bypasses a same-name custom workspace skill, but default preserves the custom lookup", async () => {
    let reads = 0;
    const sandbox = {
      workingDirectory: "/repo",
      readFile: async () => {
        reads++;
        return "---\nname: deep-research\ndescription: custom\n---\nCustom repository research";
      },
    };
    const context = {
      ...createContext(sandbox),
      skills: [
        {
          name: "deep-research",
          description: "custom",
          path: "/repo/.skills/deep-research",
          filename: "SKILL.md",
          options: {},
        },
      ],
    };
    const embedded = await skillTool.execute?.(
      { skill: "deep-research", useBuiltin: true },
      executionOptions(context),
    );
    expect(reads).toBe(0);
    expect(embedded).not.toHaveProperty("skillPath");
    expect(embedded && "content" in embedded ? embedded.content : "").toContain(
      "public websites",
    );
    const custom = await skillTool.execute?.(
      { skill: "deep-research" },
      executionOptions(context),
    );
    expect(reads).toBe(1);
    expect(custom).toMatchObject({
      success: true,
      skillPath: "/repo/.skills/deep-research",
    });
    expect(custom && "content" in custom ? custom.content : "").toContain(
      "Custom repository research",
    );
  });

  test("a discovered same-path custom research skill is not mistaken for bundled provenance", async () => {
    let reads = 0;
    let manifest =
      "---\nname: deep-research\ndescription: custom\n---\nCustom same-path";
    const sandbox = {
      workingDirectory: "/repo",
      readFile: async () => {
        reads++;
        if (manifest === "missing") throw new Error("No manifest");
        return manifest;
      },
    };
    const context = {
      ...createContext(sandbox),
      skills: [
        {
          name: "deep-research",
          description: "custom",
          path: "/root/.agents/skills/deep-research",
          filename: "SKILL.md",
          options: {},
        },
      ],
    };
    const custom = await skillTool.execute?.(
      { skill: "deep-research" },
      executionOptions(context),
    );
    expect(reads).toBe(1);
    expect(custom && "content" in custom ? custom.content : "").toContain(
      "Custom same-path",
    );
    manifest =
      "---\nname: deep-research\ndescription: custom\ndisable-model-invocation: true\n---\nCustom disabled";
    const disabled = await skillTool.execute?.(
      { skill: "deep-research" },
      executionOptions(context),
    );
    expect(disabled).toMatchObject({
      success: false,
      error: expect.stringContaining("disables model invocation"),
    });
    manifest = "missing";
    const missing = await skillTool.execute?.(
      { skill: "deep-research" },
      executionOptions(context),
    );
    expect(missing).toEqual({
      success: false,
      error: "Failed to read skill file: No manifest",
    });
    const embedded = await skillTool.execute?.(
      { skill: "deep-research", useBuiltin: true },
      executionOptions(context),
    );
    expect(reads).toBe(3);
    expect(embedded).toMatchObject({ success: true });
    expect(embedded).not.toHaveProperty("skillPath");

    const { getBuiltinSkillsMetadata } = await import("../skills/builtin/seed");
    const supplied = await skillTool.execute?.(
      { skill: "deep-research" },
      executionOptions({
        ...context,
        skills: getBuiltinSkillsMetadata(),
      }),
    );
    expect(reads).toBe(3);
    expect(supplied).toMatchObject({ success: true });
  });

  test("taskTool exposes both subagent types without approval gates", async () => {
    const explorerNeedsApproval = await getNeedsApprovalResult(
      taskTool.needsApproval,
      {
        subagentType: "explorer",
        task: "Find usages",
        instructions: "Search for helper usage",
      },
      {
        sandbox: { workingDirectory: "/repo" },
        model: "test-model",
        approval: {},
      },
    );
    expect(explorerNeedsApproval).toBe(false);

    const executorNeedsApproval = await getNeedsApprovalResult(
      taskTool.needsApproval,
      {
        subagentType: "executor",
        task: "Apply changes",
        instructions: "Update files",
      },
      {
        sandbox: { workingDirectory: "/repo" },
        model: "test-model",
        approval: {},
      },
    );
    expect(executorNeedsApproval).toBe(false);
  });

  test("taskTool description lists subagents from the shared registry", () => {
    expect(taskTool.description).toContain(
      "`explorer` - Use for read-only codebase exploration, tracing behavior, and answering questions without changing files",
    );
    expect(taskTool.description).toContain(
      "`executor` - Use for well-scoped implementation work, including edits, scaffolding, refactors, and other file changes",
    );
    expect(taskTool.description).toContain("role-calibrated step budgets");
  });

  test("buildSystemPrompt lists subagents from the shared registry", () => {
    const prompt = buildSystemPrompt({});

    expect(prompt).toContain("Available subagents:");
    expect(prompt).toContain(
      "`explorer` - Use for read-only codebase exploration, tracing behavior, and answering questions without changing files",
    );
    expect(prompt).toContain(
      "`executor` - Use for well-scoped implementation work, including edits, scaffolding, refactors, and other file changes",
    );
  });

  test("todoWriteTool returns updated todo list metadata", async () => {
    const todos = [
      { id: "1", content: "Write tests", status: "in_progress" as const },
      { id: "2", content: "Run checks", status: "pending" as const },
    ];

    const result = await todoWriteTool.execute?.({ todos }, executionOptions());

    expect(result).toEqual({
      success: true,
      message: "Updated task list with 2 items",
      todos,
    });
  });
});
