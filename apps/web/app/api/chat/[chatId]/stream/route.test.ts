import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realAiModule from "ai";
import * as realChatCreateCancelableReadableStream from "@/lib/chat/create-cancelable-readable-stream";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";
import * as realDbSessions from "@/lib/db/sessions";
import * as realDbWorkflowRuns from "@/lib/db/workflow-runs";

// ── Mutable state ──────────────────────────────────────────────────

let currentAuthSession: { user: { id: string } } | null = {
  user: { id: "user-1" },
};

let chatRecord: {
  sessionId: string;
  activeStreamId: string | null;
  lastSettledStreamId?: string | null;
  status?: string;
  runStatusUpdatedAt?: Date;
} | null = {
  sessionId: "session-1",
  activeStreamId: "wrun_active-123",
};

let sessionRecord: {
  id: string;
  userId: string;
} | null = {
  id: "session-1",
  userId: "user-1",
};

let workflowRunStatus: string = "running";
let getRunShouldThrow = false;
let getRunErrorName = "Error";
let lastStartIndex: number | undefined;
let latestCompletedRunId: string | null = null;
let clearWins = true;

const spies = {
  updateChatActiveStreamId: mock((_chatId?: unknown, _next?: unknown) =>
    Promise.resolve(),
  ),
};

// ── Module mocks ───────────────────────────────────────────────────

const originalFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  new Response("{}", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;

mock.module("ai", () => ({
  ...realAiModule,
  createUIMessageStreamResponse: ({
    stream,
    headers,
  }: {
    stream: ReadableStream;
    headers?: HeadersInit;
  }) => new Response(stream, { status: 200, headers }),
}));

function createWorkflowReadableStream(startIndex?: number) {
  const stream = new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
  return Object.assign(stream, {
    getTailIndex: () => Promise.resolve(12),
    startIndex,
  });
}

mock.module("workflow/api", () => ({
  getRun: () => {
    if (getRunShouldThrow)
      throw Object.assign(new Error("Run not found"), {
        name: getRunErrorName,
      });
    return {
      status: Promise.resolve(workflowRunStatus),
      getReadable: (options?: { startIndex?: number }) => {
        lastStartIndex = options?.startIndex;
        return createWorkflowReadableStream(options?.startIndex);
      },
    };
  },
}));

mock.module("@/lib/chat/create-cancelable-readable-stream", () => ({
  ...realChatCreateCancelableReadableStream,
  createCancelableReadableStream: (stream: ReadableStream) => stream,
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentAuthSession,
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatById: async () => chatRecord,
  getSessionById: async () => sessionRecord,
  updateChatActiveStreamId: spies.updateChatActiveStreamId,
  compareAndSetChatActiveStreamId: async (
    chatId: string,
    _expected: string | null,
    next: string | null,
  ) => {
    await spies.updateChatActiveStreamId(chatId, next);
    return clearWins;
  },
}));

mock.module("@/lib/db/workflow-runs", () => ({
  ...realDbWorkflowRuns,
  getLatestCompletedWorkflowRunIdForChat: async () => latestCompletedRunId,
}));

const routeModulePromise = import("./route");

afterAll(() => {
  globalThis.fetch = originalFetch;
});

// ── Helpers ────────────────────────────────────────────────────────

function createStreamRequest() {
  return new Request("http://localhost/api/chat/chat-1/stream", {
    method: "GET",
    headers: { cookie: "session=abc" },
  });
}

function createStreamRequestWithStartIndex(startIndex: string) {
  return new Request(
    `http://localhost/api/chat/chat-1/stream?startIndex=${startIndex}`,
    {
      method: "GET",
      headers: { cookie: "session=abc" },
    },
  );
}

const routeContext = {
  params: Promise.resolve({ chatId: "chat-1" }),
};

// ── Tests ──────────────────────────────────────────────────────────

beforeEach(() => {
  currentAuthSession = { user: { id: "user-1" } };
  sessionRecord = { id: "session-1", userId: "user-1" };
  chatRecord = {
    sessionId: "session-1",
    activeStreamId: "wrun_active-123",
  };
  workflowRunStatus = "running";
  getRunShouldThrow = false;
  lastStartIndex = undefined;
  latestCompletedRunId = null;
  clearWins = true;
  Object.values(spies).forEach((s) => s.mockClear());
});

describe("GET /api/chat/[chatId]/stream", () => {
  test("returns 401 when not authenticated", async () => {
    currentAuthSession = null;
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(401);
  });

  test("returns 404 when chat not found", async () => {
    chatRecord = null;
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(404);
  });

  test("returns 403 when session not owned by user", async () => {
    sessionRecord = { id: "session-1", userId: "user-2" };
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(403);
  });

  test("returns 204 when no active stream", async () => {
    chatRecord = { sessionId: "session-1", activeStreamId: null };
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(204);
    expect(spies.updateChatActiveStreamId).not.toHaveBeenCalled();
  });

  test("replays completed run tail when activeStreamId is null and startIndex > 0", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: null,
      lastSettledStreamId: "wrun_completed-999",
      status: "completed",
    };
    latestCompletedRunId = "wrun_completed-999";
    const { GET } = await routeModulePromise;

    const response = await GET(
      createStreamRequestWithStartIndex("10"),
      routeContext,
    );
    expect(response.status).toBe(200);
    expect(lastStartIndex).toBe(10);
    expect(response.headers.get("x-workflow-stream-tail-index")).toBeNull();
  });

  test("replays completed run from 0 when activeStreamId is null and x-entry-mid-turn header is present", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: null,
      lastSettledStreamId: "wrun_completed-999",
      status: "completed",
    };
    latestCompletedRunId = "wrun_completed-999";
    const { GET } = await routeModulePromise;

    const req = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=0",
      {
        method: "GET",
        headers: { cookie: "session=abc", "x-entry-mid-turn": "1" },
      },
    );
    const response = await GET(req, routeContext);
    expect(response.status).toBe(200);
    expect(lastStartIndex).toBe(0);
    expect(response.headers.get("x-workflow-stream-tail-index")).toBeNull();
  });

  test("completion gap replays current settled run, never earlier completed analytics row", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: null,
      lastSettledStreamId: "wrun_just_finished",
      status: "completed",
    };
    latestCompletedRunId = "wrun_previous_turn";
    const { GET } = await routeModulePromise;
    const request = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=8",
      {
        headers: {
          "x-entry-mid-turn": "1",
          "x-entry-expected-run-id": "wrun_just_finished",
        },
      },
    );
    const response = await GET(request, routeContext);
    expect(response.headers.get("x-workflow-run-id")).toBe(
      "wrun_just_finished",
    );
    expect(response.headers.get("x-entry-settled-stream-id")).toBe(
      "wrun_just_finished",
    );
    expect(lastStartIndex).toBe(8);
  });
  test("legacy expected run mismatch cannot replay an unrelated prior turn", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: null,
      status: "completed",
    };
    latestCompletedRunId = "wrun_previous_turn";
    const { GET } = await routeModulePromise;
    const request = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=8",
      {
        headers: {
          "x-entry-mid-turn": "1",
          "x-entry-expected-run-id": "wrun_just_finished",
        },
      },
    );
    const response = await GET(request, routeContext);
    expect(response.status).toBe(204);
    expect(lastStartIndex).toBeUndefined();
  });
  test("reconnect to settled turn tail despite new queued turn already owning active pointer", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: "wrun_next_turn",
      lastSettledStreamId: "wrun_just_finished",
      status: "running",
    };
    const { GET } = await routeModulePromise;
    const request = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=8",
      {
        headers: {
          "x-entry-mid-turn": "1",
          "x-entry-expected-run-id": "wrun_just_finished",
        },
      },
    );
    const response = await GET(request, routeContext);
    expect(response.headers.get("x-workflow-run-id")).toBe(
      "wrun_just_finished",
    );
    expect(response.headers.get("x-entry-settled-stream-id")).toBe(
      "wrun_just_finished",
    );
    expect(lastStartIndex).toBe(8);
  });
  test("expired settled tail returns owned finish marker without attaching successor", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: "wrun_next_turn",
      lastSettledStreamId: "wrun_just_finished",
      status: "running",
    };
    getRunShouldThrow = true;
    getRunErrorName = "RunExpiredError";
    const { GET } = await routeModulePromise;
    const request = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=8",
      {
        headers: {
          "x-entry-mid-turn": "1",
          "x-entry-expected-run-id": "wrun_just_finished",
        },
      },
    );
    const response = await GET(request, routeContext);
    expect(response.status).toBe(204);
    expect(response.headers.get("x-entry-settled-stream-id")).toBe(
      "wrun_just_finished",
    );
    expect(lastStartIndex).toBeUndefined();
  });
  test("losing stale-pointer clear CAS must retry, not finish a newer turn", async () => {
    workflowRunStatus = "completed";
    clearWins = false;
    const { GET } = await routeModulePromise;
    const response = await GET(
      createStreamRequestWithStartIndex("8"),
      routeContext,
    );
    expect(response.status).toBe(503);
    expect(lastStartIndex).toBeUndefined();
  });
  test("rejects ambiguous and unsafe integer stream cursors", async () => {
    const { GET } = await routeModulePromise;
    for (const value of ["12junk", "1.5", "9007199254740992"]) {
      expect(
        (await GET(createStreamRequestWithStartIndex(value), routeContext))
          .status,
      ).toBe(400);
    }
  });
  test("returns stream response when workflow is running", async () => {
    workflowRunStatus = "running";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-workflow-stream-tail-index")).toBeNull();
    expect(lastStartIndex).toBeUndefined();
    expect(spies.updateChatActiveStreamId).not.toHaveBeenCalled();
  });

  test("passes startIndex to workflow stream when reconnecting", async () => {
    workflowRunStatus = "running";
    const { GET } = await routeModulePromise;

    const response = await GET(
      createStreamRequestWithStartIndex("8"),
      routeContext,
    );

    expect(response.status).toBe(200);
    expect(lastStartIndex).toBe(8);
    expect(response.headers.get("x-workflow-stream-tail-index")).toBeNull();
  });

  test("includes tail index header when startIndex is negative", async () => {
    workflowRunStatus = "running";
    const { GET } = await routeModulePromise;

    const response = await GET(
      createStreamRequestWithStartIndex("-1"),
      routeContext,
    );

    expect(response.status).toBe(200);
    expect(lastStartIndex).toBe(-1);
    expect(response.headers.get("x-workflow-stream-tail-index")).toBe("12");
  });

  test("rejects invalid startIndex", async () => {
    const { GET } = await routeModulePromise;

    const response = await GET(
      createStreamRequestWithStartIndex("invalid"),
      routeContext,
    );

    expect(response.status).toBe(400);
    expect(lastStartIndex).toBeUndefined();
  });

  test("returns stream response when workflow is pending", async () => {
    workflowRunStatus = "pending";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(200);
  });

  test("clears stale ID and returns 204 when workflow is completed", async () => {
    workflowRunStatus = "completed";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(204);
    expect(spies.updateChatActiveStreamId).toHaveBeenCalledWith("chat-1", null);
  });

  test("clears stale ID and returns 204 when workflow is cancelled", async () => {
    workflowRunStatus = "cancelled";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(204);
    expect(spies.updateChatActiveStreamId).toHaveBeenCalledWith("chat-1", null);
  });

  test("clears stale ID and returns 204 when workflow is failed", async () => {
    workflowRunStatus = "failed";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(204);
    expect(spies.updateChatActiveStreamId).toHaveBeenCalledWith("chat-1", null);
  });

  // DURABILITY REGRESSION TEST: a transient probe failure
  // must NOT clear activeStreamId (the run may still be alive and streaming),
  // and must respond with 503 + Retry-After so the client transport keeps
  // reconnecting seamlessly instead of closing the turn prematurely.
  test("returns 503 without clearing when the run probe keeps failing", async () => {
    getRunShouldThrow = true;
    getRunErrorName = "WorkflowWorldError";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(spies.updateChatActiveStreamId).not.toHaveBeenCalled();
  });

  test("clears stale ID when the run is definitively not found", async () => {
    getRunShouldThrow = true;
    getRunErrorName = "WorkflowRunNotFoundError";
    const { GET } = await routeModulePromise;

    const response = await GET(createStreamRequest(), routeContext);
    expect(response.status).toBe(204);
    expect(spies.updateChatActiveStreamId).toHaveBeenCalledWith("chat-1", null);
  });

  test("reader two settled turns behind receives resync rather than current successor frames", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: "wrun_r3",
      lastSettledStreamId: "wrun_r2",
      status: "running",
    };
    const { GET } = await routeModulePromise;
    const response = await GET(
      new Request("http://localhost/api/chat/chat-1/stream?startIndex=500", {
        headers: {
          "x-entry-expected-run-id": "wrun_r1",
          "x-entry-mid-turn": "1",
        },
      }),
      routeContext,
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("x-entry-resync-required")).toBe("1");
    expect(response.headers.get("x-entry-settled-stream-id")).toBeNull();
    expect(lastStartIndex).toBeUndefined();
  });
  test("unknown segment handoff requests resync, then a fresh parser attaches at zero", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: "wrun_segment_2",
    };
    const { GET } = await routeModulePromise;

    const request = new Request(
      "http://localhost/api/chat/chat-1/stream?startIndex=1420",
      {
        method: "GET",
        headers: {
          cookie: "session=abc",
          "x-entry-mid-turn": "1",
          "x-entry-expected-run-id": "wrun_segment_1",
        },
      },
    );

    const response = await GET(request, routeContext);
    expect(response.status).toBe(204);
    expect(response.headers.get("x-entry-resync-required")).toBe("1");
    expect(lastStartIndex).toBeUndefined();
    // After reconciling the persisted transcript and finishing its retained
    // reader, the browser attaches a fresh parser to the same-turn successor.
    const resumed = await GET(
      createStreamRequestWithStartIndex("0"),
      routeContext,
    );
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get("x-workflow-run-id")).toBe("wrun_segment_2");
    expect(lastStartIndex).toBe(0);
  });
});
