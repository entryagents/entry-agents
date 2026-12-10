import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  buildCompletedTasksPollScript,
  buildDetachedSpawnScript,
  ENTRY_PIDS_DIR,
  parseCompletedTasksOutput,
} from "@entry-agents/sandbox";
import {
  BACKGROUND_TASK_REMINDER_MARKER,
  extractPendingBackgroundTaskIds,
  formatBackgroundTaskReminders,
  pollCompletedBackgroundTasks,
} from "./background-tasks";

describe("background-tasks auto-reminder", () => {
  test("buildDetachedSpawnScript writes atomic .done.json sentinel on exit", () => {
    const script = buildDetachedSpawnScript(
      "pnpm install",
      "cmd_bg_1",
      "/workspace",
    );
    expect(script).toContain(`${ENTRY_PIDS_DIR}/cmd_bg_1.done.json`);
    expect(script).toContain(`"exitCode":%s,"finishedAt":%s`);
    expect(script).toContain("setsid nohup bash -c");
  });

  test("parseCompletedTasksOutput parses completed task exit code, metadata, and tail logs", () => {
    const stdout = [
      "---ENTRY_DONE---",
      "ID:cmd_bg_1",
      'DONE:{"exitCode":0,"finishedAt":1700000025000}',
      'META:{"id":"cmd_bg_1","command":"pnpm install","cwd":"/workspace","startedAt":1700000000000,"logPath":"/tmp/entry_pids/cmd_bg_1.log"}',
      "LOGS_START",
      "Packages: +142",
      "Done in 25.0s",
      "LOGS_END",
    ].join("\n");

    const parsed = parseCompletedTasksOutput(stdout);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      id: "cmd_bg_1",
      exitCode: 0,
      command: "pnpm install",
      cwd: "/workspace",
      startedAt: 1700000000000,
      finishedAt: 1700000025000,
      logPath: "/tmp/entry_pids/cmd_bg_1.log",
      outputTail: "Packages: +142\nDone in 25.0s",
    });

    const reminder = formatBackgroundTaskReminders(parsed);
    expect(reminder).toContain(BACKGROUND_TASK_REMINDER_MARKER);
    expect(reminder).toContain(
      "Task `cmd_bg_1` (`pnpm install`) succeeded (exit 0) in 25.0s",
    );
    expect(reminder).toContain("Done in 25.0s");
  });

  test("extractPendingBackgroundTaskIds discovers tasks from tool results and skips already notified ones", () => {
    const messages: ModelMessage[] = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "bash",
            output: {
              type: "json",
              value: {
                success: true,
                backgroundTaskId: "cmd_install_1",
                stdout:
                  "Process started in background (command ID: cmd_install_1).",
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "tc2",
            toolName: "bash",
            output: {
              type: "json",
              value: {
                success: true,
                backgroundTaskId: "cmd_build_2",
              },
            },
          },
        ],
      },
      {
        role: "user",
        content: `${BACKGROUND_TASK_REMINDER_MARKER}\n- Task \`cmd_install_1\` (\`pnpm install\`) succeeded (exit 0) in 12.0s.`,
      },
    ];

    const pending = extractPendingBackgroundTaskIds(messages);
    expect(pending).toEqual(["cmd_build_2"]);
  });

  test("pollCompletedBackgroundTasks executes poll script and marks notified IDs once", async () => {
    const reported = new Set<string>();
    const script = buildCompletedTasksPollScript(["cmd_build_2"], 20);
    expect(script).toContain("cmd_build_2");
    expect(script).toContain(".done.json");
    expect(script).toContain(".notified");

    const completed = await pollCompletedBackgroundTasks({
      sandbox: {
        workingDirectory: "/workspace",
        exec: async () => ({
          success: true,
          exitCode: 0,
          stdout: [
            "---ENTRY_DONE---",
            "ID:cmd_build_2",
            'DONE:{"exitCode":1,"finishedAt":1700000010000}',
            'META:{"id":"cmd_build_2","command":"pnpm build","cwd":"/workspace","startedAt":1700000002000,"logPath":"/tmp/entry_pids/cmd_build_2.log"}',
            "LOGS_START",
            "Error: type mismatch",
            "LOGS_END",
          ].join("\n"),
          stderr: "",
          truncated: false,
        }),
      },
      taskIds: ["cmd_build_2"],
      reportedIds: reported,
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]?.exitCode).toBe(1);
    expect(reported.has("cmd_build_2")).toBe(true);
  });
});
