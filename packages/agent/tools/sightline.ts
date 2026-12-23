import { tool } from "ai";
import { z } from "zod";
import { getSandbox, toDisplayPath } from "./utils";
import { resolveWorkspacePath } from "./path-security";

/**
 * sightline_* — structural tools that replace read / dir_list / grep for the
 * questions those tools answer badly.
 *
 * DESIGN RULES, all learned from measurement (see sightline/bench):
 *
 *  1. Every description opens with WHEN TO USE and WHEN NOT TO. An agent picks a
 *     tool from its description, and the failure mode is reaching for `grep`
 *     because it is familiar. The negative cases matter more than the positive
 *     ones.
 *
 *  2. Results are formatted text, not JSON. `dir_list` returns an entries array
 *     plus a formatted string; the model receives both and pays for both,
 *     measured at 159 chars/entry versus 26 for a single formatted line.
 *
 *  3. Errors are results, never throws. A thrown error becomes a transport error
 *     the model cannot read or adapt to.
 *
 *  4. No unrequested work. `list` does not parse symbols unless asked; `map`
 *     does not read file bodies. The budget parameter is honoured exactly.
 *
 * The indexing engine lives in a Python sidecar because it is already written,
 * measured across 210 repos, and porting it would discard that. These tools shell
 * out to it through the sandbox. If you later want a pure-TS implementation, the
 * contract is: `sightline map|list|file|find|callers` on stdout.
 */

type SandboxHandle = Awaited<ReturnType<typeof getSandbox>>;

const INSTALL_FAILURE_TTL_MS = 5 * 60_000;
const BOOTSTRAP_INSTALL_TIMEOUT_MS = 90_000;
const SIGHTLINE_INSTALL_SOURCE =
  "git+https://github.com/thirdbase1/sightline.git@244abc110ecccf89d54e3bc52a121bca9fe51b59";
const PATH_PREFIX = 'export PATH="$HOME/.local/bin:$PATH"; ';
const NO_INDEX_RE = /no index for |built for a different root/i;
const MISSING_BIN_RE =
  /(?:^|\n)\s*(?:sightline(?:\.exe)?:\s*(?:command not found|not found)|command not found:\s*sightline|no module named ["']?sightline|executable file not found:\s*sightline)\b/i;
const NO_SYMBOL_MATCH_RE = /^\s*no symbol matching /im;
const NO_FILE_DEFINES_RE = /^no file defines /i;
const DEFINING_HEADER_RE = /\bdefined in .+ \[[^\]]+\]\s*$/gm;

const MAX_CACHE_ENTRIES = 500;
/** Negative cache keyed by stable sandbox identity so failed bootstrap never stalls every call. */
const failedInstallCache = new Map<string, number>();
/** Single-flight index builds keyed by stable sandbox identity + workspace root. */
const inFlightIndexCache = new Map<string, Promise<RunResult>>();
const sandboxInstanceIds = new WeakMap<object, string>();
let nextSandboxInstanceId = 1;

function getSandboxCacheKey(sandbox: SandboxHandle): {
  key: string;
  stable: boolean;
} {
  const state = sandbox.getState?.();
  if (state && typeof state === "object") {
    const rec = state as Record<string, unknown>;
    // Only provider-issued, per-sandbox identities are safe to share across
    // wrapper objects. `rootDir` describes a path, not a sandbox instance, so it
    // is deliberately NOT used here (different sandboxes share the same root).
    const id =
      typeof rec.machineId === "string" && rec.machineId
        ? rec.machineId
        : typeof rec.sandboxId === "string" && rec.sandboxId
          ? rec.sandboxId
          : "";
    if (id) return { key: `${id}::${sandbox.workingDirectory}`, stable: true };
  }
  let id = sandboxInstanceIds.get(sandbox as object);
  if (!id) {
    id = `instance-${nextSandboxInstanceId++}`;
    sandboxInstanceIds.set(sandbox as object, id);
  }
  // Without a provider identity cache only by wrapper instance; never by cwd.
  return { key: `${id}::${sandbox.workingDirectory}`, stable: false };
}

type RunResult =
  | { ok: true; stdout: string; stderr: string }
  | {
      ok: false;
      error: string;
      stdout: string;
      stderr: string;
      exitCode: number;
      indexBuildFailed?: boolean;
    };

function getCodemapConfig(): { bin: string; pythonPath: string } {
  return {
    bin: process.env.CODEMAP_BIN?.trim() || "sightline",
    pythonPath: process.env.CODEMAP_PYTHONPATH?.trim() || "",
  };
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function buildSightlineCmd(
  bin: string,
  pythonPath: string,
  cwd: string,
  args: string[],
): string {
  const env = pythonPath ? `PYTHONPATH=${shellQuote(pythonPath)} ` : "";
  const escapedArgs = args.map(shellQuote).join(" ");
  // A bare command name (no path separator) is left unquoted so the shell
  // resolves it via PATH; explicit paths with spaces are still quoted.
  const binToken = /^[A-Za-z0-9._-]+$/.test(bin) ? bin : shellQuote(bin);
  return `${PATH_PREFIX}${env}${binToken} --root ${shellQuote(cwd)} ${escapedArgs}`;
}

async function resolveSandbox(
  experimentalContext: unknown,
  toolName: string,
  action: string,
): Promise<
  { ok: true; sandbox: SandboxHandle } | { ok: false; error: string }
> {
  try {
    const sandbox = await getSandbox(experimentalContext, toolName);
    return { ok: true, sandbox };
  } catch (error) {
    return {
      ok: false,
      error: `Sandbox is unavailable (${error instanceof Error ? error.message : String(error)}). Cannot ${action}.`,
    };
  }
}

function isInstallFailureCached(cacheKey: string): boolean {
  const failedAt = failedInstallCache.get(cacheKey);
  if (!failedAt) return false;
  if (Date.now() - failedAt > INSTALL_FAILURE_TTL_MS) {
    failedInstallCache.delete(cacheKey);
    return false;
  }
  return true;
}

function recordInstallFailure(cacheKey: string): void {
  if (failedInstallCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = failedInstallCache.keys().next().value;
    if (oldestKey !== undefined) failedInstallCache.delete(oldestKey);
  }
  failedInstallCache.set(cacheKey, Date.now());
}

async function ensureIndexBuilt(
  sandbox: SandboxHandle,
  cacheKey: string,
  bin: string,
  pythonPath: string,
  cwd: string,
): Promise<RunResult> {
  // Include the effective runtime config so builds are only shared between
  // calls that will run the exact same binary with the same PYTHONPATH.
  const flightKey = `${cacheKey}::${bin}::${pythonPath}`;
  const existing = inFlightIndexCache.get(flightKey);
  if (existing) return existing;

  let task: Promise<RunResult>;
  task = Promise.resolve().then(async (): Promise<RunResult> => {
    try {
      const cmd = buildSightlineCmd(bin, pythonPath, cwd, ["index"]);
      const result = await sandbox.exec(cmd, cwd, 120_000);
      const stdout = result.stdout ?? "";
      const stderr = result.stderr ?? "";
      if (result.exitCode !== 0) {
        return {
          ok: false,
          exitCode: result.exitCode ?? -1,
          stdout,
          stderr,
          error:
            `sightline index exited ${result.exitCode}. ` +
            ((stderr || stdout).trim() ||
              "Could not build the codebase index. Use glob and grep instead."),
        };
      }
      return { ok: true, stdout, stderr };
    } catch (error) {
      return {
        ok: false,
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: `sightline index failed (${error instanceof Error ? error.message : String(error)}).`,
      };
    } finally {
      if (inFlightIndexCache.get(flightKey) === task) {
        inFlightIndexCache.delete(flightKey);
      }
    }
  });

  inFlightIndexCache.set(flightKey, task);
  return task;
}

async function tryBootstrapSightline(
  sandbox: SandboxHandle,
  cacheKey: string,
  cwd: string,
  hasStableSandboxIdentity: boolean,
): Promise<boolean> {
  if (hasStableSandboxIdentity && isInstallFailureCached(cacheKey))
    return false;
  const installCmd =
    `${PATH_PREFIX}` +
    "command -v sightline >/dev/null 2>&1 || " +
    `python3 -m pip install -q --user --break-system-packages ${SIGHTLINE_INSTALL_SOURCE} 2>/dev/null || ` +
    `python3 -m pip install -q --user ${SIGHTLINE_INSTALL_SOURCE}`;
  const installRes = await sandbox.exec(
    installCmd,
    cwd,
    BOOTSTRAP_INSTALL_TIMEOUT_MS,
  );
  if (installRes.exitCode === 0) {
    const verify = await sandbox
      .exec(`${PATH_PREFIX}command -v sightline >/dev/null 2>&1`, cwd, 10_000)
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    if (verify.exitCode === 0) {
      failedInstallCache.delete(cacheKey);
      return true;
    }
  }
  if (hasStableSandboxIdentity) recordInstallFailure(cacheKey);
  return false;
}

/** Run one sightline command in the sandbox and return separated stdout/stderr. */
async function runSightline(
  sandbox: SandboxHandle,
  args: string[],
  opts: { allowAutoIndex?: boolean; refresh?: boolean } = {},
): Promise<RunResult> {
  const cwd = sandbox.workingDirectory;
  const { key: cacheKey, stable: hasStableSandboxIdentity } =
    getSandboxCacheKey(sandbox);
  const { bin, pythonPath } = getCodemapConfig();
  const cmd = buildSightlineCmd(bin, pythonPath, cwd, args);

  try {
    let refreshIndexPending = Boolean(
      opts.refresh && opts.allowAutoIndex !== false,
    );
    if (refreshIndexPending) {
      const idx = await ensureIndexBuilt(
        sandbox,
        cacheKey,
        bin,
        pythonPath,
        cwd,
      );
      if (!idx.ok) {
        // Still attempt the command below only if the binary itself was missing
        // so bootstrap handling can run cleanly.
        const missingDuringRefresh =
          idx.exitCode === 127 ||
          (idx.exitCode !== 0 && MISSING_BIN_RE.test(idx.stderr));
        if (!missingDuringRefresh) return { ...idx, indexBuildFailed: true };
      } else {
        refreshIndexPending = false;
      }
    }

    let result = await sandbox.exec(cmd, cwd, 120_000);
    let stdout = result.stdout ?? "";
    let stderr = result.stderr ?? "";

    // Auto-bootstrap sightline once per sandbox if missing.
    const missingBin =
      result.exitCode === 127 ||
      result.exitCode === 126 ||
      (result.exitCode !== 0 && !stdout.trim() && MISSING_BIN_RE.test(stderr));
    if (missingBin && bin === "sightline") {
      if (hasStableSandboxIdentity && isInstallFailureCached(cacheKey)) {
        return {
          ok: false,
          exitCode: result.exitCode ?? -1,
          stdout,
          stderr,
          error:
            "sightline is not installed in this sandbox (previous auto-install failed). " +
            "Use glob, grep, and read instead.",
        };
      }
      const installed = await tryBootstrapSightline(
        sandbox,
        cacheKey,
        cwd,
        hasStableSandboxIdentity,
      );
      if (installed) {
        // The bootstrap just installed the binary; if a refresh was requested
        // but its pre-build ran before the install existed, rebuild the index
        // now so the explicit refresh request is honored.
        if (refreshIndexPending) {
          const idx = await ensureIndexBuilt(
            sandbox,
            cacheKey,
            bin,
            pythonPath,
            cwd,
          );
          if (!idx.ok) return { ...idx, indexBuildFailed: true };
          refreshIndexPending = false;
        }
        result = await sandbox.exec(cmd, cwd, 120_000);
        stdout = result.stdout ?? "";
        stderr = result.stderr ?? "";
      }
    }

    // Auto-build the index once if the command requires one and it is missing
    // or bound to a different repository root.
    if (
      opts.allowAutoIndex !== false &&
      result.exitCode === 2 &&
      NO_INDEX_RE.test(stderr)
    ) {
      const idx = await ensureIndexBuilt(
        sandbox,
        cacheKey,
        bin,
        pythonPath,
        cwd,
      );
      if (!idx.ok) {
        return {
          ...idx,
          indexBuildFailed: true,
          stderr: `${stderr}\n${idx.stderr}`.trim(),
        };
      }
      result = await sandbox.exec(cmd, cwd, 120_000);
      stdout = result.stdout ?? "";
      stderr = result.stderr ?? "";
      // One bounded re-build if the index still reports missing/different-root
      // (e.g. a concurrent build raced a repository edit). If it still fails,
      // surface an actionable stale-index message instead of looping.
      if (result.exitCode === 2 && NO_INDEX_RE.test(stderr)) {
        const retry = await ensureIndexBuilt(
          sandbox,
          cacheKey,
          bin,
          pythonPath,
          cwd,
        );
        let finalErr = "";
        if (retry.ok) {
          result = await sandbox.exec(cmd, cwd, 120_000);
          stdout = result.stdout ?? "";
          stderr = result.stderr ?? "";
          finalErr = stderr;
        } else {
          finalErr = `${stderr}\n${retry.stderr}`.trim();
        }
        if (!retry.ok || (result.exitCode === 2 && NO_INDEX_RE.test(stderr))) {
          return {
            ok: false,
            exitCode: 2,
            stdout,
            stderr: finalErr,
            indexBuildFailed: true,
            error:
              "sightline index is stale or could not be rebuilt for this repository. " +
              "Use sightline_map with live: true, or glob, grep, and read instead.",
          };
        }
      }
    }

    if (result.exitCode !== 0) {
      const detail = (stderr || stdout).trim();
      return {
        ok: false,
        exitCode: result.exitCode ?? -1,
        stdout,
        stderr,
        error:
          `sightline exited ${result.exitCode}. ` +
          (detail ||
            "No output. If sightline is not installed in this sandbox, use " +
              "glob and grep instead."),
      };
    }

    return { ok: true, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      exitCode: -1,
      stdout: "",
      stderr: "",
      error:
        `sightline is unavailable (${error instanceof Error ? error.message : String(error)}). ` +
        "Fall back to glob and grep.",
    };
  }
}

// ---------------------------------------------------------------- sightline_map

const sightlineMapInputSchema = z.object({
  budget: z
    .number()
    .int()
    .min(200)
    .max(200_000)
    .optional()
    .describe(
      "Token budget for the output. 2000 for orientation, 8000 for feature work " +
        "in one area, 25000 for a large repo. Default: 2000.",
    ),
  focus: z
    .union([z.string(), z.array(z.string()).min(1)])
    .optional()
    .describe(
      "Workspace-relative path(s) to bias ranking toward, e.g. 'src/auth' or " +
        "['src/auth', 'src/api']. Re-ranks without increasing the budget - use this before raising it.",
    ),
  maxFiles: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Maximum files to render in the map."),
  live: z
    .boolean()
    .optional()
    .describe(
      "Skip the index and parse the focus scope on demand (~100ms when scoped). " +
        "Best for quick one-off questions in a subdirectory.",
    ),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Rebuild the index incrementally before rendering (use after editing files).",
    ),
});

export type SightlineMapInput = z.infer<typeof sightlineMapInputSchema>;

export interface SightlineMapResult {
  success: boolean;
  map?: string;
  truncated?: boolean;
  warning?: string;
  error?: string;
}

export const sightlineMapTool = () =>
  tool({
    description: `Structural map: directories, files, declarations, ranked by importance.

WHEN TO USE:
- First in an unfamiliar repo, before grep or read
- Choosing which file to read when you do not know its name

WHEN NOT TO USE:
- You know the file (use read)
- A string literal or usage count (use grep)
- One directory (use sightline_list)

Budget 2000 to start. If output says "showing directories", pass focus.`,
    inputSchema: sightlineMapInputSchema,
    execute: async (
      {
        budget = 2000,
        focus,
        maxFiles,
        live = false,
        refresh = false,
      }: SightlineMapInput,
      { experimental_context },
    ): Promise<SightlineMapResult> => {
      const sb = await resolveSandbox(
        experimental_context,
        "sightline_map",
        "build a map",
      );
      if (!sb.ok) return { success: false, error: sb.error };
      const { sandbox } = sb;

      const focusList = Array.isArray(focus) ? focus : focus ? [focus] : [];
      const resolvedFocus: string[] = [];
      for (const entry of focusList) {
        const abs = resolveWorkspacePath(entry, sandbox.workingDirectory);
        if (!abs) {
          return {
            success: false,
            error: `Focus '${entry}' is outside the workspace directory.`,
          };
        }
        resolvedFocus.push(
          toDisplayPath(abs, sandbox.workingDirectory) || entry,
        );
      }

      const args = ["map", "--budget", String(budget)];
      if (maxFiles !== undefined) args.push("--max-files", String(maxFiles));
      if (live) args.push("--live");
      for (const f of resolvedFocus) {
        args.push("--focus", f);
      }

      let r = await runSightline(sandbox, args, {
        allowAutoIndex: !live,
        refresh: !live && refresh,
      });

      // If indexed map failed after auto-indexing on a scoped request, fall
      // back to --live mode so the agent still gets an immediate structural map.
      // Do NOT fall back when the caller explicitly asked to refresh the index:
      // a live map on a stale index would hide that the requested rebuild failed.
      const initialNoIndex =
        !r.ok &&
        !live &&
        !refresh &&
        resolvedFocus.length > 0 &&
        (r.indexBuildFailed === true || NO_INDEX_RE.test(r.stderr));
      if (initialNoIndex) {
        r = await runSightline(sandbox, [...args, "--live"], {
          allowAutoIndex: false,
        });
      }

      if (!r.ok) return { success: false, error: r.error };

      const warning = r.stderr.trim() || undefined;
      return {
        success: true,
        map: r.stdout.trimEnd(),
        truncated:
          r.stdout.includes("omitted by budget") ||
          r.stdout.includes("narrow:"),
        ...(warning ? { warning } : {}),
      };
    },
  });

// --------------------------------------------------------------- sightline_list

const sightlineListInputSchema = z.object({
  path: z
    .string()
    .optional()
    .describe(
      "Workspace-relative directory to inventory. Default: '.' (whole workspace).",
    ),
  budget: z
    .number()
    .int()
    .min(200)
    .max(200_000)
    .optional()
    .describe("Token budget for the output. Default: 4000."),
  symbols: z
    .boolean()
    .optional()
    .describe(
      "Count declarations per file (default: true). Set false for a 4x faster, " +
        "smaller listing when you only need names and sizes.",
    ),
});

export type SightlineListInput = z.infer<typeof sightlineListInputSchema>;

export interface SightlineListResult {
  success: boolean;
  listing?: string;
  truncated?: boolean;
  warning?: string;
  error?: string;
}

export const sightlineListTool = () =>
  tool({
    description: `Every file in one directory, with size and declaration count.

WHEN TO USE:
- You need to know what files exist, not what the code does
- Checking a file exists before reading it

WHEN NOT TO USE:
- What a codebase does (use sightline_map)
- A name across directories (use sightline_find)

Lists every non-binary file, including configs and dotfiles. symbols:false is 4x faster.`,
    inputSchema: sightlineListInputSchema,
    execute: async (
      {
        path: requested = ".",
        budget = 4000,
        symbols = true,
      }: SightlineListInput,
      { experimental_context },
    ): Promise<SightlineListResult> => {
      const sb = await resolveSandbox(
        experimental_context,
        "sightline_list",
        "list",
      );
      if (!sb.ok) return { success: false, error: sb.error };
      const { sandbox } = sb;

      const abs = resolveWorkspacePath(requested, sandbox.workingDirectory);
      if (!abs) {
        return {
          success: false,
          error: `Path '${requested}' is outside the workspace directory.`,
        };
      }

      const display = toDisplayPath(abs, sandbox.workingDirectory) || ".";
      const args = ["list", "--budget", String(budget), "--direct"];
      if (!symbols) args.push("--no-symbols");
      args.push("--", display);

      const r = await runSightline(sandbox, args, { allowAutoIndex: false });
      if (!r.ok) return { success: false, error: r.error };

      const warning = r.stderr.trim() || undefined;
      return {
        success: true,
        listing: r.stdout.trimEnd(),
        truncated: r.stdout.includes("narrow:"),
        ...(warning ? { warning } : {}),
      };
    },
  });

// --------------------------------------------------------------- sightline_file

const sightlineFileInputSchema = z.object({
  path: z
    .string()
    .describe(
      "Workspace-relative path to the file whose declarations you want.",
    ),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Rebuild the index incrementally before reading (use after editing the file).",
    ),
});

export type SightlineFileInput = z.infer<typeof sightlineFileInputSchema>;

export interface SightlineFileResult {
  success: boolean;
  outline?: string;
  warning?: string;
  error?: string;
}

export const sightlineFileTool = () =>
  tool({
    description: `Declarations in one file, with signatures, plus its imports.

WHEN TO USE:
- You need a file's API surface, not its implementation
- Checking a signature before calling something

WHEN NOT TO USE:
- You are about to EDIT it (use read; the body is where the bug is)
- The file is under ~100 lines (just read it)

~40 tokens per file; reading a 50 KB file costs ~13,000.`,
    inputSchema: sightlineFileInputSchema,
    execute: async (
      { path: requested, refresh = false }: SightlineFileInput,
      { experimental_context },
    ): Promise<SightlineFileResult> => {
      const sb = await resolveSandbox(
        experimental_context,
        "sightline_file",
        "inspect file",
      );
      if (!sb.ok) return { success: false, error: sb.error };
      const { sandbox } = sb;

      const abs = resolveWorkspacePath(requested, sandbox.workingDirectory);
      if (!abs) {
        return {
          success: false,
          error: `Path '${requested}' is outside the workspace directory.`,
        };
      }

      const display = toDisplayPath(abs, sandbox.workingDirectory) || requested;
      const r = await runSightline(sandbox, ["file", "--", display], {
        refresh,
      });

      if (!r.ok) {
        if (
          r.stderr.includes("not in index") ||
          r.stdout.includes("not in index")
        ) {
          return {
            success: false,
            error:
              `'${display}' is not in the index. It may be binary, generated, or ` +
              "outside the indexed set. Use read instead.",
          };
        }
        return { success: false, error: r.error };
      }

      const warning = r.stderr.trim() || undefined;
      return {
        success: true,
        outline: r.stdout.trimEnd(),
        ...(warning ? { warning } : {}),
      };
    },
  });

// --------------------------------------------------------------- sightline_find

const sightlineFindInputSchema = z.object({
  query: z
    .string()
    .describe(
      "Substring or regular expression to match against declaration names and signatures.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum results. Default: 30."),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Rebuild the index incrementally before searching (use after editing files).",
    ),
});

export type SightlineFindInput = z.infer<typeof sightlineFindInputSchema>;

export interface SightlineFindResult {
  success: boolean;
  matches?: string;
  count?: number;
  warning?: string;
  error?: string;
}

export const sightlineFindTool = () =>
  tool({
    description: `Find declarations by name or signature.

WHEN TO USE:
- You know the name and want its location
- Finding a definition rather than a usage

WHEN NOT TO USE:
- A string literal, error message, or usage count (use grep)
- You do not know the name yet (use sightline_map)
- What imports a module (use sightline_callers)

One result per definition, ordered by importance.`,
    inputSchema: sightlineFindInputSchema,
    execute: async (
      { query, limit = 30, refresh = false }: SightlineFindInput,
      { experimental_context },
    ): Promise<SightlineFindResult> => {
      const sb = await resolveSandbox(
        experimental_context,
        "sightline_find",
        "search symbols",
      );
      if (!sb.ok) return { success: false, error: sb.error };
      const { sandbox } = sb;

      const r = await runSightline(
        sandbox,
        ["find", "--limit", String(limit), "--", query],
        { refresh },
      );
      if (!r.ok) return { success: false, error: r.error };

      const trimmed = r.stdout.trimEnd();
      const warning = r.stderr.trim() || undefined;
      if (!trimmed || NO_SYMBOL_MATCH_RE.test(trimmed.trim())) {
        return {
          success: true,
          matches: trimmed,
          count: 0,
          ...(warning ? { warning } : {}),
        };
      }

      const lines = trimmed
        .split("\n")
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.length > 0 &&
            !/^no symbol matching /i.test(line) &&
            !/^warning:/i.test(line),
        );
      if (lines.length === 0) {
        return {
          success: true,
          matches: trimmed,
          count: 0,
          ...(warning ? { warning } : {}),
        };
      }
      return {
        success: true,
        matches: trimmed,
        count: lines.length,
        ...(warning ? { warning } : {}),
      };
    },
  });

// ------------------------------------------------------------ sightline_callers

const sightlineCallersInputSchema = z.object({
  symbol: z.string().describe("Exact declaration name."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum files to list. Default: 20."),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Rebuild the index incrementally before resolving callers (use after editing files).",
    ),
});

export type SightlineCallersInput = z.infer<typeof sightlineCallersInputSchema>;

export interface SightlineCallersResult {
  success: boolean;
  report?: string;
  notFound?: boolean;
  definingCount?: number;
  truncated?: boolean;
  warning?: string;
  error?: string;
}

export const sightlineCallersTool = () =>
  tool({
    description: `Which files import the file that defines a symbol.

WHEN TO USE:
- Before editing a shared function, to see the blast radius
- Checking whether something is used before deleting it

WHEN NOT TO USE:
- Finding the definition itself (use sightline_find)
- Individual call sites (use grep)

Replaces a grep plus a read per hit.`,
    inputSchema: sightlineCallersInputSchema,
    execute: async (
      { symbol, limit = 20, refresh = false }: SightlineCallersInput,
      { experimental_context },
    ): Promise<SightlineCallersResult> => {
      const sb = await resolveSandbox(
        experimental_context,
        "sightline_callers",
        "resolve callers",
      );
      if (!sb.ok) return { success: false, error: sb.error };
      const { sandbox } = sb;

      const r = await runSightline(
        sandbox,
        ["callers", "--limit", String(limit), "--", symbol],
        { refresh },
      );
      if (!r.ok) return { success: false, error: r.error };

      const report = r.stdout.trimEnd();
      const warning = r.stderr.trim() || undefined;
      if (NO_FILE_DEFINES_RE.test(report.trim())) {
        return {
          success: true,
          report,
          notFound: true,
          definingCount: 0,
          ...(warning ? { warning } : {}),
        };
      }

      const definingMatches = report.match(DEFINING_HEADER_RE) ?? [];
      const explicitTruncation =
        /(?:\btruncated\b|\bomitted\b|\bshowing\s+\d+\s+of\s+\d+)/i.test(
          report,
        );
      const listedCallerFiles = (report.match(/^\s{4,}[^\s].*$/gm) ?? [])
        .length;
      return {
        success: true,
        report,
        notFound: false,
        definingCount: definingMatches.length,
        truncated: explicitTruncation || listedCallerFiles >= limit,
        ...(warning ? { warning } : {}),
      };
    },
  });
