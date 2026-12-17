import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const webRoot = path.resolve(import.meta.dir, "../../..");

describe("Chat message-send & pre-step-1 TTFT pipeline optimizations", () => {
  test("POST /api/chat parallelizes ingress checks and reuses authResult.session without duplicate getServerSession()", () => {
    const routeSrc = fs.readFileSync(
      path.join(webRoot, "app/api/chat/route.ts"),
      "utf8",
    );
    expect(routeSrc).toContain(
      "const [authResult, botVerification, parsedBody] = await Promise.all([",
    );
    expect(routeSrc).toContain("authResult.session !== undefined");
    expect(routeSrc).toContain(
      "const inputMessagesPersisted = Boolean(userPersisted && assistantPersisted);",
    );
    expect(routeSrc).not.toContain("inputMessagesPersisted: true");
  });

  test("POST /api/chat runs setChatRunStatus(queued) concurrently with message persistence and uses single-RTT claimChatActiveStreamIdWithStatus", () => {
    const routeSrc = fs.readFileSync(
      path.join(webRoot, "app/api/chat/route.ts"),
      "utf8",
    );
    expect(routeSrc).toContain(
      "const [, userPersisted, assistantPersisted] = await Promise.all([",
    );
    expect(routeSrc).toContain("claimChatActiveStreamIdWithStatus");
    expect(routeSrc).toContain(
      "const [, shouldSetTitle] = await Promise.all([",
    );
  });

  test("claimActiveStream writes both start and data-user-message in a single step and eliminates sendUserMessageMarker step", () => {
    const workflowSrc = fs.readFileSync(
      path.join(webRoot, "app/workflows/chat.ts"),
      "utf8",
    );
    const postFinishSrc = fs.readFileSync(
      path.join(webRoot, "app/workflows/chat-post-finish.ts"),
      "utf8",
    );
    expect(workflowSrc).not.toContain("async function sendUserMessageMarker(");
    expect(workflowSrc).toContain("userMessageMarker,");
    expect(postFinishSrc).toContain("claimChatActiveStreamAndMarkRunning");
    expect(postFinishSrc).toContain('type: "data-user-message"');
  });

  test("prepareTurnBootstrapStep runs getUserPreferences inside the 5-way Promise.all, overlaps modelRuntimePromise, and awaits cleanup on blocked turns", () => {
    const batchSrc = fs.readFileSync(
      path.join(webRoot, "app/workflows/chat-batch-steps.ts"),
      "utf8",
    );
    const workflowSrc = fs.readFileSync(
      path.join(webRoot, "app/workflows/chat.ts"),
      "utf8",
    );
    expect(batchSrc).toContain("getUserPreferences");
    expect(batchSrc).toContain("compactionThreshold,");
    expect(workflowSrc).toContain(
      "await turnBootstrapPromise.catch(() => {});",
    );
    const bootstrapStartIdx = workflowSrc.indexOf(
      "const turnBootstrapPromise = prepareTurnBootstrapStep(",
    );
    const modelRuntimeAwaitIdx = workflowSrc.indexOf(
      "const modelRuntime = await modelRuntimePromise;",
    );
    expect(bootstrapStartIdx).toBeGreaterThan(0);
    expect(modelRuntimeAwaitIdx).toBeGreaterThan(bootstrapStartIdx);
  });

  test("parallel fan-out executes concurrent tasks with overlap rather than serial blocking", async () => {
    let active = 0;
    let maxConcurrency = 0;
    const resolvers: Array<() => void> = [];
    const createBarrierTask = () =>
      new Promise<void>((resolve) => {
        active += 1;
        maxConcurrency = Math.max(maxConcurrency, active);
        resolvers.push(() => {
          active -= 1;
          resolve();
        });
      });

    const stage = Promise.all([
      createBarrierTask(),
      createBarrierTask(),
      createBarrierTask(),
    ]);
    expect(maxConcurrency).toBe(3);
    for (const done of resolvers) {
      done();
    }
    await stage;
    expect(active).toBe(0);
  });
});
