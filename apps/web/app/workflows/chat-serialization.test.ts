import { describe, expect, test } from "bun:test";

/**
 * Regression test for the production run `wrun_41M3880KMW0GVKCWFQNXBGM686`
 * that died with:
 *
 *   [workflow-sdk] Serialization failed
 *     context step arguments
 *     problematicValue undefined
 *   [workflow-sdk] Non-retryable error while committing workflow suspension
 *
 * The Workflow SDK persists step arguments and return values across
 * process boundaries, and it cannot serialize `undefined`. A `USER_ERROR`
 * of this kind is not retried -- it terminates the run, which is why a
 * single agent tool call could kill a whole chat turn.
 *
 * The trigger: `vercel.request` and `github_cli`'s api action both
 * declare `params` as OPTIONAL in their tool schemas
 * (packages/agent/types.ts), because a call genuinely needs no params.
 * The agent then omits it, and the workflow closure passed that raw
 * `undefined` straight into a `"use step"` function.
 *
 * So the invariant under test is narrow and worth pinning: whatever the
 * agent tool hands a step must never contain `undefined`, and a step's
 * declared parameter shape must make `undefined` unrepresentable so
 * TypeScript enforces it at every call site.
 */

/**
 * Mirrors how the SDK validates a step payload: any `undefined` value in
 * an argument object is unserializable. Rebuilt locally because the SDK
 * package is not resolvable in a dependency-less checkout.
 */
function isSerializableStepArgument(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }
  if (value === null || typeof value !== "object") {
    return true;
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (!isSerializableStepArgument(entry)) {
      return false;
    }
  }
  return true;
}

describe("step argument serialization", () => {
  test("an omitted tool params must not reach a step as undefined", () => {
    // The exact shape the agent's `vercel.request` tool produces when it
    // calls an endpoint that needs no params.
    const toolInput: {
      method: string;
      path: string;
      params?: Record<string, unknown>;
    } = {
      method: "GET",
      path: "v13/deployments",
    };

    const stepArguments = {
      userId: "user-1",
      method: toolInput.method,
      path: toolInput.path,
      params: toolInput.params ?? {},
    };

    expect(isSerializableStepArgument(stepArguments)).toBe(true);
    expect(stepArguments.params).toEqual({});
  });

  test("the pre-fix shape (raw passthrough) is exactly what failed", () => {
    // Documents why the guard exists: without `?? {}` the argument object
    // is unserializable, which is the reported production failure.
    const toolInput: {
      method: string;
      path: string;
      params?: Record<string, unknown>;
    } = {
      method: "GET",
      path: "v13/deployments",
    };

    const brokenArguments = {
      userId: "user-1",
      method: toolInput.method,
      path: toolInput.path,
      params: toolInput.params,
    };

    expect(isSerializableStepArgument(brokenArguments)).toBe(false);
  });

  test("a present params object is preserved untouched", () => {
    const stepArguments = {
      userId: "user-1",
      method: "POST",
      path: "v9/projects/x/env",
      params: { key: "DATABASE_URL", value: "postgres://..." },
    };

    expect(isSerializableStepArgument(stepArguments)).toBe(true);
    expect(Object.keys(stepArguments.params)).toEqual(["key", "value"]);
  });

  test("nested undefined anywhere in a step argument is rejected", () => {
    // The failure is not specific to a top-level field -- the SDK walks
    // the whole payload, so a nested `undefined` fails the same way.
    expect(isSerializableStepArgument({ a: { b: undefined }, c: 1 })).toBe(
      false,
    );
  });
});

describe("the workflow source keeps the step boundary undefined-free", () => {
  /**
   * Source-level guard. Both tool closures that feed the two steps must
   * normalise `input.params`, and the step signatures must declare
   * `params` as required. This test fails loudly if someone reintroduces
   * the raw passthrough that took down production run
   * wrun_41M3880KMW0GVKCWFQNXBGM686.
   */
  const readChatSource = () =>
    Bun.file(new URL("chat.ts", import.meta.url)).text();

  test("no step call passes `params: input.params` verbatim", async () => {
    const source = await readChatSource();
    expect(source).not.toContain("params: input.params,");
  });

  test("the two agent API steps normalise the tool input", async () => {
    const source = await readChatSource();
    const normalisations = source.match(/params: input\.params \?\? \{\}/g);
    // One for performAgentGithubApiRequest, one for
    // performAgentVercelApiRequest.
    expect(normalisations?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  test("the steps declare params as required, not optional", async () => {
    const source = await readChatSource();
    // The type-level backstop: making it required means any future caller
    // that forgets `?? {}` is a compile error rather than a runtime
    // non-retryable SerializationError.
    expect(source).not.toContain("params?: Record<string, unknown>;");
  });
});

describe("closures never cross the workflow -> step boundary", () => {
  const readChatSource = () =>
    Bun.file(new URL("chat.ts", import.meta.url)).text();

  /**
   * Regression for PR #13 (6f336cd), which put the sandbox-lifecycle
   * callbacks directly into `agentOptions`:
   *
   *   sandboxControl: {
   *     status: () => getSandboxStatusStep(options.sessionId),
   *     ...
   *   }
   *
   * `agentOptions` is passed to `runAgentStep` as a STEP ARGUMENT, and
   * functions are not serializable -- the repo documents this twice
   * (SerializableGithubContext, SerializableVercelContext) precisely
   * because the SDK then fails the run with
   *
   *   Serialization failed / context step arguments / problematicValue
   *   undefined
   *
   * a non-retryable USER_ERROR that dies on the first mid-turn
   * suspension. The fix keeps only plain data in `agentOptions` and
   * rebuilds the closures inside the step.
   */
  test("sandboxControl crosses as plain data, not as closures", async () => {
    const source = await readChatSource();
    expect(source).toContain("sandboxControl: {\n        sessionId:");
    expect(source).not.toContain(
      "status: () => getSandboxStatusStep(options.sessionId)",
    );
  });

  test("WorkflowAgentOptions omits every field that holds functions", async () => {
    const source = await readChatSource();
    const omitted = source.match(
      /type WorkflowAgentOptions = Omit<[\s\S]*?>/u,
    )?.[0];
    expect(omitted).toBeDefined();
    for (const field of [
      "github",
      "vercel",
      "sandboxControl",
      "automationMemory",
      "preparedContextGuard",
    ]) {
      expect(omitted).toContain(`"${field}"`);
    }
  });

  test("the closures are rebuilt inside runAgentStep", async () => {
    const source = await readChatSource();
    // Rebuild happens inside the model step from `controlContext`, the plain-data carrier.
    // Every rebuilt control is guarded before invoking a provider operation.
    expect(source).toMatch(
      /status:\s*\(\)\s*=>\s*guardedWorkspaceControl\(\(\)\s*=>\s*getSandboxStatusStep\(controlContext\.sessionId\)/u,
    );
    expect(source).toMatch(
      /await prepareWorkspace\.checkRetainedControl\(\);\s*if \(abortController\.signal\.aborted\) throw createAbortError\(\);\s*return action\(\);/u,
    );
    const controls = source.match(
      /sandboxControl: controlContext\s*\? \{([\s\S]*?)\}\s*:\s*undefined,/u,
    )?.[1];
    expect(controls).toBeDefined();
    const rebuilt = controls?.match(/\bguardedWorkspaceControl\(/gu) ?? [];
    expect(rebuilt).toHaveLength(16);
  });
});

describe("durable execution workflow hygiene", () => {
  test("non-workflow modules (DB client and sandbox adapters) never declare top-level 'use step'", async () => {
    const nonWorkflowFiles = [
      "../../lib/db/client-impl.ts",
      "../../../../packages/sandbox/boxd/connect.ts",
      "../../../../packages/sandbox/boxd/sandbox.ts",
      "../../../../packages/sandbox/error-utils.ts",
      "../../../../packages/sandbox/local/sandbox.ts",
      "../../../../packages/sandbox/registry.ts",
    ];
    for (const relPath of nonWorkflowFiles) {
      const text = await Bun.file(new URL(relPath, import.meta.url)).text();
      expect(text).not.toMatch(/^\s*["']use step["']/m);
    }
  });

  test("workflow modules use dynamic imports inside steps for Node/DB/sandbox dependencies", async () => {
    const workflowFiles = [
      "archive-sandbox-stop.ts",
      "sandbox-provisioning.ts",
      "chat-sandbox-runtime.ts",
      "chat-sandbox-control.ts",
      "chat-post-finish.ts",
      "chat-compaction.ts",
    ];
    for (const file of workflowFiles) {
      const text = await Bun.file(new URL(file, import.meta.url)).text();
      expect(text).not.toMatch(
        /^import\s+(?!type\b).*from\s+["'](?:@\/lib\/db\/|@entry-agents\/sandbox|node:|@entry-agents\/agent(?!\/tool-message-pairing["']))/m,
      );
    }
  });

  test("the tool pairing workflow import is a dependency-free pure module", async () => {
    const text = await Bun.file(
      new URL(
        "../../../../packages/agent/context-management/tool-message-pairing.ts",
        import.meta.url,
      ),
    ).text();
    // Only erased type imports are permitted in this explicitly allowed leaf.
    expect(text).not.toMatch(/^import\s+(?!type\b)/m);
    expect(text).not.toMatch(/\b(?:import|require)\s*\(/);
  });

  test("dequeue persists user message and queue update in one transaction without nested workflow steps", async () => {
    const postFinish = await Bun.file(
      new URL("chat-post-finish.ts", import.meta.url),
    ).text();
    const dequeue = postFinish.slice(
      postFinish.indexOf(
        "export async function dequeueQueuedPromptWithAdmission",
      ),
      postFinish.indexOf(
        "export async function dequeueNextQueuedUserMessageInternal",
      ),
    );
    expect(dequeue).toContain("db.transaction");
    expect(dequeue.indexOf(".insert(chatMessages)")).toBeLessThan(
      dequeue.indexOf(".update(chats)"),
    );
    expect(dequeue).not.toContain("persistUserMessage");
    expect(dequeue.indexOf('.for("share")')).toBeLessThan(
      dequeue.indexOf('.for("update", { of: chats })'),
    );
    expect(dequeue.indexOf("evaluateManagedFeatureAccess({")).toBeLessThan(
      dequeue.indexOf(".insert(chatMessages)"),
    );
  });

  test("Vercel durable workflow transport has request cancellation disabled while chat HTTP cancellation stays scoped", async () => {
    const vercelConfig = (await Bun.file(
      new URL("../../vercel.json", import.meta.url),
    ).json()) as {
      functions?: Record<
        string,
        { supportsCancellation?: boolean; maxDuration?: string | number }
      >;
    };
    expect(
      vercelConfig.functions?.["app/.well-known/workflow/v1/**"]
        ?.supportsCancellation,
    ).toBe(false);
    expect(
      vercelConfig.functions?.["app/.well-known/workflow/v1/**"]?.maxDuration,
    ).toBe("max");
    expect(
      vercelConfig.functions?.["app/api/chat/**"]?.supportsCancellation,
    ).not.toBe(true);
    expect(
      vercelConfig.functions?.["app/api/chat/route.ts"]?.supportsCancellation,
    ).toBe(true);
    expect(
      vercelConfig.functions?.["app/api/chat/[chatId]/stream/route.ts"]
        ?.supportsCancellation,
    ).toBe(true);
  });
});
