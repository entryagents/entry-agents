import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SandboxAdmissionNotice } from "./sandbox-admission-notice";
import {
  cancelWorkspaceAdmission,
  fetchWorkspaceAdmission,
  parseQueuedWorkspaceStart,
  parseWorkspaceAdmission,
  workspaceAdmissionStatusUrl,
} from "./sandbox-admission-client";
import {
  createSandbox,
  getSandboxCreateErrorDetails,
} from "@/app/sessions/[sessionId]/chats/[chatId]/sandbox-create";

const queue = {
  status: "waiting",
  code: "SANDBOX_CAPACITY_WAITING",
  queueId: "queue-123",
  position: 2,
};
const originalFetch = globalThis.fetch;
let lastFetchInit: RequestInit | undefined;
afterEach(() => {
  globalThis.fetch = originalFetch;
  lastFetchInit = undefined;
});

function respond(status: number, body: unknown) {
  globalThis.fetch = mock(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      lastFetchInit = init;
      return Response.json(body, { status });
    },
  ) as unknown as typeof fetch;
}

describe("durable workspace admission UI", () => {
  test("202 is waiting, never a ready workspace", async () => {
    respond(202, queue);
    const result = await createSandbox(
      undefined,
      undefined,
      false,
      "workspace",
      "boxd",
    );
    expect(result).toMatchObject({
      kind: "queued",
      queued: {
        admission: { queueId: queue.queueId, status: "waiting", position: 2 },
        workerStartFailed: false,
      },
    });
    expect("sandbox" in result).toBe(false);
  });

  test("503 with exact queue identity allows explicit retry of same queue only", async () => {
    respond(503, queue);
    expect(parseQueuedWorkspaceStart(503, queue)?.workerStartFailed).toBe(true);
    const result = await createSandbox(
      undefined,
      undefined,
      false,
      "workspace",
      "boxd",
      queue.queueId,
    );
    expect(result.kind).toBe("queued");
    expect(JSON.parse(lastFetchInit?.body as string).queueId).toBe(
      queue.queueId,
    );
  });

  test("reload of a retained 503 waiting row still presents explicit Retry request", async () => {
    respond(200, {
      admission: { queueId: queue.queueId, status: "waiting", position: 2 },
    });
    const admission = await fetchWorkspaceAdmission(
      workspaceAdmissionStatusUrl("workspace"),
    );
    expect(admission).not.toBeNull();
    const html = renderToStaticMarkup(
      createElement(SandboxAdmissionNotice, {
        admission: admission!,
        workerStartFailed: false,
        statusError: null,
        cancelling: false,
        cancelError: null,
        onCancel: () => {},
        onRetry: () => {},
      }),
    );
    expect(html).toContain("Retry request");
    expect(html).toContain("Workspace queue");
    expect(html).toContain("Position 2");
    expect(html).not.toContain("Upgrade");
  });

  test("explicit create returns only a valid committed lifecycle generation", async () => {
    for (const value of [7, 0, -1, 1.2, "7", undefined]) {
      respond(200, {
        mode: "workspace",
        createdAt: 123,
        timeout: 1000,
        sandboxState: { type: "boxd", machineId: "machine" },
        lifecycleVersion: value,
      });
      const result = await createSandbox(
        undefined,
        undefined,
        false,
        "workspace",
        "boxd",
      );
      expect(result.kind).toBe("ready");
      if (result.kind === "ready")
        expect(result.sandbox.lifecycleVersion).toBe(
          value === 7 || value === 0 ? value : undefined,
        );
    }
  });

  test("ready requires real runtime identity and valid timing, not an HTTP 2xx alone", async () => {
    const missingState = {
      mode: "workspace",
      createdAt: 1234,
      timeout: 60_000,
    };
    for (const malformed of [
      {},
      missingState,
      { ...missingState, sandboxState: { type: "boxd" } },
    ]) {
      respond(200, malformed);
      await expect(
        createSandbox(undefined, undefined, false, "workspace"),
      ).rejects.toThrow("no ready state");
    }
    globalThis.fetch = mock(
      async () => new Response(null, { status: 204 }),
    ) as unknown as typeof fetch;
    await expect(
      createSandbox(undefined, undefined, false, "workspace"),
    ).rejects.toThrow("no ready state");
    respond(200, {
      ...missingState,
      sandboxState: { type: "boxd", machineId: "machine-1" },
    });
    expect(
      await createSandbox(undefined, undefined, false, "workspace"),
    ).toMatchObject({ kind: "ready", sandbox: { type: "boxd" } });
    expect(JSON.parse(lastFetchInit?.body as string)).not.toHaveProperty(
      "sandboxType",
    );
  });

  test("wrong session retry is denied by the server without claiming readiness or upgrade", async () => {
    respond(403, { error: "Not owned", code: "PLAN_BALANCE_EXHAUSTED" });
    try {
      await createSandbox(
        undefined,
        undefined,
        false,
        "different-session",
        undefined,
        queue.queueId,
      );
      throw new Error("unexpected success");
    } catch (error) {
      expect(getSandboxCreateErrorDetails(error)).toMatchObject({
        message: "Not owned",
      });
      expect(getSandboxCreateErrorDetails(error).code).toBeUndefined();
    }
    expect(JSON.parse(lastFetchInit?.body as string)).toMatchObject({
      sessionId: "different-session",
      queueId: queue.queueId,
    });
  });

  test("malformed 202 never falls through to successful ready state", async () => {
    respond(202, { status: "waiting", queueId: "queue-123" });
    await expect(
      createSandbox(undefined, undefined, false, "workspace", "boxd"),
    ).rejects.toThrow("queue ID");
  });

  test("only trusted HTTP 402 account errors preserve typed upgrade codes", async () => {
    for (const status of [402, 429, 503]) {
      respond(status, { error: "limit", code: "PLAN_BALANCE_EXHAUSTED" });
      try {
        await createSandbox(undefined, undefined, false, "workspace", "boxd");
        throw new Error("unexpected success");
      } catch (error) {
        expect(getSandboxCreateErrorDetails(error).code).toBe(
          status === 402 ? "PLAN_BALANCE_EXHAUSTED" : undefined,
        );
      }
    }
  });

  test("workspace claim 409 status is presentation-only and never an entitlement signal", async () => {
    for (const status of [409, 429, 503]) {
      for (const code of [
        "WORKSPACE_SETUP_IN_PROGRESS",
        "WORKSPACE_RECOVERY_REQUIRED",
      ] as const) {
        respond(status, { error: "Existing workspace claim", code });
        try {
          await createSandbox(undefined, undefined, false, "workspace", "boxd");
          throw new Error("unexpected success");
        } catch (error) {
          const details = getSandboxCreateErrorDetails(error);
          expect(details.code).toBeUndefined();
          expect(details.workspaceStatus).toBe(
            status === 409 ? code : undefined,
          );
        }
      }
    }
  });

  test("only actual 429 workspace capacity response permits the status-only classification", async () => {
    for (const status of [402, 409, 429, 503]) {
      respond(status, {
        error: "capacity",
        code: "SANDBOX_CONCURRENCY_LIMIT_REACHED",
      });
      try {
        await createSandbox(undefined, undefined, false, "workspace", "boxd");
        throw new Error("unexpected success");
      } catch (error) {
        const details = getSandboxCreateErrorDetails(error);
        expect(details.workspaceStatus).toBe(
          status === 429 ? "SANDBOX_CONCURRENCY_LIMIT_REACHED" : undefined,
        );
        expect(details.code).toBe(
          status === 402 ? "SANDBOX_CONCURRENCY_LIMIT_REACHED" : undefined,
        );
      }
    }
  });

  test("GET reconciles waiting/reserved/uncertain/null, and null cannot mean ready", async () => {
    for (const status of ["waiting", "reserved", "uncertain"] as const) {
      respond(200, {
        admission: { queueId: queue.queueId, status, position: 0 },
      });
      expect(
        await fetchWorkspaceAdmission(workspaceAdmissionStatusUrl("a b")),
      ).toMatchObject({ status });
    }
    respond(200, { admission: null });
    expect(
      await fetchWorkspaceAdmission(workspaceAdmissionStatusUrl("workspace")),
    ).toBeNull();
    expect(parseWorkspaceAdmission(null)).toBeNull();
  });

  test("manual and automatic reads reject malformed status and unsafe position receipts", async () => {
    for (const status of [
      ["uncertain"],
      ["waiting"],
      { status: "reserved" },
      1,
      true,
      null,
      undefined,
    ]) {
      const row = { queueId: queue.queueId, status, position: 0 };
      expect(() => parseWorkspaceAdmission(row)).toThrow(
        "Invalid workspace queue status",
      );
      respond(200, { admission: row });
      await expect(
        fetchWorkspaceAdmission(workspaceAdmissionStatusUrl("workspace")),
      ).rejects.toThrow("Invalid workspace queue status");
    }
    for (const position of [
      Number.MAX_SAFE_INTEGER + 1,
      -1,
      0.5,
      "1",
      Infinity,
      null,
      undefined,
    ]) {
      const row = { queueId: queue.queueId, status: "waiting", position };
      expect(() => parseWorkspaceAdmission(row)).toThrow(
        "Invalid workspace queue status",
      );
      respond(200, { admission: row });
      await expect(
        fetchWorkspaceAdmission(workspaceAdmissionStatusUrl("workspace")),
      ).rejects.toThrow("Invalid workspace queue status");
    }
    expect(
      parseWorkspaceAdmission({
        queueId: queue.queueId,
        status: "waiting",
        position: 1,
      }),
    ).toMatchObject({ status: "waiting", position: 1 });
    expect(
      parseWorkspaceAdmission({
        queueId: queue.queueId,
        status: "uncertain",
        position: 0,
      }),
    ).toMatchObject({ status: "uncertain", position: 0 });
  });

  test("Cancel passes exact session and queue identity, and 409 does not falsely claim success", async () => {
    respond(409, { cancelled: false });
    expect(await cancelWorkspaceAdmission("workspace", queue.queueId)).toBe(
      false,
    );
    expect(JSON.parse(lastFetchInit?.body as string)).toEqual({
      sessionId: "workspace",
      queueId: queue.queueId,
    });
    respond(200, { cancelled: true });
    expect(await cancelWorkspaceAdmission("workspace", queue.queueId)).toBe(
      true,
    );
  });
});
