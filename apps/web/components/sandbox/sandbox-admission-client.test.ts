import { afterEach, describe, expect, mock, test } from "bun:test";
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
