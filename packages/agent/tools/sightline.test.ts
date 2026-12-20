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

type ExecCall = { cmd: string; cwd: string; timeout?: number };
type ExecHandler = (
  cmd: string,
  cwd: string,
  timeout?: number,
) => { exitCode: number; stdout: string; stderr: string };

let nextSandboxId = 1;
function makeSandbox(
  handler: ExecHandler,
  workingDirectory = "/workspace",
  machineId = `test-sb-${nextSandboxId++}`,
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
  test("always prepends ~/.local/bin to PATH and quotes CODEMAP_BIN", async () => {
    process.env.CODEMAP_BIN = "/opt/my tools/sightline";
    const { calls } = makeSandbox(() => ({
      exitCode: 0,
      stdout: "src/\n  a.ts [10]\n",
      stderr: "",
    }));

    const tool = sightlineListTool();
    const res = await tool.execute!(
      { path: "src", symbols: false },
      { experimental_context: {} } as never,
    );

    expect(res.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toContain('export PATH="$HOME/.local/bin:$PATH";');
    expect(calls[0]!.cmd).toContain("'/opt/my tools/sightline'");
    expect(calls[0]!.cmd).toContain("--no-symbols");
    expect(calls[0]!.cmd).toContain("'--' 'src'");
  });

  test("negative-caches failed bootstrap across fresh sandbox wrappers with same machineId", async () => {
    const sharedId = `neg-cache-${Date.now()}`;
    const calls1 = makeSandbox(
      (cmd) =>
        cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "no pyproject.toml" }
          : { exitCode: 127, stdout: "", stderr: "sightline: command not found" },
      "/workspace",
      sharedId,
    ).calls;

    const mapTool = sightlineMapTool();
    const first = await mapTool.execute!({}, { experimental_context: {} } as never);

    // Simulate connectSandbox() returning a NEW wrapper object for the same machineId
    const calls2 = makeSandbox(
      (cmd) =>
        cmd.includes("pip install")
          ? { exitCode: 1, stdout: "", stderr: "should not run" }
          : { exitCode: 127, stdout: "", stderr: "sightline: command not found" },
      "/workspace",
      sharedId,
    ).calls;
    const second = await mapTool.execute!({}, { experimental_context: {} } as never);

    expect(first.success).toBe(false);
    expect(second.success).toBe(false);
    expect(second.error).toContain("previous auto-install failed");
    expect(calls1.filter((c) => c.cmd.includes("pip install"))).toHaveLength(1);
    expect(calls2.filter((c) => c.cmd.includes("pip install"))).toHaveLength(0);
  });

  test("auto-indexes on exit 2 'no index' and retries once", async () => {
    let indexed = false;
    const { calls } = makeSandbox((cmd) => {
      if (cmd.includes(" 'index'")) {
        indexed = true;
        return { exitCode: 0, stdout: '{"files":2}', stderr: "" };
      }
      if (!indexed) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: "no index for /workspace\n  run: sightline index --root /workspace\n",
        };
      }
      return { exitCode: 0, stdout: "src/index.ts:1  function  main()\n", stderr: "" };
    });

    const findTool = sightlineFindTool();
    const res = await findTool.execute!(
      { query: "main" },
      { experimental_context: {} } as never,
    );

    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
    expect(calls.some((c) => c.cmd.includes(" 'index'"))).toBe(true);
  });

  test("single-flights concurrent auto-index runs for the same sandbox", async () => {
    let indexed = false;
    let indexCalls = 0;
    const machineId = `singleflight-${Date.now()}`;
    activeSandbox = {
      workingDirectory: "/workspace",
      getState: () => ({ machineId }),
      async exec(cmd: string) {
        if (cmd.includes(" 'index'")) {
          indexCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          indexed = true;
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
        if (!indexed) {
          return { exitCode: 2, stdout: "", stderr: "no index for /workspace" };
        }
        return { exitCode: 0, stdout: "src/a.ts:1  function  fn()\n", stderr: "" };
      },
    };

    const findTool = sightlineFindTool();
    const [r1, r2] = await Promise.all([
      findTool.execute!({ query: "fn" }, { experimental_context: {} } as never),
      findTool.execute!({ query: "fn" }, { experimental_context: {} } as never),
    ]);

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(indexCalls).toBe(1);
  });

  test("fails when exitCode is non-zero even if stdout is non-empty", async () => {
    makeSandbox(() => ({
      exitCode: 1,
      stdout: "partial output before crash",
      stderr: "Traceback: boom",
    }));

    const listTool = sightlineListTool();
    const res = await listTool.execute!({}, { experimental_context: {} } as never);

    expect(res.success).toBe(false);
    expect(res.error).toContain("exited 1");
    expect(res.error).toContain("Traceback: boom");
  });

  test("sightline_find separates stderr warning and reports count 0 on no match", async () => {
    makeSandbox((cmd) => {
      if (cmd.includes("'zzz_missing'")) {
        return { exitCode: 0, stdout: "no symbol matching 'zzz_missing'\n", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: "a.ts:1  function  defFoo()\nb.ts:2  function  defBar()\n",
        stderr: "warning: def appears in almost every declaration\n",
      };
    });

    const findTool = sightlineFindTool();
    const empty = await findTool.execute!(
      { query: "zzz_missing" },
      { experimental_context: {} } as never,
    );
    expect(empty.success).toBe(true);
    expect(empty.count).toBe(0);

    const noisy = await findTool.execute!(
      { query: "--def" },
      { experimental_context: {} } as never,
    );
    expect(noisy.success).toBe(true);
    expect(noisy.count).toBe(2);
    expect(noisy.warning).toContain("warning: def");
    expect(noisy.matches).not.toContain("warning:");
  });

  test("sightline_file returns friendly error on exit 2 'not in index'", async () => {
    makeSandbox(() => ({
      exitCode: 2,
      stdout: "",
      stderr: "not in index: image.png\n",
    }));

    const fileTool = sightlineFileTool();
    const res = await fileTool.execute!(
      { path: "image.png" },
      { experimental_context: {} } as never,
    );

    expect(res.success).toBe(false);
    expect(res.error).toContain("not in the index");
    expect(res.error).toContain("Use read instead");
  });

  test("sightline_callers reports notFound and definingCount/truncated accurately", async () => {
    makeSandbox((cmd) => {
      if (cmd.includes("'missing'")) {
        return { exitCode: 0, stdout: "no file defines 'missing'\n", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: [
          "shared defined in a.ts [exact]",
          "  imported by 1 file(s):",
          "    x.ts",
          "shared defined in b.ts [exact]",
          "  imported by 0 file(s):",
        ].join("\n"),
        stderr: "",
      };
    });

    const callersTool = sightlineCallersTool();
    const miss = await callersTool.execute!(
      { symbol: "missing" },
      { experimental_context: {} } as never,
    );
    expect(miss.success).toBe(true);
    expect(miss.notFound).toBe(true);
    expect(miss.definingCount).toBe(0);

    const hit = await callersTool.execute!(
      { symbol: "shared" },
      { experimental_context: {} } as never,
    );
    expect(hit.success).toBe(true);
    expect(hit.notFound).toBe(false);
    expect(hit.definingCount).toBe(2);
    expect(hit.truncated).toBe(false);
  });

  test("sightline_map supports multiple focus paths, maxFiles, live mode, and rejects traversal", async () => {
    const { calls } = makeSandbox(() => ({
      exitCode: 0,
      stdout: "# live: 4 files in 5 ms\nsrc/a.ts [20]\n",
      stderr: "",
    }));

    const mapTool = sightlineMapTool();
    const bad = await mapTool.execute!(
      { focus: ["src", "../../etc"] },
      { experimental_context: {} } as never,
    );
    expect(bad.success).toBe(false);
    expect(bad.error).toContain("outside the workspace");

    const ok = await mapTool.execute!(
      { focus: ["src/a", "src/b"], maxFiles: 50, live: true, budget: 1000 },
      { experimental_context: {} } as never,
    );
    expect(ok.success).toBe(true);
    expect(calls[0]!.cmd).toContain("'--max-files' '50'");
    expect(calls[0]!.cmd).toContain("'--live'");
    expect(calls[0]!.cmd).toContain("'--focus' 'src/a' '--focus' 'src/b'");
  });
});
