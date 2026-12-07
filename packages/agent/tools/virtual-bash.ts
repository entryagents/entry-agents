import { tool } from "ai";
import { Bash } from "just-bash";
import { z } from "zod";

const MAX_VIRTUAL_FILES = 100;
const MAX_VIRTUAL_OUTPUT_CHARS = 24_000;

const virtualBashInputSchema = z.object({
  command: z
    .string()
    .min(1)
    .describe(
      "Shell command or pipeline to run in memory using just-bash (supports ls, cat, grep, sed, awk, jq, find, sort, uniq, wc, diff, head, tail, cut, tr, mkdir, cp, mv, rm, etc. with zero VM boot cost).",
    ),
  files: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Optional map of virtual file paths (e.g. '/work/app.ts') to UTF-8 text contents to mount into the in-memory filesystem before executing.",
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      "Working directory inside the virtual filesystem (default '/work').",
    ),
  readBackPaths: z
    .array(z.string())
    .optional()
    .describe(
      "Optional list of virtual file paths to read back after the command finishes (e.g. modified files or generated patches).",
    ),
});

export type VirtualBashInput = z.infer<typeof virtualBashInputSchema>;

/**
 * Sandbox-free virtual bash & filesystem execution powered by `vercel-labs/just-bash`.
 * Runs entirely in memory on the host with zero Boxd VM wake cost and zero cold-boot
 * latency — ideal for text/code transforms, grep/sed/awk/jq pipelines, diff/patch
 * previews, and quick file inspections without provisioning a Linux VM.
 */
export const virtualBashTool = tool({
  description:
    "Sandbox-free in-memory bash & virtual filesystem (`just-bash`). Run shell pipelines (grep, sed, awk, jq, diff, sort, uniq, wc, find, cat, etc.) on mounted files with ZERO VM boot latency or compute cost. Prefer this over `bash` whenever the task does not require real OS packages, daemons, full dependency installs, or live Linux processes.",
  inputSchema: virtualBashInputSchema,
  execute: async (input) => {
    try {
      const mountedFiles: Record<string, string> = {};
      if (input.files) {
        const entries = Object.entries(input.files).slice(0, MAX_VIRTUAL_FILES);
        for (const [rawPath, content] of entries) {
          const normalized = rawPath.startsWith("/")
            ? rawPath
            : `/work/${rawPath}`;
          mountedFiles[normalized] = content;
        }
      }

      const cwd = input.cwd
        ? input.cwd.startsWith("/")
          ? input.cwd
          : `/work/${input.cwd}`
        : "/work";

      const bash = new Bash({
        files: mountedFiles,
        cwd,
      });

      const result = await bash.exec(input.command);
      const rawStdout = result.stdout ?? "";
      const rawStderr = result.stderr ?? "";
      const stdoutTruncated = rawStdout.length > MAX_VIRTUAL_OUTPUT_CHARS;
      const stderrTruncated = rawStderr.length > MAX_VIRTUAL_OUTPUT_CHARS;

      let readBack: Record<string, string> | undefined;
      if (input.readBackPaths && input.readBackPaths.length > 0) {
        readBack = {};
        for (const rawPath of input.readBackPaths.slice(0, 20)) {
          const target = rawPath.startsWith("/") ? rawPath : `/work/${rawPath}`;
          const catRes = await bash.exec(`cat ${JSON.stringify(target)}`);
          if (catRes.exitCode === 0) {
            readBack[target] = catRes.stdout.slice(0, MAX_VIRTUAL_OUTPUT_CHARS);
          }
        }
      }

      return {
        success: result.exitCode === 0,
        exitCode: result.exitCode,
        stdout: stdoutTruncated
          ? rawStdout.slice(0, MAX_VIRTUAL_OUTPUT_CHARS)
          : rawStdout,
        stderr: stderrTruncated
          ? rawStderr.slice(0, MAX_VIRTUAL_OUTPUT_CHARS)
          : rawStderr,
        truncated: stdoutTruncated || stderrTruncated,
        ...(readBack ? { files: readBack } : {}),
      };
    } catch (error) {
      return {
        success: false,
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        truncated: false,
      };
    }
  },
});
