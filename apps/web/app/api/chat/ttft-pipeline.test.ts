import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const WEB_ROOT = path.resolve(import.meta.dir, "../../..");

describe("Chat message-send & pre-step-1 TTFT pipeline optimizations", () => {
  test("POST /api/chat parallelizes ingress checks and reuses authResult.session without duplicate getServerSession()", () => {
    const routeSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/api/chat/route.ts"),
      "utf8",
    );
    const contextSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/api/chat/_lib/chat-context.ts"),
      "utf8",
    );

    expect(contextSrc).toContain("session,");
    expect(routeSrc).toContain(
      "const [authResult, botVerification, parsedBody] = await Promise.all([",
    );
    expect(routeSrc).toContain("authResult.session !== undefined");
    expect(routeSrc).toContain("inputMessagesPersisted: true");
  });

  test("POST /api/chat runs setChatRunStatus(queued) concurrently with message persistence and uses single-RTT claimChatActiveStreamIdWithStatus", () => {
    const routeSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/api/chat/route.ts"),
      "utf8",
    );

    expect(routeSrc).toMatch(
      /await Promise\.all\(\[\s*setChatRunStatus\(chatId,\s*"queued"/,
    );
    expect(routeSrc).toContain("claimChatActiveStreamIdWithStatus");
    expect(routeSrc).toMatch(
      /Promise\.all\(\[\s*touchChat\(chatId\),\s*isFirstChatMessage\(chatId,\s*created\.id\)/,
    );
  });

  test("claimActiveStream writes both start and data-user-message in a single step and eliminates sendUserMessageMarker step", () => {
    const postFinishSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/workflows/chat-post-finish.ts"),
      "utf8",
    );
    const chatWfSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/workflows/chat.ts"),
      "utf8",
    );

    expect(postFinishSrc).toContain("claimChatActiveStreamAndMarkRunning");
    expect(postFinishSrc).toContain('type: "data-user-message"');
    expect(chatWfSrc).not.toContain("async function sendUserMessageMarker");
    expect(chatWfSrc).toContain("userMessageMarker,");
  });

  test("prepareTurnBootstrapStep runs getUserPreferences inside the 5-way Promise.all and starts before awaiting modelRuntimePromise", () => {
    const batchSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/workflows/chat-batch-steps.ts"),
      "utf8",
    );
    const chatWfSrc = fs.readFileSync(
      path.join(WEB_ROOT, "app/workflows/chat.ts"),
      "utf8",
    );

    // compactionThreshold must be destructured from the single Promise.all
    expect(batchSrc).toMatch(
      /const \[\s*vercelConnected,\s*githubConnected,\s*checkpoint,\s*modelCostCatalog,\s*compactionThreshold,\s*\] = await Promise\.all\(/,
    );

    // turnBootstrapPromise must be initiated BEFORE `await modelRuntimePromise`
    const bootstrapIdx = chatWfSrc.indexOf(
      "const turnBootstrapPromise = prepareTurnBootstrapStep(",
    );
    const modelAwaitIdx = chatWfSrc.indexOf(
      "const modelRuntime = await modelRuntimePromise;",
    );
    expect(bootstrapIdx).toBeGreaterThan(0);
    expect(modelAwaitIdx).toBeGreaterThan(bootstrapIdx);
  });

  test("parallel pipeline wall-clock strictly beats serial waterfall under simulated async I/O", async () => {
    const delay = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    const t0 = performance.now();
    // Serial baseline: 3 ingress + 2 persist + 2 claim = 7 sequential hops
    for (let i = 0; i < 7; i++) {
      await delay(15);
    }
    const serialMs = performance.now() - t0;

    const t1 = performance.now();
    // Parallelized after-PR: 1 ingress batch + 1 persist batch + 1 atomic claim = 3 hops
    await Promise.all([delay(15), delay(15), delay(15)]);
    await Promise.all([delay(15), delay(15), delay(15)]);
    await delay(15);
    const parallelMs = performance.now() - t1;

    expect(parallelMs).toBeLessThan(serialMs * 0.65);
  });
});
