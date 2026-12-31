import { afterEach, expect, mock, test } from "bun:test";
import { webSearchTool } from "./web-search";
import { validatePublicWebUrl } from "./web-fetch-safety";
mock.module("./public-web-read", () => ({
  fetchPinnedPublicRead: async (
    url: string,
    options: {
      method: string;
      headers?: Record<string, string>;
      signal: AbortSignal;
    },
  ) => ({
    parsed: await validatePublicWebUrl(url, options.signal),
    response: await globalThis.fetch(url, { ...options, redirect: "manual" }),
  }),
}));
const { MAX_BODY_LENGTH, webFetchTool } = await import("./fetch");

const realFetch = globalThis.fetch;
const oldScaleDown = process.env.SCALEDOWN_API_KEY;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (oldScaleDown === undefined) delete process.env.SCALEDOWN_API_KEY;
  else process.env.SCALEDOWN_API_KEY = oldScaleDown;
});
const publicUrl = "https://93.184.216.34/source";
const options = (experimental_context: unknown) => ({
  toolCallId: "fixture",
  messages: [],
  experimental_context,
});
function fixtureContext(withSandbox: boolean) {
  const beforeCommand = mock(async () => {
    throw new Error("Public lookup must never start a workspace");
  });
  const writeFile = mock(async () => {
    throw new Error("Public lookup must never write to workspace");
  });
  return {
    beforeCommand,
    writeFile,
    context: {
      model: "inert-fixture",
      ...(withSandbox
        ? {
            sandbox: {
              state: { type: "boxd", machineId: "stale-metadata" },
              workingDirectory: "/fixture",
              writeFile,
            },
          }
        : {}),
      sandboxLifecycleHooks: { beforeCommand },
    },
  };
}

test("public lookup with no workspace, or retained sandbox metadata, never requests a workspace or writes a truncated body", async () => {
  delete process.env.SCALEDOWN_API_KEY;
  for (const [retained, flag, long] of [
    [false, undefined, false],
    [false, true, true],
    [true, true, true],
    [true, true, false],
  ] as const) {
    const { beforeCommand, writeFile, context } = fixtureContext(retained);
    const request = mock(
      async () =>
        new Response(long ? "x".repeat(MAX_BODY_LENGTH + 1) : "Public source", {
          headers: { "content-type": "text/plain" },
        }),
    );
    globalThis.fetch = request as unknown as typeof fetch;
    const result = await webFetchTool.execute!(
      { url: publicUrl, sandboxFree: flag },
      options(context),
    );
    expect(result).toMatchObject({
      success: true,
      status: 200,
      truncated: long,
    });
    expect(result).not.toHaveProperty("savedTo");
    expect(beforeCommand).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  }
});

test("sandbox-free research preserves the existing public URL and redirect policy, and never wakes a stale workspace", async () => {
  delete process.env.SCALEDOWN_API_KEY;
  const { beforeCommand, context } = fixtureContext(true);
  const request = mock(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/forbidden" },
      }),
  );
  globalThis.fetch = request as unknown as typeof fetch;
  const result = await webFetchTool.execute!(
    { url: publicUrl, sandboxFree: true },
    options(context),
  );
  expect(result).toMatchObject({
    success: false,
    error: expect.stringContaining("public host"),
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(beforeCommand).not.toHaveBeenCalled();
});

test("sandbox-free mode preserves secret URL locking and strips cross-origin auth", async () => {
  delete process.env.SCALEDOWN_API_KEY;
  const { beforeCommand, context } = fixtureContext(true);
  const secret = {
    name: "FIXTURE_SECRET",
    value: "synthetic-fixture",
    allowedHosts: ["93.184.216.34"],
  };
  const request = mock(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://93.184.216.35/other" },
      }),
  );
  globalThis.fetch = request as unknown as typeof fetch;
  const result = await webFetchTool.execute!(
    {
      url: publicUrl,
      sandboxFree: true,
      headers: { Authorization: "Bearer {{SECRET:FIXTURE_SECRET}}" },
    },
    options({ ...context, secrets: [secret] }),
  );
  expect(result).toMatchObject({
    success: false,
    error: expect.stringContaining("restricted"),
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(beforeCommand).not.toHaveBeenCalled();
  let forwarded: Headers | undefined;
  let count = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (++count === 1)
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.216.35/public" },
      });
    forwarded = new Headers(init?.headers);
    return new Response("Public result");
  }) as unknown as typeof fetch;
  expect(
    await webFetchTool.execute!(
      {
        url: publicUrl,
        sandboxFree: true,
        headers: { Authorization: "Bearer fixture", Cookie: "fixture=1" },
      },
      options(context),
    ),
  ).toMatchObject({ success: true });
  expect(forwarded?.has("Authorization")).toBe(false);
  expect(forwarded?.has("Cookie")).toBe(false);
});

test("explicit public-research flag never waives permission or accepts mutating requests, and binary response has no workspace fallback", async () => {
  const { beforeCommand, context } = fixtureContext(true);
  const request = mock(
    async () =>
      new Response("bytes", { headers: { "content-type": "image/png" } }),
  );
  globalThis.fetch = request as unknown as typeof fetch;
  const result = await webFetchTool.execute!(
    { url: publicUrl, sandboxFree: true },
    options(context),
  );
  expect(result).toMatchObject({
    success: false,
    error: expect.stringContaining("textual or HTML alternative"),
  });
  expect(result).not.toMatchObject({ error: expect.stringContaining("bash") });
  expect(
    await webFetchTool.execute!(
      { url: publicUrl, sandboxFree: true, method: "POST" },
      options(context),
    ),
  ).toMatchObject({ success: false });
  expect(request).toHaveBeenCalledTimes(1);
  expect(beforeCommand).not.toHaveBeenCalled();
  const needsApproval = webFetchTool.needsApproval;
  expect(typeof needsApproval).toBe("function");
  if (typeof needsApproval === "function")
    expect(
      await needsApproval(
        { url: publicUrl, sandboxFree: true },
        options({ ...context, permissionMode: "ask" }),
      ),
    ).toBe(true);
});

test("root public research search then source fetch completes with zero workspace demand", async () => {
  // No real provider or network calls; force a synthetic provider selection.
  const keys = [
    "PARALLEL_API_KEY",
    "WEB_SEARCH_POLICY",
    "WEB_SEARCH_MAX_COST_MICRO_USD",
  ] as const;
  const old = keys.map((key) => process.env[key]);
  try {
    process.env.PARALLEL_API_KEY = "fixture-provider";
    process.env.WEB_SEARCH_POLICY = "parallel";
    process.env.WEB_SEARCH_MAX_COST_MICRO_USD = "1000";
    const { beforeCommand, writeFile, context } = fixtureContext(true);
    let requestCount = 0;
    globalThis.fetch = (async (url: string) => {
      requestCount++;
      if (url === "https://api.parallel.ai/v1/search")
        return new Response(
          JSON.stringify({
            results: [
              {
                url: publicUrl,
                title: "Entry Agents",
                publish_date: null,
                excerpts: ["Cloud workspace"],
              },
            ],
          }),
        );
      if (url === publicUrl) return new Response("Public source only");
      throw new Error("Unexpected network target");
    }) as unknown as typeof fetch;
    const results = await webSearchTool.execute!(
      {
        queries: ["Entry Agents cloud agents"],
        objective: "Find everything about Entry Agents",
      },
      options(context),
    );
    expect(results).toMatchObject({
      success: true,
      results: [{ url: publicUrl, title: "Entry Agents" }],
    });
    expect(
      await webFetchTool.execute!(
        { url: publicUrl, sandboxFree: true },
        options(context),
      ),
    ).toMatchObject({ success: true, body: "Public source only" });
    expect(requestCount).toBe(2);
    expect(beforeCommand).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  } finally {
    for (let i = 0; i < keys.length; i++) {
      const value = old[i];
      if (value === undefined) delete process.env[keys[i]!];
      else process.env[keys[i]!] = value;
    }
  }
});

test("binary archive hints never echo resolved secret URL values", async () => {
  const { context } = fixtureContext(true);
  globalThis.fetch = mock(
    async () =>
      new Response("bytes", { headers: { "content-type": "application/zip" } }),
  ) as unknown as typeof fetch;
  const result = await webFetchTool.execute!(
    { url: publicUrl + "?token={{SECRET:FIXTURE_SECRET}}", sandboxFree: true },
    options({
      ...context,
      secrets: [
        {
          name: "FIXTURE_SECRET",
          value: "fixture-private-value",
          allowedHosts: ["93.184.216.34"],
        },
      ],
    }),
  );
  expect(result).toMatchObject({
    success: false,
    error: expect.stringContaining("archive_tool"),
  });
  expect(JSON.stringify(result)).not.toContain("fixture-private-value");
});
