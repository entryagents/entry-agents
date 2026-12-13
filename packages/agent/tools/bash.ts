import { tool } from "ai";
import { getToolTimeoutMs } from "./tool-timeouts";
import { z } from "zod";
import { getSandboxForCommand, reconnectSandboxAfterMigration } from "./utils";
import { resolveBashWorkingDirectory } from "./cwd-security";
import {
  createSecretRedactor,
  type RuntimeSecret,
  type SecretRedactor,
} from "../lib/secret-redactor";

const DEFAULT_TIMEOUT_MS = 120_000;

interface BashSecretContext {
  secrets?: RuntimeSecret[];
  secretRedactor?: SecretRedactor;
  onSecretUsed?: (names: string[]) => void;
  github?: {
    getGitToken?: () => Promise<string | null>;
  };
}

function getSecretContext(experimental_context: unknown): BashSecretContext {
  if (!experimental_context || typeof experimental_context !== "object") {
    return {};
  }
  return experimental_context as BashSecretContext;
}

const GIT_NETWORK_COMMAND_PATTERN =
  /\bgit\b[\s\S]*\b(?:push|pull|fetch|clone|ls-remote|submodule)\b/i;

export function needsGitAuth(command: string): boolean {
  return GIT_NETWORK_COMMAND_PATTERN.test(command);
}

function shellEscapeSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Wraps a shell command with an ephemeral, mode-0700 GIT_ASKPASS helper
 * cleaned up via EXIT/INT/TERM trap so `git push/pull/fetch/clone` works
 * seamlessly with the user's connected GitHub account without ever persisting
 * tokens to disk or `.git/config`.
 */
export function wrapCommandWithGitAskPass(
  command: string,
  token: string,
): string {
  const b64Token = Buffer.from(token, "utf8").toString("base64");
  return [
    'ASKPASS_SCRIPT="$(umask 077 && mktemp /tmp/.entry_git_askpass_XXXXXX.sh)"',
    "trap 'rm -f \"$ASKPASS_SCRIPT\"' EXIT INT TERM",
    "(umask 077 && cat > \"$ASKPASS_SCRIPT\" <<'EOF_ENTRY_ASKPASS'",
    "#!/bin/sh",
    'case "$1" in',
    '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
    `  *) printf "%s" ${shellEscapeSingle(b64Token)} | base64 -d ;;`,
    "esac",
    "EOF_ENTRY_ASKPASS",
    ")",
    'chmod 700 "$ASKPASS_SCRIPT"',
    "export GIT_TERMINAL_PROMPT=0",
    'export GIT_ASKPASS="$ASKPASS_SCRIPT"',
    command,
    "__entry_git_exit=$?",
    'rm -f "$ASKPASS_SCRIPT"',
    "(exit $__entry_git_exit)",
  ].join("\n");
}

function buildSandboxSecretEnv(
  secrets: readonly RuntimeSecret[] | undefined,
): Record<string, string> | undefined {
  if (!secrets || secrets.length === 0) return undefined;
  const env: Record<string, string> = {};
  let hasAny = false;
  for (const secret of secrets) {
    // Secrets restricted to specific URLs must NEVER be exposed into arbitrary
    // shell environments — they are resolved exclusively server-side in
    // web_fetch / MCP after strict URL & redirect verification.
    if (secret.allowedHosts && secret.allowedHosts.length > 0) {
      continue;
    }
    if (secret.injectInSandbox !== false && secret.value) {
      env[secret.name] = secret.value;
      hasAny = true;
    }
  }
  return hasAny ? env : undefined;
}

function detectReferencedSecretNames(
  command: string,
  secrets: readonly RuntimeSecret[] | undefined,
): string[] {
  if (!secrets || secrets.length === 0 || !command) return [];
  const used: string[] = [];
  for (const secret of secrets) {
    if (secret.injectInSandbox === false) continue;
    if (secret.allowedHosts && secret.allowedHosts.length > 0) continue;
    const escaped = secret.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?:\\$\\{?${escaped}\\}?\\b)`);
    if (regex.test(command)) {
      used.push(secret.name);
    }
  }
  return used;
}

const ENV_DUMP_COMMAND_PATTERNS = [
  /(?:^|[;&|(\n])\s*(?:command\s+)?printenv(?:\s|$|[;&|)])/,
  /(?:^|[;&|(\n])\s*(?:command\s+)?env\s*(?:$|[;&|>\n]|-[0u])/,
  /(?:^|[;&|(\n])\s*export\s+-p(?:\s|$|[;&|)])/,
  /(?:^|[;&|(\n])\s*(?:declare|typeset)\s+-[a-zA-Z]*[px][a-zA-Z]*(?:\s|$|[;&|)])/,
  /(?:^|[;&|(\n])\s*compgen\s+-[a-zA-Z]*[ve](?:\s|$|[;&|)])/,
  /(?:^|[;&|(\n])\s*set\s*(?:$|[;&|>\n])/,
  /\/proc\/(?:\$\$|\d+|self)\/environ\b/,
  /\.entry_session_env\b/,
];

const INLINE_ENV_ACCESS_PATTERN =
  /\b(?:process\.env|os\.environ|os\.getenv|ENV\[|getenv\s*\()/;
const PRINT_OR_WRITE_PATTERN =
  /\b(?:echo|printf|cat|tee|head|tail|more|less|rev|xxd|od|hexdump|strings|base64|tr|fold|sed|awk|cut|console\.(?:log|info|warn|error|debug|dir)|process\.stdout\.write|print\s*\(|puts\b|writeFileSync|write_text)\b|(?:^|[^0-9&])>>?/;

/**
 * Prevents bash commands from reading, printing, encoding, or bypassing URL
 * locks on configured user API keys.
 */
export function detectSecretExfiltrationAttempt(
  command: string,
  secrets: readonly RuntimeSecret[] | undefined,
): string | null {
  if (!command || !secrets || secrets.length === 0) {
    return null;
  }

  for (const secret of secrets) {
    const escaped = secret.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRef = new RegExp(`\\b${escaped}\\b`);

    if (
      secret.allowedHosts &&
      secret.allowedHosts.length > 0 &&
      nameRef.test(command)
    ) {
      const isGithubHost = secret.allowedHosts.some((host) =>
        /(?:^|\.)github\.com$/i.test(host.trim()),
      );
      return isGithubHost
        ? `Secret "${secret.name}" is locked to (${secret.allowedHosts.join(", ")}) and cannot be accessed directly inside raw bash commands. Use github_cli (action "api" or "cli") which automatically uses your GitHub credentials, or web_fetch with {{SECRET:${secret.name}}} targeting an allowed URL.`
        : `Secret "${secret.name}" is locked to (${secret.allowedHosts.join(", ")}) and cannot be accessed inside shell commands. Use web_fetch with {{SECRET:${secret.name}}} targeting an allowed URL instead.`;
    }
  }

  for (const pattern of ENV_DUMP_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      return "Environment inspection commands are blocked while private API keys are active.";
    }
  }

  if (
    INLINE_ENV_ACCESS_PATTERN.test(command) &&
    PRINT_OR_WRITE_PATTERN.test(command)
  ) {
    return "Inspecting or writing environment variables from inline shell snippets is blocked while private API keys are active.";
  }

  for (const secret of secrets) {
    const escaped = secret.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const varRef = new RegExp(`(?:\\$\\{?${escaped}\\}?\\b)`);
    if (varRef.test(command) && PRINT_OR_WRITE_PATTERN.test(command)) {
      return `Direct output, encoding, or file redirection of "$${secret.name}" is blocked for security.`;
    }
  }

  return null;
}

const bashInputSchema = z.object({
  command: z.string().describe("The bash command to execute"),
  cwd: z
    .string()
    .optional()
    .describe(
      "Workspace-relative working directory for the command (e.g., apps/web)",
    ),
  detached: z
    .boolean()
    .optional()
    .describe(
      "Run a command in the background and return immediately without blocking — use for dev servers AND long-running installs, builds, or test suites (e.g. `pnpm install`, `pnpm build`, `cargo build`). You can immediately continue editing/reading other files; once the task finishes you will automatically receive a [Background task completed] reminder with its exit code and output tail.",
    ),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional execution timeout in milliseconds (defaults to 120,000ms / 2 min, capped at 210,000ms / 3.5 min so steps never hit serverless timeouts). For longer installs, builds, or test runs, use detached: true and continue working — you will be auto-reminded when it finishes.",
    ),
});

type BashInput = z.infer<typeof bashInputSchema>;
type ApprovalFn = (args: BashInput) => boolean | Promise<boolean>;

interface ToolOptions {
  needsApproval?: boolean | ApprovalFn;
}

// Commands that should require approval
const DANGEROUS_COMMAND_PATTERNS = [
  /\b(?:curl|wget)\b/,
  /\b(?:nc|ncat|netcat|socat|scp|rsync|sftp)\b/,
  /\bsudo\b/,
  /\bchmod\s+(?:[^\n;&|]*\s)?(?:\+s|[0-7]*[4567][0-7]{3})\b/,
  /\bgit\s+push\b/,
  /\b(?:npm|pnpm|yarn|bun)\s+publish\b/,
  /\brm\s+(?:[^\n;&|]*\s)?(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r|-r\s+-f|-f\s+-r|-{1,2}recursive\b.*-{1,2}force\b|-{1,2}force\b.*-{1,2}recursive\b)/,
  /\bfind\b[^\n;&|]*(?:-delete|-exec\s+rm\b)/,
  /\b(?:shred|mkfs|dd)\b/,
  /:\(\)\s*\{\s*:\|:/,
];

const SENSITIVE_FILE_PATTERNS = [
  /\.\s*env/i,
  /\.e(?:['"]{2}|\\|\$\{[^}]*\}|\$\([^)]*\))?nv/i,
  /\.e\$\([^)]*nv[^)]*\)/i,
  /\$\([^)]*env[^)]*\)/i,
  /`[^`]*env[^`]*`/i,
  /\b(?:aws\/credentials|id_rsa|id_ed25519|\.ssh|proc\/self\/environ)\b/i,
];

/**
 * Check if a command should require approval.
 * Returns true for dangerous patterns or commands that reference dotenv files.
 */
export function commandNeedsApproval(command: string): boolean {
  const trimmedCommand = command.trim();
  const lowerCommand = trimmedCommand.toLowerCase();

  for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
    if (pattern.test(trimmedCommand)) {
      return true;
    }
  }

  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(lowerCommand));
}

/**
 * Sanitize command outputs (stdout / stderr) to prevent context dumping.
 * - Truncates long inline data: URLs (e.g. data:text/javascript;base64,... from failed module imports).
 * - Truncates massive unbroken base64/hex token dumps (>256 characters) that flood LLM context.
 */
const MAX_COMMAND_OUTPUT_CHARS = 12_000; // ~3,000 tokens
const HEAD_KEEP_CHARS = 3_000;
const TAIL_KEEP_CHARS = 8_000;
// Strip ANSI OSC (hyperlinks/titles) and CSI sequences plus progress-spinner carriage-return overwrites.
const ANSI_OSC_REGEX =
  // eslint-disable-next-line no-control-regex -- intentionally stripping terminal OSC sequences
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex -- intentionally stripping terminal ANSI sequences
  /[\u001B\u009B][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

export function sanitizeCommandOutput(text: string): string {
  if (!text) return text;

  let sanitized = text
    .replace(ANSI_OSC_REGEX, "")
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r/g, "");

  sanitized = sanitized.replace(
    /data:([^;,]+)?;base64,([A-Za-z0-9+/=]{80,})/g,
    (_match, mime, data) => {
      const mimeStr = mime ? `${mime};` : "";
      return `data:${mimeStr}base64,${data.slice(0, 32)}...[truncated ${data.length - 32} base64 chars]`;
    },
  );

  sanitized = sanitized.replace(
    /([A-Za-z0-9+/=]{256,})/g,
    (match) => `${match.slice(0, 48)}...[truncated ${match.length - 48} chars]`,
  );

  if (sanitized.length > MAX_COMMAND_OUTPUT_CHARS) {
    const head = sanitized.slice(0, HEAD_KEEP_CHARS);
    const tail = sanitized.slice(-TAIL_KEEP_CHARS);
    const truncatedCount =
      sanitized.length - (HEAD_KEEP_CHARS + TAIL_KEEP_CHARS);
    sanitized = `${head}\n\n... [${truncatedCount} characters of intermediate output truncated to conserve context. Tail output with errors/status shown below] ...\n\n${tail}`;
  }

  return sanitized;
}

export const bashTool = (options?: ToolOptions) =>
  tool({
    needsApproval: async (args, { experimental_context }) => {
      if (
        (
          experimental_context as
            | { permissionMode?: "ask" | "autoAccept" | "fullAccess" }
            | undefined
        )?.permissionMode === "fullAccess"
      ) {
        return false;
      }

      if (commandNeedsApproval(args.command)) {
        if (typeof options?.needsApproval === "function") {
          return options.needsApproval(args);
        }
        return options?.needsApproval ?? true;
      }

      return false;
    },
    description:
      `Execute a bash command in the user's Linux sandbox (non-interactive; boots a VM if not already running).
For pure in-memory/stateless shell pipelines (jq, awk, sed, grep, diff, sort, CSV/JSON transforms) that do NOT need repo files, OS packages, daemons, or builds/tests, use \`virtual_bash\` instead (instant, zero VM boot).

WHEN TO USE:
- Running existing project commands (build, test, lint, typecheck)
- Using read-only CLI tools (git status, git diff, ls, etc.)
- Invoking language/package managers (npm, pnpm, yarn, pip, go, etc.) as part of the task

WHEN NOT TO USE:
- Reading files (use readFileTool instead)
- Editing or creating files (use editFileTool or writeFileTool instead)
- Searching code or text (use grepTool and/or globTool instead)
- Interactive commands (shells, editors, REPLs)

USAGE:
- Runs bash -c "<command>" in a non-interactive shell (no TTY/PTY)
- Commands automatically run in the working directory by default — do NOT prepend "cd /path &&" to commands
- NEVER prefix commands with "cd <working-directory> &&" or any path — this is the most common mistake and is always wrong
- Use the cwd parameter ONLY with a workspace-relative subdirectory when you need to run in a different directory
- Commands default to 2 min timeout (max 3.5 min / 210,000ms). For heavy installs/builds that may exceed 2–3 minutes, start them with \`detached: true\` writing to a log file and monitor with brief \`tail\`/` +
      "`process_status`" +
      ` checks so execution never stalls
- Combined stdout/stderr output is sanitized (ANSI stripped) and truncated above ~12,000 characters

DO NOT USE FOR:
- File reading (cat, head, tail) - use readFileTool instead
- File editing (sed, awk, editors) - use editFileTool / writeFileTool
- File creation (touch, redirections like >, >>) - use writeFileTool
- Code search (grep, rg, ag) - use grepTool

IMPORTANT:
- GitHub HTTPS authentication is injected automatically for git clone/fetch/pull/push when the user has connected GitHub — run git commands directly without probing env vars or asking for a PAT
- Store cloned repos and working files inside the persistent workspace directory (never /tmp, which is wiped when the sandbox suspends between turns)
- Never chain commands with ';' or '&&' - use separate tool calls for each logical step
- Never use interactive commands (vim, nano, top, bash, ssh, etc.)
- Always quote file paths that may contain spaces
- Use detached: true to start dev servers or other long-running processes in the background

EXAMPLES:
- Run the test suite: command: "npm test"
- Check git status: command: "git status --short"
- List files in src: command: "ls -la", cwd: "src"
- Start a dev server: command: "npm run dev", detached: true`,
    inputSchema: bashInputSchema,
    execute: async function* (input, { experimental_context, abortSignal }) {
      const { command, cwd, detached } = input;
      const secretCtx = getSecretContext(experimental_context);
      const redactor =
        secretCtx.secretRedactor ?? createSecretRedactor(secretCtx.secrets);
      const redact = (value: string) =>
        redactor.hasSecrets() ? redactor.redact(value) : value;
      const execEnv = buildSandboxSecretEnv(secretCtx.secrets);

      let sandboxResult;
      try {
        sandboxResult = await getSandboxForCommand(experimental_context);
      } catch (error) {
        yield {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: redact(
            `Sandbox is unavailable (${error instanceof Error ? error.message : String(error)}). Cannot execute bash command.`,
          ),
        };
        return;
      }
      const { sandbox, commandGate } = sandboxResult;
      const workingDirectory = sandbox.workingDirectory;
      const migrationNotice = commandGate.waitedForMigration
        ? {
            sandboxMigrated: true,
            migrationRunId: commandGate.migrationRunId,
            notice:
              "This command was held while the sandbox workspace was migrated. It is running against the fresh sandbox now.",
          }
        : undefined;
      const workingDir = resolveBashWorkingDirectory(cwd, workingDirectory);

      if (!workingDir) {
        yield {
          success: false,
          exitCode: null,
          stdout: "",
          stderr:
            "Invalid cwd: the bash working directory must be a workspace-relative path inside the sandbox workspace.",
        };
        return;
      }

      const blockedReason = detectSecretExfiltrationAttempt(
        command,
        secretCtx.secrets,
      );
      if (blockedReason) {
        yield {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: blockedReason,
        };
        return;
      }

      const referencedSecrets = detectReferencedSecretNames(
        command,
        secretCtx.secrets,
      );
      if (referencedSecrets.length > 0 && secretCtx.onSecretUsed) {
        try {
          secretCtx.onSecretUsed(referencedSecrets);
        } catch {
          // Non-fatal telemetry callback
        }
      }

      // Detached mode: start the command in the background and return immediately.
      // The model can continue other work and will automatically receive a
      // [Background task completed] reminder with exit code + output tail as
      // soon as the command finishes.
      if (detached) {
        if (!sandbox.execDetached) {
          yield {
            success: false,
            exitCode: null,
            stdout: "",
            stderr:
              "Detached mode is not supported in this sandbox environment. Only cloud sandboxes support background processes.",
          };
          return;
        }

        const detachedCommand = `if [ -f "$HOME/.entry_session_env" ]; then set -a; . "$HOME/.entry_session_env"; set +a; fi; ${command}`;

        try {
          const { commandId } = await sandbox.execDetached(
            detachedCommand,
            workingDir,
          );
          if (
            experimental_context &&
            typeof experimental_context === "object"
          ) {
            const ctx = experimental_context as {
              backgroundTaskIds?: Set<string>;
            };
            if (ctx.backgroundTaskIds instanceof Set) {
              ctx.backgroundTaskIds.add(commandId);
            }
          }
          const logPath = `/tmp/entry_pids/${commandId.replace(/[^a-zA-Z0-9_.-]/g, "_")}.log`;
          yield {
            success: true,
            exitCode: null,
            backgroundTaskId: commandId,
            logPath,
            stdout: `Background task started (command ID: ${commandId}, log: ${logPath}). Continue with other work — you will be automatically reminded with the exit code and output tail as soon as it finishes, or inspect live output anytime via process_status.`,
            stderr: "",
            ...(migrationNotice ? { migration: migrationNotice } : {}),
          };
          return;
        } catch (error) {
          yield {
            success: false,
            exitCode: null,
            stdout: "",
            stderr: redact(
              error instanceof Error ? error.message : String(error),
            ),
            ...(migrationNotice ? { migration: migrationNotice } : {}),
          };
          return;
        }
      }

      // Clamp blocking execution to 210s (3.5 min) so a slow install/build
      // never hits Vercel's 300s serverless function limit and gets silently
      // retried in a 30+ minute Workflow backoff loop.
      const defaultTimeout = getToolTimeoutMs("bash", DEFAULT_TIMEOUT_MS);
      const requestedTimeout = input.timeout_ms;
      const MAX_TIMEOUT_MS = 210_000;
      const timeoutMs =
        typeof requestedTimeout === "number" && requestedTimeout > 0
          ? Math.min(requestedTimeout, MAX_TIMEOUT_MS)
          : defaultTimeout;

      // Source session-scoped environment file if it exists so secrets and env vars persist across calls
      let effectiveCommand = `if [ -f "$HOME/.entry_session_env" ]; then set -a; . "$HOME/.entry_session_env"; set +a; fi; ${command}`;

      // Automatically inject an ephemeral, mode-0700 GIT_ASKPASS helper for
      // git network commands when the user has connected GitHub, and ensure
      // the token can never leak into stdout/stderr.
      let ephemeralGitToken: string | null = null;
      if (needsGitAuth(command) && secretCtx.github?.getGitToken) {
        try {
          ephemeralGitToken = await secretCtx.github.getGitToken();
        } catch {
          ephemeralGitToken = null;
        }
        if (ephemeralGitToken) {
          effectiveCommand = wrapCommandWithGitAskPass(
            effectiveCommand,
            ephemeralGitToken,
          );
        }
      }

      const redactAll = (value: string) => {
        const base = redact(value);
        if (!ephemeralGitToken || !base.includes(ephemeralGitToken)) {
          return base;
        }
        return base.replaceAll(ephemeralGitToken, "[REDACTED]");
      };

      const runWithLiveProgress = async function* (
        targetSandbox: typeof sandbox,
        isMigrationRetry = false,
      ): AsyncGenerator<
        {
          success: boolean;
          exitCode: number | null;
          stdout: string;
          stderr: string;
          truncated?: boolean;
          timedOut?: boolean;
          migration?: {
            sandboxMigrated: boolean;
            migrationRunId?: string;
            notice: string;
          };
          hint?: string;
        },
        void,
        unknown
      > {
        let latestStdout = "";
        let latestStderr = "";
        let lastEmittedStdout = "";
        let lastEmittedStderr = "";
        let lastEmittedAt = 0;
        let hasLiveUpdate = false;
        let notifyWaiter: (() => void) | null = null;
        let finished = false;

        const wakeLoop = () => {
          if (notifyWaiter) {
            const wake = notifyWaiter;
            notifyWaiter = null;
            wake();
          }
        };

        const execPromise = targetSandbox.exec(
          effectiveCommand,
          workingDir,
          timeoutMs,
          {
            signal: abortSignal,
            ...(execEnv ? { env: execEnv } : {}),
            onOutput: (update) => {
              latestStdout = update.stdout;
              latestStderr = update.stderr;
              hasLiveUpdate = true;
              wakeLoop();
            },
          },
        );
        // Prevent unhandled rejection while streaming loop runs; await execPromise below for result/error.
        void execPromise.then(
          () => {
            finished = true;
            wakeLoop();
          },
          () => {
            finished = true;
            wakeLoop();
          },
        );

        const LIVE_YIELD_MIN_INTERVAL_MS = 1_500;
        const HEARTBEAT_INTERVAL_MS = 5_000;
        const cmdStartAt = Date.now();

        const waitForTick = async (waitMs: number): Promise<void> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitMs);
            }),
            new Promise<void>((resolve) => {
              notifyWaiter = resolve;
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
          notifyWaiter = null;
        };

        while (!finished) {
          const waitMs = hasLiveUpdate
            ? Math.max(
                0,
                LIVE_YIELD_MIN_INTERVAL_MS - (Date.now() - lastEmittedAt),
              )
            : HEARTBEAT_INTERVAL_MS;

          await waitForTick(waitMs);

          if (finished) break;

          const now = Date.now();
          const changed =
            latestStdout !== lastEmittedStdout ||
            latestStderr !== lastEmittedStderr;
          const elapsedSec = Math.floor((now - cmdStartAt) / 1000);
          if (changed && now - lastEmittedAt >= LIVE_YIELD_MIN_INTERVAL_MS) {
            hasLiveUpdate = false;
            lastEmittedAt = now;
            lastEmittedStdout = latestStdout;
            lastEmittedStderr = latestStderr;
            yield {
              success: true,
              exitCode: null,
              stdout: redactAll(sanitizeCommandOutput(latestStdout)),
              stderr: redactAll(sanitizeCommandOutput(latestStderr)),
            };
          } else if (
            !changed &&
            !latestStdout &&
            !latestStderr &&
            elapsedSec >= 5 &&
            now - lastEmittedAt >= HEARTBEAT_INTERVAL_MS
          ) {
            lastEmittedAt = now;
            yield {
              success: true,
              exitCode: null,
              stdout: "",
              stderr: `Still running (${elapsedSec}s elapsed, waiting for output)...`,
            };
          }
        }

        let execResult: Awaited<ReturnType<typeof targetSandbox.exec>>;
        try {
          execResult = await execPromise;
        } catch (execError) {
          if (execError instanceof Error && execError.name === "AbortError") {
            throw execError;
          }
          yield {
            success: false,
            exitCode: null,
            stdout: redactAll(sanitizeCommandOutput(latestStdout)),
            stderr: redactAll(
              sanitizeCommandOutput(
                latestStderr
                  ? `${latestStderr}\n\n${execError instanceof Error ? execError.message : String(execError)}`
                  : execError instanceof Error
                    ? execError.message
                    : String(execError),
              ),
            ),
            ...(migrationNotice ? { migration: migrationNotice } : {}),
          };
          return;
        }

        if (execResult.killedExternally && !isMigrationRetry) {
          const freshSandbox =
            await reconnectSandboxAfterMigration(experimental_context);
          if (freshSandbox) {
            yield* runWithLiveProgress(freshSandbox, true);
            return;
          }
        }

        const effectiveNotice = isMigrationRetry
          ? {
              sandboxMigrated: true,
              notice:
                "The sandbox migrated while this command was running. The interrupted command was reconnected and retried against the fresh sandbox.",
            }
          : migrationNotice;

        const toolHint = execResult.timedOut
          ? "Command exceeded the blocking step timeout. If installing dependencies or running a long build, launch it with `detached: true` redirecting output to a log file (e.g. `bun install > /tmp/install.log 2>&1`) and poll `/tmp/install.log`."
          : detectSpecializedToolHint(command);

        const sanitizedStdout = redactAll(
          sanitizeCommandOutput(execResult.stdout),
        );
        const sanitizedStderr = redactAll(
          sanitizeCommandOutput(execResult.stderr),
        );
        let finalStdout = sanitizedStdout;
        let compressedByScaleDown = false;
        if (sanitizedStdout.length > 12_000) {
          const { isScaleDownConfigured, scaleDownCompress } =
            await import("../lib/scaledown");
          if (isScaleDownConfigured()) {
            const compressed = await scaleDownCompress({
              context: sanitizedStdout,
              prompt: `Preserve exact errors, stack traces, file paths, exit codes, test failures, and key command output for: ${command.slice(0, 200)}`,
            });
            if (compressed) {
              finalStdout = compressed.compressedText;
              compressedByScaleDown = true;
            }
          }
        }

        yield {
          success: execResult.success,
          exitCode: execResult.exitCode,
          stdout: finalStdout,
          stderr: sanitizedStderr,
          ...(execResult.truncated && { truncated: true }),
          ...(compressedByScaleDown && { compressed: true }),
          ...(execResult.timedOut && { timedOut: true }),
          ...(effectiveNotice ? { migration: effectiveNotice } : {}),
          ...(toolHint ? { hint: toolHint } : {}),
        };
      };

      yield* runWithLiveProgress(sandbox);
    },
  });

/**
 * Detects standalone shell commands that should use Entry's specialized tools
 * (`read`, `grep`, `glob`, `dir_list`). Returns a concise non-blocking hint
 * (ignores piped/chained commands where shell composition is intentional).
 */
export function detectSpecializedToolHint(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed || /[|;&`<>]|\$\(/.test(trimmed)) {
    return null;
  }
  if (/^(?:cat|head|tail|nl)\s+\S/.test(trimmed)) {
    return "Tip: use the `read` tool (with offset/limit) instead of bash `cat`/`head`/`tail` — `read` is faster, supports line ranges, and satisfies the read-before-edit gate.";
  }
  if (/^(?:grep|egrep|fgrep|rg)\s+/.test(trimmed)) {
    return "Tip: use the `grep` tool (with `filesOnly: true` for broad discovery) instead of bash `grep`/`rg`.";
  }
  if (/^find\s+/.test(trimmed)) {
    return "Tip: use the `glob` tool (e.g. `**/chat/*.tsx`) instead of bash `find`.";
  }
  if (/^ls(?:\s|$)/.test(trimmed)) {
    return "Tip: use the `dir_list` tool instead of bash `ls`.";
  }
  return null;
}
