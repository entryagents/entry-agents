import { expect, mock, test } from "bun:test";
import { tool } from "ai";
import { z } from "zod";
import type { McpToolSetResult, McpServerConfig } from "@entry-agents/agent";
import { createLazyStdioTools } from "./lazy-stdio-tools";

test("stdio configuration is inert until explicit list or tool call, closes exact connections", async () => {
  const execute = mock(async (input: { id: string }) => ({ id: input.id }));
  const close = mock(async () => {});
  const connect = mock(
    async (): Promise<McpToolSetResult> =>
      ({
        failures: [],
        close,
        tools: {
          local_read: tool({
            inputSchema: z.object({ id: z.string() }),
            execute,
          }),
        },
        toolsByServer: {
          local: [
            { name: "read", namespacedName: "local_read", description: "Read" },
          ],
        },
      }) as McpToolSetResult,
  );
  const tools = createLazyStdioTools({
    servers: [
      {
        name: "local",
        transport: "stdio",
        command: "synthetic",
      } as McpServerConfig & { transport: "stdio" },
    ],
    connect,
    redact: (value) => value,
  });
  expect(connect).not.toHaveBeenCalled();
  const context = { toolCallId: "test", messages: [] };
  await expect(
    tools.workspace_mcp_list!.execute!({ server: "unknown" } as never, context),
  ).rejects.toThrow("Unknown");
  expect(connect).not.toHaveBeenCalled();
  const list = await tools.workspace_mcp_list!.execute!(
    { server: "local" } as never,
    context,
  );
  expect(list).toContain("read");
  expect(close).toHaveBeenCalledTimes(1);
  const result = await tools.workspace_mcp_call!.execute!(
    { server: "local", tool: "read", arguments: { id: "synthetic" } } as never,
    context,
  );
  expect(result).toContain("synthetic");
  expect(close).toHaveBeenCalledTimes(2);
  await expect(
    tools.workspace_mcp_call!.execute!(
      { server: "local", tool: "read", arguments: { id: 1 } } as never,
      context,
    ),
  ).rejects.toThrow("validation");
  expect(close).toHaveBeenCalledTimes(3);
  expect(execute).toHaveBeenCalledTimes(1);
});

test("abort before discovery is inert; failed or hung close cannot block settled tool results", async () => {
  const close = mock(async (): Promise<void> => {
    await new Promise<void>(() => {});
  });
  const connect = mock(
    async (): Promise<McpToolSetResult> => ({
      tools: {},
      failures: [],
      toolsByServer: {},
      close,
    }),
  );
  const tools = createLazyStdioTools({
    servers: [{ name: "local", transport: "stdio", command: "synthetic" }],
    connect,
    redact: (value) => value,
    closeTimeoutMs: 5,
  });
  const controller = new AbortController();
  controller.abort();
  const ctx = {
    toolCallId: "cancel",
    messages: [],
    abortSignal: controller.signal,
  };
  await expect(
    tools.workspace_mcp_list!.execute!({ server: "local" } as never, ctx),
  ).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
  const result = await tools.workspace_mcp_list!.execute!(
    { server: "local" } as never,
    { toolCallId: "test", messages: [] },
  );
  expect(result).toBe("[]");
  expect(close).toHaveBeenCalledTimes(1);
  close.mockImplementationOnce(async () => {
    throw new Error("synthetic close failure");
  });
  expect(
    await tools.workspace_mcp_list!.execute!({ server: "local" } as never, {
      toolCallId: "test",
      messages: [],
    }),
  ).toBe("[]");
  expect(close).toHaveBeenCalledTimes(2);
});
