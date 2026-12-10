import {
  buildCompletedTasksPollScript,
  parseCompletedTasksOutput,
  type CompletedBackgroundTask,
  type Sandbox,
} from "@entry-agents/sandbox";
import type { ModelMessage } from "ai";

export const BACKGROUND_TASK_REMINDER_MARKER = "[Background task completed]";
const MAX_OUTPUT_TAIL_CHARS = 2_400;
const POLL_TIMEOUT_MS = 3_000;

/**
 * Extracts active background task IDs from conversation history (emitted by
 * `bash({ detached: true })` tool results) and filters out any IDs that have
 * already been reported via a `[Background task completed]` reminder message.
 *
 * Because this re-derives state directly from message history, background task
 * auto-notifications survive workflow suspend/resume and serverless hops.
 */
export function extractPendingBackgroundTaskIds(
  messages: readonly ModelMessage[],
  inMemoryIds?: ReadonlySet<string>,
  reportedIds?: ReadonlySet<string>,
): string[] {
  const discovered = new Set<string>(inMemoryIds);
  const alreadyNotified = new Set<string>(reportedIds);

  for (const msg of messages) {
    if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .map((part) =>
                  part && typeof part === "object" && "text" in part
                    ? String((part as { text?: unknown }).text ?? "")
                    : "",
                )
                .join("\n")
            : "";
      if (text.includes(BACKGROUND_TASK_REMINDER_MARKER)) {
        const matches = text.matchAll(/Task `([a-zA-Z0-9_.-]+)`/g);
        for (const match of matches) {
          if (match[1]) alreadyNotified.add(match[1]);
        }
      }
      continue;
    }

    if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const output = (part as { output?: unknown }).output;
        if (!output || typeof output !== "object") continue;

        const value =
          "value" in output && output.value && typeof output.value === "object"
            ? (output.value as Record<string, unknown>)
            : (output as Record<string, unknown>);

        if (
          typeof value.backgroundTaskId === "string" &&
          value.backgroundTaskId.trim()
        ) {
          discovered.add(value.backgroundTaskId.trim());
        } else if (typeof value.stdout === "string") {
          const idMatch = value.stdout.match(
            /\(command ID:\s*([a-zA-Z0-9_.-]+)\)/,
          );
          if (idMatch?.[1]) {
            discovered.add(idMatch[1]);
          }
        }
      }
    }
  }

  return Array.from(discovered).filter((id) => !alreadyNotified.has(id));
}

function formatDurationSeconds(
  startedAt: number | null,
  finishedAt: number | null,
): string | null {
  if (
    typeof startedAt !== "number" ||
    typeof finishedAt !== "number" ||
    finishedAt < startedAt
  ) {
    return null;
  }
  const ms = finishedAt - startedAt;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Formats one or more completed background tasks into a compact reminder
 * message injected before the next model step.
 */
export function formatBackgroundTaskReminders(
  tasks: readonly CompletedBackgroundTask[],
): string {
  const sections = tasks.map((task) => {
    const status =
      task.exitCode === 0
        ? "succeeded (exit 0)"
        : task.exitCode !== null
          ? `failed (exit ${task.exitCode})`
          : "exited";
    const dur = formatDurationSeconds(task.startedAt, task.finishedAt);
    const header = `- Task \`${task.id}\`${task.command ? ` (\`${task.command}\`)` : ""} ${status}${dur ? ` in ${dur}` : ""}. Log: \`${task.logPath}\``;
    const tail = task.outputTail.trim();
    if (!tail) {
      return header;
    }
    const boundedTail =
      tail.length > MAX_OUTPUT_TAIL_CHARS
        ? `... (truncated)\n${tail.slice(-MAX_OUTPUT_TAIL_CHARS)}`
        : tail;
    return `${header}\nOutput tail:\n\`\`\`\n${boundedTail}\n\`\`\``;
  });

  return `${BACKGROUND_TASK_REMINDER_MARKER}\n${sections.join("\n\n")}`;
}

/**
 * Fast, non-fatal check for completed background tasks inside the sandbox.
 * Marks notified IDs in `reportedIds` so they are never emitted twice.
 */
export async function pollCompletedBackgroundTasks(params: {
  sandbox: Pick<Sandbox, "exec" | "workingDirectory">;
  taskIds: readonly string[];
  reportedIds?: Set<string>;
  tailLines?: number;
}): Promise<CompletedBackgroundTask[]> {
  const { sandbox, taskIds, reportedIds, tailLines = 30 } = params;
  if (taskIds.length === 0) {
    return [];
  }
  try {
    const script = buildCompletedTasksPollScript(taskIds, tailLines);
    const result = await sandbox.exec(
      script,
      sandbox.workingDirectory,
      POLL_TIMEOUT_MS,
    );
    const completed = parseCompletedTasksOutput(result.stdout);
    if (reportedIds) {
      for (const task of completed) {
        reportedIds.add(task.id);
      }
    }
    return completed;
  } catch {
    // Non-fatal: never block or fail a model step because of a background poll.
    return [];
  }
}
