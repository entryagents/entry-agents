import { afterEach, describe, expect, mock, test } from "bun:test";

let activeSandbox: {
  workingDirectory: string;
  getState?: () => Record<string, unknown>;
  exec: (
    cmd: string,
    cwd?: string,
    timeout?: number,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
};

const realUtils = await import("./utils");
mock.module("./utils", () => ({
  ...realUtils,
  getSandbox: async () => activeSandbox,
}));

const {
  sightlineCallersTool,
  sightlineFileTool,
  sightlineFindTool,
  sightlineListTool,
  sightlineMapTool,
} = await import("./sightline");

// AI SDK execute also permits streaming tools. Sightline's test contract is
// a single result: reject an unexpected stream instead of casting it away.
async function expectSingleResult<T extends object>(
  execution: T | AsyncIterable<T> | PromiseLike<T | AsyncIterable<T>>,
): Promise<T> {
  const result = await execution;
  if (Symbol.asyncIterator in result) {
    throw new Error("Sightline tool unexpectedly yielded a streaming result");
  }
  return result;
}

type ExecCall = { cmd: string; cwd: string; timeout?: number };
type ExecHandler = (
  cmd: string,
  cwd: string,
  timeout?: number,
) => { exitCode: number; stdout: string; stderr: string };

function makeSandbox(
  handler: ExecHandler,
  workingDirectory = "/workspace",
  machineId = `test-sb-${Math.random()}`,
) {
  const calls: ExecCall[] = [];
  const sandbox = {
    workingDirectory,
    getState: () => ({ machineId }),
    async exec(cmd: string, cwd?: string, timeout?: number) {
      const resolvedCwd = cwd ?? workingDirectory;
      calls.push({ cmd, cwd: resolvedCwd, timeout });
      return handler(cmd, resolvedCwd, timeout);
    },
  };
  activeSandbox = sandbox;
  return { sandbox, calls, machineId };
}

const origBin = process.env.CODEMAP_BIN;
const origPyPath = process.env.CODEMAP_PYTHONPATH;
afterEach(() => {
  if (origBin === undefined) delete process.env.CODEMAP_BIN;
  else process.env.CODEMAP_BIN = origBin;
  if (origPyPath === undefined) delete process.env.CODEMAP_PYTHONPATH;
  else process.env.CODEMAP_PYTHONPATH = origPyPath;
});

describe("sightline tools", () => {
  test("single-result fixture rejects unexpected async-iterable output", async () => {
    async function* stream() {
      yield { success: true };
    }
    await expect(expectSingleResult(stream())).rejects.toThrow(
      "Sightline tool unexpectedly yielded a streaming result",
    );
  });

  test("always prepends ~/.local/bin to PATH and quotes CODEMAP_BIN", async () => {
    process.env.CODEMAP_BIN = "/opt/my tools/sightline";
    const { calls } = makeSandbox(() => ({
      exitCode: 0,
      stdout: "src/\n  a.ts [10]\n",
      stderr: "",
    }));
    const res = await expectSingleResult(
      sightlineListTool().execute!({ path: "src", symbols: false }, {
        experimental_context: {},
      } as never),
    );
    expect(res.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toContain('export PATH="$HOME/.local/bin:$PATH";');
    expect(calls[0]!.cmd).toContain("'/opt/my tools/sightline'");
    expect(calls[0]!.cmd).toContain("--no-symbols");
    expect(calls[0]!.cmd).toContain("'--' 'src'");
  });

  test("negative-caches failed bootstrap across fresh wrappers with same machine id", async () => {
    const stableId = `neg-cache-${Date.now()}`;
    const first = makeSandbox(
      (cmd) =>
        cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "no pyproject.toml" }
          : {
              exitCode: 127,
              stdout: "",
              stderr: "sightline: command not found",
            },
      "/workspace",
      stableId,
    );
    const tool = sightlineMapTool();
    expect(
      (
        await expectSingleResult(
          tool.execute!({}, { experimental_context: {} } as never),
        )
      ).success,
    ).toBe(false);
    const second = makeSandbox(
      (cmd) =>
        cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "unexpected install" }
          : {
              exitCode: 127,
              stdout: "",
              stderr: "sightline: command not found",
            },
      "/workspace",
      stableId,
    );
    const secondResult = await expectSingleResult(
      tool.execute!({}, {
        experimental_context: {},
      } as never),
    );
    expect(secondResult.error).toContain("previous auto-install failed");
    expect(
      first.calls.filter((c) => c.cmd.includes("pip install")),
    ).toHaveLength(1);
    expect(
      second.calls.filter((c) => c.cmd.includes("pip install")),
    ).toHaveLength(0);
  });

  test("does not share fallback cache between unidentified sandboxes with identical cwd", async () => {
    const tool = sightlineMapTool();
    const firstCalls: string[] = [];
    activeSandbox = {
      workingDirectory: "/workspace",
      async exec(cmd: string) {
        firstCalls.push(cmd);
        return cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "install failed" }
          : {
              exitCode: 127,
              stdout: "",
              stderr: "sightline: command not found",
            };
      },
    };
    await expectSingleResult(
      tool.execute!({}, { experimental_context: {} } as never),
    );
    const secondCalls: string[] = [];
    activeSandbox = {
      workingDirectory: "/workspace",
      async exec(cmd: string) {
        secondCalls.push(cmd);
        return cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "install failed" }
          : {
              exitCode: 127,
              stdout: "",
              stderr: "sightline: command not found",
            };
      },
    };
    await expectSingleResult(
      tool.execute!({}, { experimental_context: {} } as never),
    );
    expect(firstCalls.some((c) => c.includes("pip install"))).toBe(true);
    expect(secondCalls.some((c) => c.includes("pip install"))).toBe(true);
  });

  test("auto-indexes on exit 2 no-index and retries once", async () => {
    let indexed = false;
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes("'index'")) {
        indexed = true;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      if (!indexed)
        return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
      return {
        exitCode: 0,
        stdout: "src/index.ts:1  function  main()\n",
        stderr: "",
      };
    });
    const res = await expectSingleResult(
      sightlineFindTool().execute!({ query: "main" }, {
        experimental_context: {},
      } as never),
    );
    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
    expect(calls.some((c) => c.cmd.includes("'index'"))).toBe(true);
  });

  test("single-flights concurrent indexing", async () => {
    let indexed = false;
    let indexCalls = 0;
    const machineId = `singleflight-${Date.now()}`;
    activeSandbox = {
      workingDirectory: "/workspace",
      getState: () => ({ machineId }),
      async exec(cmd: string) {
        if (cmd.includes("'index'")) {
          indexCalls++;
          await new Promise((_resolve) => setTimeout(_resolve, 20));
          indexed = true;
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
        if (!indexed)
          return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
        return {
          exitCode: 0,
          stdout: "src/a.ts:1  function  fn()\n",
          stderr: "",
        };
      },
    };
    const tool = sightlineFindTool();
    const [a, b] = await Promise.all([
      expectSingleResult(
        tool.execute!({ query: "fn" }, { experimental_context: {} } as never),
      ),
      expectSingleResult(
        tool.execute!({ query: "fn" }, { experimental_context: {} } as never),
      ),
    ]);
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(indexCalls).toBe(1);
  });

  test("synchronous index throw does not leave a stale in-flight promise", async () => {
    let firstIndex = true;
    let indexCalls = 0;
    const machineId = `sync-throw-${Date.now()}`;
    activeSandbox = {
      workingDirectory: "/workspace",
      getState: () => ({ machineId }),
      async exec(cmd: string) {
        if (cmd.includes("'map'") && indexCalls === 0)
          return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
        if (cmd.includes("'index'")) {
          indexCalls++;
          if (firstIndex) {
            firstIndex = false;
            throw new Error("temporary synchronous throw");
          }
          return { exitCode: 0, stdout: "indexed", stderr: "" };
        }
        return { exitCode: 0, stdout: "map retry", stderr: "" };
      },
    };
    const tool = sightlineMapTool();
    const first = await expectSingleResult(
      tool.execute!({}, {
        experimental_context: {},
      } as never),
    );
    const second = await expectSingleResult(
      tool.execute!({}, {
        experimental_context: {},
      } as never),
    );
    expect(first.success).toBe(false);
    expect(second.success).toBe(true);
    expect(indexCalls).toBe(1);
  });

  test("ordinary file-not-found errors do not trigger bootstrap", async () => {
    const { calls } = makeSandbox(() => ({
      exitCode: 2,
      stdout: "",
      stderr: "file not found: src/missing.ts",
    }));
    const result = await expectSingleResult(
      sightlineFileTool().execute!({ path: "src/missing.ts" }, {
        experimental_context: {},
      } as never),
    );
    expect(result.success).toBe(false);
    expect(calls.some((c) => c.cmd.includes("pip install"))).toBe(false);
  });

  test("live map fallback is used when an auto-index build fails", async () => {
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes("'--live'"))
        return { exitCode: 0, stdout: "# live map", stderr: "" };
      if (cmd.includes("'map'"))
        return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
      if (cmd.includes("'index'"))
        return { exitCode: 1, stdout: "", stderr: "index failed" };
      if (cmd.includes("'--live'"))
        return { exitCode: 0, stdout: "# live map", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });
    const result = await expectSingleResult(
      sightlineMapTool().execute!({ focus: "src" }, {
        experimental_context: {},
      } as never),
    );
    expect(result.success).toBe(true);
    expect(result.map).toContain("live map");
    expect(calls.some((c) => c.cmd.includes("'--live'"))).toBe(true);
  });

  test("find treats no-match message anywhere and warning-only lines as zero results", async () => {
    makeSandbox((cmd) =>
      cmd.includes("'zzz_missing'")
        ? {
            exitCode: 0,
            stdout: "\nno symbol matching 'zzz_missing'\n",
            stderr: "",
          }
        : {
            exitCode: 0,
            stdout: "warning: def appears in almost every declaration\n",
            stderr: "",
          },
    );
    const tool = sightlineFindTool();
    const noMatch = await expectSingleResult(
      tool.execute!({ query: "zzz_missing" }, {
        experimental_context: {},
      } as never),
    );
    expect(noMatch.success).toBe(true);
    expect(noMatch.count).toBe(0);
    const warnOnly = await expectSingleResult(
      tool.execute!({ query: "def" }, {
        experimental_context: {},
      } as never),
    );
    expect(warnOnly.success).toBe(true);
    expect(warnOnly.count).toBe(0);
  });

  test("single-flight cache key includes CODEMAP_BIN and PYTHONPATH", async () => {
    const machineId = `cfg-key-${Date.now()}`;
    let indexCalls = 0;
    const seenCmds: string[] = [];
    let indexed = false;
    activeSandbox = {
      workingDirectory: "/workspace",
      getState: () => ({ machineId }),
      async exec(cmd: string) {
        if (cmd.includes("'index'")) {
          indexCalls += 1;
          seenCmds.push(cmd);
          await new Promise((_resolve) => setTimeout(_resolve, 20));
          indexed = true;
          return { exitCode: 0, stdout: "indexed", stderr: "" };
        }
        if (!indexed) {
          return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
        }
        return { exitCode: 0, stdout: "src/a.ts [1]", stderr: "" };
      },
    };
    const tool = sightlineMapTool();
    process.env.CODEMAP_BIN = "/opt/a/sightline";
    const first = expectSingleResult(
      tool.execute!({ refresh: true }, {
        experimental_context: {},
      } as never),
    );
    while (seenCmds.length === 0) {
      await new Promise((_resolve) => setTimeout(_resolve, 1));
    }
    process.env.CODEMAP_BIN = "/opt/b/sightline";
    const second = expectSingleResult(
      tool.execute!({ refresh: true }, {
        experimental_context: {},
      } as never),
    );
    await Promise.all([first, second]);
    expect(indexCalls).toBe(2);
    expect(seenCmds.some((c) => c.includes("/opt/a/sightline"))).toBe(true);
    expect(seenCmds.some((c) => c.includes("/opt/b/sightline"))).toBe(true);
  });

  test("persistent no-index after a build returns an actionable stale-index error", async () => {
    let indexCalls = 0;
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes("'index'")) {
        indexCalls += 1;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
    });
    const tool = sightlineFindTool();
    const res = await expectSingleResult(
      tool.execute!({ query: "x" }, {
        experimental_context: {},
      } as never),
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain("stale");
    expect(indexCalls).toBe(2);
    expect(calls.filter((c) => c.cmd.includes("'index'")).length).toBe(2);
  });

  test("refresh after bootstrap rebuilds the index before running the command", async () => {
    let installed = false;
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes("pip install")) {
        installed = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("command -v sightline")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (!installed) {
        return {
          exitCode: 127,
          stdout: "",
          stderr: "sightline: command not found",
        };
      }
      if (cmd.includes("'index'")) {
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      return { exitCode: 0, stdout: "src/a.ts [1]", stderr: "" };
    });
    const tool = sightlineMapTool();
    const result = await expectSingleResult(
      tool.execute!({ refresh: true }, {
        experimental_context: {},
      } as never),
    );
    expect(result.success).toBe(true);
    const indexCallsAfterInstall = calls.filter((c) =>
      c.cmd.includes("'index'"),
    );
    // one failed attempt before install, one successful rebuild after bootstrap
    expect(indexCallsAfterInstall.length).toBe(2);
    expect(installed).toBe(true);
  });

  test("refresh does not fall back to live when the index rebuild fails", async () => {
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes("'index'")) {
        return { exitCode: 1, stdout: "", stderr: "index failed" };
      }
      if (cmd.includes("'--live'")) {
        return { exitCode: 0, stdout: "# live", stderr: "" };
      }
      return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
    });
    const tool = sightlineMapTool();
    const result = await expectSingleResult(
      tool.execute!({ focus: "src", refresh: true }, {
        experimental_context: {},
      } as never),
    );
    expect(result.success).toBe(false);
    expect(calls.some((c) => c.cmd.includes("'--live'"))).toBe(false);
  });

  test("sightline_list honors the requested budget", async () => {
    const { calls } = makeSandbox(() => ({
      exitCode: 0,
      stdout: "src/",
      stderr: "",
    }));
    const tool = sightlineListTool();
    await expectSingleResult(
      tool.execute!({ path: "src", budget: 16000 }, {
        experimental_context: {},
      } as never),
    );
    expect(calls[0]!.cmd).toContain("'--budget' '16000'");
  });

  test("non-zero exit fails even if stdout is non-empty", async () => {
    makeSandbox(() => ({
      exitCode: 1,
      stdout: "partial output",
      stderr: "Traceback: boom",
    }));
    const res = await expectSingleResult(
      sightlineListTool().execute!({}, {
        experimental_context: {},
      } as never),
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain("exited 1");
    expect(res.error).toContain("Traceback: boom");
  });

  test("find separates warning stderr and returns count 0 on no match", async () => {
    makeSandbox((cmd) =>
      cmd.includes("'zzz_missing'")
        ? {
            exitCode: 0,
            stdout: "no symbol matching 'zzz_missing'\n",
            stderr: "",
          }
        : {
            exitCode: 0,
            stdout: "a.ts:1 function defFoo()\nb.ts:2 function defBar()\n",
            stderr: "warning: caution\n",
          },
    );
    const tool = sightlineFindTool();
    expect(
      (
        await expectSingleResult(
          tool.execute!({ query: "zzz_missing" }, {
            experimental_context: {},
          } as never),
        )
      ).count,
    ).toBe(0);
    const noisy = await expectSingleResult(
      tool.execute!({ query: "--def" }, {
        experimental_context: {},
      } as never),
    );
    expect(noisy.warning).toContain("warning: caution");
    expect(noisy.matches).not.toContain("warning:");
  });

  test("callers truncated flag matches requested limit and output marker", async () => {
    const output = [
      "shared defined in a.ts [exact]",
      "    x.ts",
      "shared defined in b.ts [exact]",
      "    y.ts",
    ].join("\n");
    makeSandbox(() => ({ exitCode: 0, stdout: output, stderr: "" }));
    const tool = sightlineCallersTool();
    expect(
      (
        await expectSingleResult(
          tool.execute!({ symbol: "shared", limit: 20 }, {
            experimental_context: {},
          } as never),
        )
      ).truncated,
    ).toBe(false);
    expect(
      (
        await expectSingleResult(
          tool.execute!({ symbol: "shared", limit: 2 }, {
            experimental_context: {},
          } as never),
        )
      ).truncated,
    ).toBe(true);
  });

  test("file returns friendly not-in-index message", async () => {
    makeSandbox(() => ({
      exitCode: 2,
      stdout: "",
      stderr: "not in index: image.png",
    }));
    const result = await expectSingleResult(
      sightlineFileTool().execute!({ path: "image.png" }, {
        experimental_context: {},
      } as never),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("not in the index");
    expect(result.error).toContain("Use read instead");
  });

  test("map supports focus arrays, maxFiles, live flag and rejects traversal", async () => {
    const { calls } = makeSandbox(() => ({
      exitCode: 0,
      stdout: "# live: 4 files in 5 ms\nsrc/a.ts [20]",
      stderr: "",
    }));
    const tool = sightlineMapTool();
    const bad = await expectSingleResult(
      tool.execute!({ focus: ["src", "../../etc"] }, {
        experimental_context: {},
      } as never),
    );
    expect(bad.success).toBe(false);
    expect(bad.error).toContain("outside the workspace");
    const ok = await expectSingleResult(
      tool.execute!(
        { focus: ["src/a", "src/b"], maxFiles: 50, live: true, budget: 1000 },
        { experimental_context: {} } as never,
      ),
    );
    expect(ok.success).toBe(true);
    expect(calls[0]!.cmd).toContain("'--max-files' '50'");
    expect(calls[0]!.cmd).toContain("'--live'");
    expect(calls[0]!.cmd).toContain("'--focus' 'src/a' '--focus' 'src/b'");
  });
});
