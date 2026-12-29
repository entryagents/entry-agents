import { beforeEach, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { chats, sessions } from "@/lib/db/schema";

mock.module("server-only", () => ({}));
const dialect = new PgDialect();
const state = {
  type: "boxd",
  machineId: "fixture-machine",
  machineName: "fixture-machine",
};
const initial = {
  id: "fixture-session",
  userId: "fixture-owner",
  sandboxState: state,
  status: "running",
  lifecycleState: "active",
  lifecycleVersion: 0,
  lifecycleRunId: null,
  sandboxProvisioningRunId: null,
  snapshotUrl: "r2:fixture/verified/autosave/old.tar.gz",
  snapshotCreatedAt: new Date(0),
  snapshotSizeBytes: 11,
  lastActivityAt: new Date(0),
  activeSandboxCommand: null as null | { cmdId: string; command: string },
};
let row = structuredClone(initial);
let runningChat = false;
let failAfterMutation = false;
let content = "uncommitted";
let mutationMarker: string | undefined;
const events: string[] = [];
const getSessionById = mock(async () => structuredClone(row));
mock.module("@/lib/db/sessions", () => ({ getSessionById }));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: initial.userId } }),
}));
const realSandbox = await import("@entry-agents/sandbox");
const sandbox = {
  workingDirectory: "/fixture",
  exec: mock(async (command: string) => {
    if (/^git restore|^git reset --hard/.test(command)) {
      mutationMarker = row.activeSandboxCommand?.command;
      content = "HEAD";
      events.push("mutate");
      return { success: true, stdout: "" };
    }
    if (command.startsWith("git clean") && failAfterMutation)
      return { success: false, stdout: "", stderr: "synthetic clean failure" };
    if (command.startsWith("git status"))
      return {
        success: true,
        stdout: content === "uncommitted" ? " M file" : "",
      };
    return { success: true, stdout: "" };
  }),
};
const connectSandbox = mock(async () => sandbox);
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox,
}));
const queueWorkspaceCheckpoint = mock(async (id: string) => {
  if (id !== row.id || row.activeSandboxCommand)
    throw new Error("wrong checkpoint boundary");
  events.push("checkpoint");
});
mock.module("../../sandbox/workspace-autosave-kick", () => ({
  queueWorkspaceCheckpoint,
}));

const tx = {
  select: () => ({
    from: (table: unknown) => ({
      where: (condition: SQL) => {
        const { sql, params } = dialect.sqlToQuery(condition);
        if (table === chats) {
          if (!params.includes(row.id))
            throw new Error("missing session scope");
          return Promise.resolve(
            runningChat
              ? [{ status: "running", activeStreamId: "fixture-run" }]
              : [],
          );
        }
        if (
          table !== sessions ||
          !sql.includes("->>'machineId' =") ||
          !params.includes(row.userId) ||
          !params.includes(state.machineId)
        )
          throw new Error("wrong machine scope");
        return { orderBy: () => ({ for: async () => [structuredClone(row)] }) };
      },
    }),
  }),
  update: (table: unknown) => ({
    set: (patch: Partial<typeof row>) => ({
      where: (condition: SQL) => {
        const { params, sql } = dialect.sqlToQuery(condition);
        if (
          table !== sessions ||
          (!params.includes(row.id) && !patch.snapshotUrl) ||
          !params.includes(state.machineId)
        )
          throw new Error("wrong update scope");
        if (
          sql.includes("->>'cmdId'") &&
          !params.includes(row.activeSandboxCommand?.cmdId)
        )
          throw new Error("wrong release marker");
        Object.assign(row, patch);
        events.push(
          patch.snapshotUrl
            ? "publish"
            : patch.activeSandboxCommand
              ? "claim"
              : "release",
        );
        return { returning: async () => [{ id: row.id }] };
      },
    }),
  }),
};
mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (fn: (fixture: typeof tx) => unknown) => fn(tx),
    update: tx.update,
  },
}));

const oldArchives = new Map([[initial.snapshotUrl, "uncommitted"]]);
const newUrl = "r2:fixture/verified/autosave/new.tar.gz";
const saveVerifiedSandboxWorkspaceToR2 = mock(async () => {
  if (!row.activeSandboxCommand?.cmdId.startsWith("autosave:"))
    throw new Error("archive without claim");
  oldArchives.set(newUrl, content);
  return { snapshotUrl: newUrl, bytes: content.length };
});
mock.module("../../sandbox/r2-sandbox-io", () => ({
  saveVerifiedSandboxWorkspaceToR2,
}));
const { checkpointBoxdWorkspace } =
  await import("../../sandbox/workspace-autosave");
const { discardChanges } = await import("./discard");

beforeEach(() => {
  row = structuredClone(initial);
  runningChat = false;
  failAfterMutation = false;
  content = "uncommitted";
  mutationMarker = undefined;
  events.length = 0;
  connectSandbox.mockClear();
  queueWorkspaceCheckpoint.mockClear();
  sandbox.exec.mockClear();
});

test("file discard marks the real workspace lease dirty and requests a replacement checkpoint", async () => {
  expect(await discardChanges({ sessionId: row.id, filePath: "file" })).toEqual(
    { discarded: true, hasUncommittedChanges: false },
  );
  expect(content).toBe("HEAD");
  expect(mutationMarker).toBe("git-discard");
  expect(row.lastActivityAt.getTime()).toBeGreaterThan(0);
  expect(events).toEqual(["claim", "mutate", "release", "checkpoint"]);
});

test("a partially failed whole-workspace discard still queues a checkpoint", async () => {
  failAfterMutation = true;
  await expect(discardChanges({ sessionId: row.id })).rejects.toThrow(
    "synthetic clean failure",
  );
  expect(content).toBe("HEAD");
  expect(row.activeSandboxCommand).toBeNull();
  expect(events).toEqual(["claim", "mutate", "release", "checkpoint"]);
});

test("discard cannot race an already claimed autosave", async () => {
  row.activeSandboxCommand = {
    cmdId: "autosave:fixture",
    command: "workspace checkpoint",
  };
  await expect(discardChanges({ sessionId: row.id })).rejects.toThrow(
    "Workspace is busy",
  );
  expect(connectSandbox).not.toHaveBeenCalled();
  expect(content).toBe("uncommitted");
  expect(events).toEqual([]);
});

test("discard cannot race an active chat", async () => {
  runningChat = true;
  await expect(discardChanges({ sessionId: row.id })).rejects.toThrow(
    "Workspace is busy",
  );
  expect(connectSandbox).not.toHaveBeenCalled();
  expect(content).toBe("uncommitted");
  expect(events).toEqual([]);
});

test("the requested checkpoint publishes a new generation with discarded contents while retaining the prior archive", async () => {
  expect(oldArchives.get(initial.snapshotUrl)).toBe("uncommitted");
  await discardChanges({ sessionId: row.id, filePath: "file" });
  expect(queueWorkspaceCheckpoint).toHaveBeenCalledTimes(1);
  expect(row.snapshotUrl).toBe(initial.snapshotUrl);
  // A synthetic durable worker now runs the actual checkpoint adapter.
  expect(await checkpointBoxdWorkspace(row.id)).toBe("saved");
  expect(row.snapshotUrl).toBe(newUrl);
  expect(oldArchives.get(newUrl)).toBe("HEAD");
  expect(oldArchives.get(initial.snapshotUrl)).toBe("uncommitted");
  expect(row.activeSandboxCommand).toBeNull();
});
