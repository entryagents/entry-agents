import { asSchema, tool, type ToolSet, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import { settleBestEffortWithin } from "@/lib/chat/bounded-step-cleanup";
import type { McpServerConfig, McpToolSetResult } from "@entry-agents/agent";

type StdioConfig = Extract<McpServerConfig, { transport: "stdio" }>;
const names = z.string().min(1).max(128);
function needsApproval(
  _input: unknown,
  context: ToolExecutionOptions,
): boolean {
  const mode = (
    context.experimental_context as { permissionMode?: string } | undefined
  )?.permissionMode;
  return (mode ?? "ask") === "ask";
}

/** Serialisable discovery surface only; installing the tools never starts a
 * guest process. Explicit list/call operations enter the same workspace gate
 * and close their exact MCP connection even on failure. */
export function createLazyStdioTools(params: {
  servers: StdioConfig[];
  connect: (server: StdioConfig) => Promise<McpToolSetResult>;
  redact: (value: string) => string;
  /** Injectable only to test the bounded shutdown without wall-clock delay. */
  closeTimeoutMs?: number;
}): ToolSet {
  const servers = new Map(
    params.servers.map((server) => [server.name, server]),
  );
  if (!servers.size) return {};
  const allowed = [...servers.keys()].sort().join(", ");
  async function using<T>(
    serverName: string,
    action: (connected: McpToolSetResult) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const server = servers.get(serverName);
    if (!server) throw new Error("Unknown configured workspace MCP server");
    signal?.throwIfAborted();
    const connected = await params.connect(server);
    try {
      signal?.throwIfAborted();
      if (connected.failures.length)
        throw new Error("Workspace MCP server could not connect");
      return await action(connected);
    } finally {
      await settleBestEffortWithin(
        () => connected.close(),
        params.closeTimeoutMs ?? 5_000,
      );
    }
  }
  const bounded = (value: unknown) => {
    const rendered = params.redact(JSON.stringify(value) ?? "");
    return rendered.length <= 16_000
      ? rendered
      : rendered.slice(0, 16_000) + "\n[output truncated]";
  };
  return {
    workspace_mcp_list: tool({
      description: `Explicitly open one configured stdio MCP server in the active workspace and list its available tools. Use only when needed. Servers: ${allowed}.`,
      inputSchema: z.object({ server: names }),
      needsApproval,
      execute: async ({ server }, context) =>
        using(
          server,
          async (connected) =>
            bounded(
              (connected.toolsByServer?.[server] ?? []).map((item) => ({
                name: item.name,
                description: item.description,
                inputSchema: connected.tools[item.namespacedName]
                  ? asSchema(connected.tools[item.namespacedName]!.inputSchema)
                      .jsonSchema
                  : undefined,
              })),
            ),
          context.abortSignal,
        ),
    }),
    workspace_mcp_call: tool({
      description: `Explicitly invoke one tool on a configured stdio MCP server in the active workspace. Use workspace_mcp_list first to discover exact names and arguments. Each call reconnects; process-local state is not persistent between calls. Servers: ${allowed}.`,
      inputSchema: z.object({
        server: names,
        tool: names,
        arguments: z.record(z.string(), z.unknown()),
      }),
      needsApproval,
      execute: async (input, context) =>
        using(
          input.server,
          async (connected) => {
            const entries = connected.toolsByServer?.[input.server] ?? [];
            const match = entries.find((item) => item.name === input.tool);
            if (
              !match ||
              entries.filter(
                (item) => item.namespacedName === match.namespacedName,
              ).length !== 1
            )
              throw new Error("Unknown or ambiguous workspace MCP tool");
            const definition = connected.tools[match.namespacedName];
            if (!definition?.execute)
              throw new Error("Workspace MCP tool cannot be executed");
            const schema = asSchema(definition.inputSchema);
            const validated = await schema.validate?.(input.arguments);
            if (validated && !validated.success)
              throw new Error("Workspace MCP argument validation failed");
            const result = await definition.execute(
              (validated?.value ?? input.arguments) as never,
              context,
            );
            return bounded(result);
          },
          context.abortSignal,
        ),
    }),
  };
}
