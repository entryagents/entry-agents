import {
  getGitInfo,
  listWorkspaceFiles,
  readWorkspaceFile,
  runShellCommand,
  writeWorkspaceFile,
} from "@/lib/tauri-bridge";
import type {
  AppSettings,
  ChatMessage,
  PermissionMode,
  ToolCallRecord,
} from "@/types";

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

const READ_ONLY_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List files and directories inside the current local workspace.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the contents of a workspace-relative file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description: "Read the current git branch, status, and diff.",
      parameters: { type: "object", properties: {} },
    },
  },
];

const MUTATING_TOOLS = [
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a workspace-relative file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command in the workspace directory.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

export interface RunAgentParams {
  settings: AppSettings;
  workspacePath: string | null;
  mode: PermissionMode;
  history: ChatMessage[];
  signal: AbortSignal;
  onUpdate: (content: string, toolCalls: ToolCallRecord[]) => void;
  requestPermission: (
    toolName: string,
    summary: string,
  ) => Promise<"allow_once" | "allow_always" | "deny">;
}

export async function runLocalAgentTurn({
  settings,
  workspacePath,
  mode,
  history,
  signal,
  onUpdate,
  requestPermission,
}: RunAgentParams): Promise<{ content: string; toolCalls: ToolCallRecord[] }> {
  if (!settings.apiKey.trim()) {
    throw new Error("Add your API key in Settings (Ctrl+,) to start chatting.");
  }

  const baseUrl = settings.apiBaseUrl.replace(/\/+$/, "");
  const isPlan = mode === "plan";
  const tools =
    workspacePath === null
      ? []
      : isPlan
        ? READ_ONLY_TOOLS
        : [...READ_ONLY_TOOLS, ...MUTATING_TOOLS];

  const systemPrompt = [
    "You are Entry, a calm, exact local coding agent running inside Entry Desktop.",
    workspacePath
      ? `Active workspace: ${workspacePath}`
      : "No workspace folder is open yet. Answer directly or ask the user to open a folder.",
    isPlan
      ? "PLAN MODE IS ACTIVE: Inspect the codebase with read-only tools and present a clear, concise implementation plan. Do not attempt to edit files or run commands."
      : "Use tools to inspect, edit, and verify changes directly in the workspace.",
  ].join("\n\n");

  const apiMessages: OpenAIMessage[] = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({
      role: m.role,
      content: m.content,
    })),
  ];

  const toolCalls: ToolCallRecord[] = [];
  let finalContent = "";
  const sessionAllowed = new Set<string>(settings.alwaysAllowTools);

  for (let step = 0; step < 12; step++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: settings.model,
        messages: apiMessages,
        ...(tools.length > 0 ? { tools } : {}),
      }),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(
        `Model request failed (${res.status}): ${errText.slice(0, 240)}`,
      );
    }

    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: "function";
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = json.choices?.[0]?.message;
    const text = msg?.content ?? "";
    const calls = msg?.tool_calls ?? [];

    if (text) {
      finalContent = finalContent ? `${finalContent}\n\n${text}` : text;
      onUpdate(finalContent, [...toolCalls]);
    }

    if (calls.length === 0) {
      break;
    }

    apiMessages.push({
      role: "assistant",
      content: text || null,
      tool_calls: calls,
    });

    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        args = {};
      }

      const record: ToolCallRecord = {
        id: call.id,
        name: call.function.name,
        args,
        status: "running",
      };
      toolCalls.push(record);
      onUpdate(finalContent, [...toolCalls]);

      const isMutating =
        call.function.name === "write_file" ||
        call.function.name === "run_command";

      if (isPlan && isMutating) {
        record.status = "denied";
        record.output = "Blocked in Plan mode";
        onUpdate(finalContent, [...toolCalls]);
        apiMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: "Blocked: Plan mode is read-only.",
        });
        continue;
      }

      if (
        mode === "ask" &&
        isMutating &&
        !sessionAllowed.has(call.function.name)
      ) {
        const summary =
          call.function.name === "write_file"
            ? `Write ${String(args.path ?? "")}`
            : `Run: ${String(args.command ?? "")}`;
        const decision = await requestPermission(call.function.name, summary);
        if (decision === "deny") {
          record.status = "denied";
          record.output = "Denied by user";
          onUpdate(finalContent, [...toolCalls]);
          apiMessages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "User denied this action.",
          });
          continue;
        }
        if (decision === "allow_always") {
          sessionAllowed.add(call.function.name);
        }
      }

      try {
        let output = "";
        if (!workspacePath) {
          throw new Error("No workspace folder open");
        }
        if (call.function.name === "list_files") {
          const files = await listWorkspaceFiles(workspacePath);
          output = files
            .map((f) => (f.is_dir ? `${f.path}/` : f.path))
            .join("\n");
        } else if (call.function.name === "read_file") {
          output = await readWorkspaceFile(
            workspacePath,
            String(args.path ?? ""),
          );
        } else if (call.function.name === "write_file") {
          await writeWorkspaceFile(
            workspacePath,
            String(args.path ?? ""),
            String(args.content ?? ""),
          );
          output = `Wrote ${String(args.path ?? "")}`;
        } else if (call.function.name === "run_command") {
          const resShell = await runShellCommand(
            workspacePath,
            String(args.command ?? ""),
          );
          output = `Exit ${resShell.exit_code}\n${resShell.stdout}${resShell.stderr ? `\nSTDERR:\n${resShell.stderr}` : ""}`;
        } else if (call.function.name === "git_status") {
          const git = await getGitInfo(workspacePath);
          output = git.is_repo
            ? `Branch: ${git.branch}\n${git.status || "(clean)"}\n${git.diff.slice(0, 8000)}`
            : "Not a git repository";
        } else {
          output = `Unknown tool: ${call.function.name}`;
        }

        record.status = "done";
        record.output = output.slice(0, 6000);
        onUpdate(finalContent, [...toolCalls]);
        apiMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: output.slice(0, 12000),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        record.status = "error";
        record.output = message;
        onUpdate(finalContent, [...toolCalls]);
        apiMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `Error: ${message}`,
        });
      }
    }
  }

  return { content: finalContent, toolCalls };
}
