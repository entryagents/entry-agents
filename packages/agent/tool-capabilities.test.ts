import { afterEach, beforeEach, expect, test } from "bun:test";
import { openAgent } from "./open-agent";

const originalFetch = globalThis.fetch;
const requests: string[][] = [];
const messages: string[] = [];
const imageSchemas: unknown[] = [];
const model = {
  id: "fixture/model",
  gatewayProtocols: ["openai-chat"],
  gatewayConfig: {
    baseURL: "https://fixture.invalid/v1",
    apiKey: "fixture-only",
  },
};
const image = {
  generate: async () => {
    throw new Error("No actual image generation in fixture");
  },
};
const vercel = {
  connected: true,
  run: async () => {
    throw new Error("No actual Vercel operation in fixture");
  },
  request: async () => {
    throw new Error("No actual Vercel operation in fixture");
  },
};
beforeEach(() => {
  requests.length = 0;
  messages.length = 0;
  imageSchemas.length = 0;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) !== "https://fixture.invalid/v1/chat/completions")
        throw new Error("Blocked external request");
      const body = JSON.parse(String(init?.body)) as {
        tools?: Array<{ function: { name: string; parameters?: unknown } }>;
        messages?: unknown;
      };
      requests.push(body.tools?.map((tool) => tool.function.name) ?? []);
      messages.push(JSON.stringify(body.messages ?? []));
      imageSchemas.push(
        body.tools?.find((tool) => tool.function.name === "generate_image")
          ?.function.parameters,
      );
      return Response.json({
        id: "fixture-completion",
        model: "fixture/model",
        created: 1,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Fixture response" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      });
    },
    { preconnect: () => {} },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("provider receives no native Vercel/image tool when host context unavailable", async () => {
  await openAgent.generate({
    prompt: "Hello",
    options: { model, vercel: { ...vercel, connected: false } },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toContain("generate_image");
  expect(requests[0]).not.toContain("vercel_cli");
  expect(requests[0]).not.toContain("vercel_api");
  expect(messages[0]).toContain(
    "Native image generation is temporarily unavailable",
  );
  expect(messages[0]).not.toContain(
    "Native image generation is not configured",
  );
});
test("connected Vercel and configured image tools remain declared", async () => {
  await openAgent.generate({
    prompt: "Hello",
    options: { model, vercel, generateImage: image },
  });
  expect(requests[0]).toContain("generate_image");
  expect(requests[0]).toContain("vercel_cli");
  expect(requests[0]).toContain("vercel_api");
  expect(imageSchemas[0]).toBeDefined();
  expect(JSON.stringify(imageSchemas[0])).not.toContain('"quality"');
});
test("explicit toolset cannot re-enable absent capability", async () => {
  await openAgent.generate({
    prompt: "Hello",
    options: { model, toolset: ["generate_image", "vercel_api", "calculate"] },
  });
  expect(requests[0]).toEqual(["calculate"]);
});

test("direct execution still fails closed without capability context", async () => {
  const { generateImageTool } = await import("./tools/generate-image");
  const { vercelApiTool } = await import("./tools/vercel-api");
  const { vercelCliTool } = await import("./tools/vercel");
  const context = {
    toolCallId: "fixture",
    messages: [],
    experimental_context: {
      model: "fixture",
      vercel: { ...vercel, connected: false },
    },
  };
  const imageResult = await generateImageTool.execute!(
    { prompt: "Fixture", aspectRatio: "1:1", saveToWorkspace: false },
    context,
  );
  const apiResult = await vercelApiTool().execute!(
    { path: "v9/projects" },
    context,
  );
  const cliResult = await vercelCliTool().execute!({ args: "whoami" }, context);
  expect(imageResult).toMatchObject({
    success: false,
    error: expect.stringContaining("temporarily unavailable"),
  });
  expect(apiResult).toMatchObject({
    success: false,
    error: expect.stringContaining("No Vercel account"),
  });
  expect(cliResult).toMatchObject({
    success: false,
    error: expect.stringContaining("No Vercel account"),
  });
  expect(requests).toEqual([]);
});

test("actual provider schema exposes only selected model's supported image quality choices", async () => {
  await openAgent.generate({
    prompt: "Make an image",
    options: { model, generateImage: { ...image, qualities: ["low", "high"] } },
  });
  expect(imageSchemas[0]).toMatchObject({
    properties: { quality: { enum: ["low", "high"] } },
  });
});

test("actual provider request for ordinary no-workspace chat is truthful and preserves lazy build tools", async () => {
  for (const prompt of [
    "Hello",
    "Explain React hooks",
    "Review this pasted code: const x = 1",
    "Build me a new site",
  ]) {
    await openAgent.generate({ prompt, options: { model } });
  }
  expect(requests).toHaveLength(4);
  for (const [i, tools] of requests.entries()) {
    expect(tools).toContain("write");
    expect(tools).toContain("bash");
    expect(tools).toContain("web_search");
    expect(messages[i]).toContain(
      "No ready workspace context was supplied for this step",
    );
    expect(messages[i]).toContain(
      "No authenticated GitHub context is supplied for this step",
    );
    expect(messages[i]).not.toContain("running inside the Entry workspace");
    expect(messages[i]).not.toContain("Working directory:");
  }
});

test("local workspace without GitHub is not described as missing", async () => {
  await openAgent.generate({
    prompt: "Explain this code",
    options: {
      model,
      sandbox: {
        state: { type: "local", rootDir: "/fixture/local" },
        workingDirectory: "/fixture/local",
      },
    },
  });
  expect(messages[0]).toContain("Working directory: `/fixture/local`");
  expect(messages[0]).toContain(
    "A working directory is recorded for this step",
  );
  expect(messages[0]).toContain(
    "No authenticated GitHub context is supplied for this step",
  );
  expect(messages[0]).not.toContain("No ready workspace context was supplied");
});

test("provider receives separate account and repository context before any checkout", async () => {
  const never = async (): Promise<never> => {
    throw new Error("No GitHub operation in fixture");
  };
  const githubCallbacks = { commitAndPush: never, request: never, cli: never };
  await openAgent.generate({
    prompt: "List GitHub issues",
    options: { model, github: { ...githubCallbacks, hasRepo: false } },
  });
  await openAgent.generate({
    prompt: "Explain the linked repository",
    options: {
      model,
      github: {
        ...githubCallbacks,
        hasRepo: true,
        repoOwner: "fixture",
        repoName: "repo",
      },
    },
  });
  expect(messages[0]).toContain("no repository is linked in this context");
  expect(messages[1]).toContain(
    "Linked GitHub repository: fixture/repo. A link does not prove it has been checked out.",
  );
  expect(messages[1]).toContain(
    "No ready workspace context was supplied for this step",
  );
  expect(messages[1]).not.toContain("Working directory:");
  expect(requests[1]).toContain("github_read");
});

test("find everything about Entry Agents is public research even when a workspace is recorded", async () => {
  for (const sandbox of [
    undefined,
    {
      state: { type: "local" as const, rootDir: "/fixture/existing" },
      workingDirectory: "/fixture/existing",
    },
  ]) {
    await openAgent.generate({
      prompt: "find everything about Entry Agents",
      options: { model, ...(sandbox ? { sandbox } : {}) },
    });
  }
  expect(requests).toHaveLength(2);
  for (let i = 0; i < requests.length; i++) {
    expect(requests[i]).toContain("web_search");
    expect(requests[i]).toContain("web_fetch");
    expect(messages[i]).toContain("find everything about Entry Agents");
    expect(messages[i]).toContain(
      "A request to find everything about a named product is public research",
    );
    expect(messages[i]).toContain(
      "Do not inspect VM files merely because a workspace or repository link exists",
    );
    expect(messages[i]).toContain("sandboxFree: true");
    expect(messages[i]).toContain("useBuiltin: true");
  }
});
