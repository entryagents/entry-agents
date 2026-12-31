import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { chats, sessions } from "@/lib/db/schema";

mock.module("server-only", () => ({}));

const REQUESTED_MACHINE = "fixture-requested-machine";
const REPLACEMENT_MACHINE = "fixture-replacement-machine";
const SESSION_ID = "fixture-session";
const USER_ID = "fixture-user";
type TestSession = {
  id: string;
  userId: string;
  projectId: string | null;
  status: "running" | "archived";
  sandboxState: {
    type: "boxd";
    machineId: string;
    machineName: string;
  } | null;
  lifecycleState: string;
  lifecycleVersion: number;
  lifecycleError: string | null;
  lifecycleRunId: string | null;
  activeSandboxCommand: null;
  sandboxProvisioningRunId: null;
  lastActivityAt: Date;
  snapshotCreatedAt: Date | null;
  snapshotUrl: string | null;
  snapshotSizeBytes: number | null;
};

function sessionFor(machineId: string): TestSession {
  return {
    id: SESSION_ID,
    userId: USER_ID,
    projectId: null,
    status: "running",
    sandboxState: {
      type: "boxd",
      machineId,
      machineName: machineId,
    },
    lifecycleState: "active",
    lifecycleVersion: 0,
    lifecycleError: null,
    lifecycleRunId: null,
    activeSandboxCommand: null,
    sandboxProvisioningRunId: null,
    lastActivityAt: new Date("2026-12-26T12:00:00Z"),
    snapshotCreatedAt: null,
    snapshotUrl: null,
    snapshotSizeBytes: null,
  };
}

let row: TestSession = sessionFor(REPLACEMENT_MACHINE);
let canaryEnabled = true;
let changeAfterRead = false;
let changeLeaseAfterRead = false;
let foreignRow: TestSession | null = null;
let foreignAppearsDuringArchive = false;
let expectWorkspaceLeaseRead = false;
let workspaceLeaseReads = 0;
let sameOwnerLateRow: TestSession | null = null;
let injectLateClaimMember = false;
let suppressReturningFor: "claim" | "persist" | null = null;
const foreignChecks: Array<{ sql: string; params: unknown[] }> = [];
function foreignReference(machineId: string): TestSession {
  return {
    ...sessionFor(machineId),
    id: "fixture-other-session",
    userId: "fixture-other-user",
  };
}
const steps: string[] = [];
const dialect = new PgDialect();

const getSessionById = mock(async (_sessionId: string) => {
  const read = structuredClone(row);
  if (changeAfterRead) row = sessionFor(REPLACEMENT_MACHINE);
  if (changeLeaseAfterRead)
    row = { ...row, lifecycleRunId: "replacement-lease" };
  return read;
});
mock.module("@/lib/db/sessions", () => ({ getSessionById }));

// A deterministic fixture checks the actual machine ID in the Drizzle lock
// predicate. This is not a production connection.
const tx = {
  select: (projection?: Record<string, unknown>) => ({
    from: (table: unknown) => ({
      where: (condition: SQL) => {
        if (table === chats) {
          expect(Object.keys(projection ?? {}).sort()).toEqual([
            "activeStreamId",
            "status",
          ]);
          return Promise.resolve([]);
        }
        if (table !== sessions) throw new Error("Unexpected fixture table");
        const { sql, params } = dialect.sqlToQuery(condition);
        if (!sql.includes("->>'machineId' =") || !params.includes(USER_ID))
          throw new Error("Unexpected cleanup ownership predicate");
        if (projection && "conflict" in projection) {
          if (
            Object.keys(projection).join(",") !== "conflict" ||
            !sql.includes('"user_id" <>')
          )
            throw new Error("Unexpected cross-owner data projection/predicate");
          foreignChecks.push({ sql, params });
          return {
            limit: async (limit: number) => {
              if (limit !== 1)
                throw new Error("Expected bounded boolean lookup");
              return foreignRow?.sandboxState?.machineId &&
                params.includes(foreignRow.sandboxState.machineId) &&
                !params.includes(foreignRow.userId)
                ? [{ conflict: true }]
                : [];
            },
          };
        }
        if (expectWorkspaceLeaseRead) {
          // Only this test's direct-operation lease uses the original full
          // group read. Keep cleanup's projection assertion strict elsewhere.
          expect(projection).toBeUndefined();
          workspaceLeaseReads++;
        } else {
          expect(Object.keys(projection ?? {}).sort()).toEqual([
            "activeSandboxCommand",
            "id",
            "lastActivityAt",
            "lifecycleRunId",
            "lifecycleState",
            "lifecycleVersion",
            "projectId",
            "sandboxProvisioningRunId",
            "sandboxState",
            "snapshotCreatedAt",
            "snapshotSizeBytes",
            "snapshotUrl",
            "status",
          ]);
        }
        return {
          orderBy: () => ({
            for: async (_lock: string) =>
              [row, sameOwnerLateRow]
                .filter((candidate): candidate is TestSession =>
                  Boolean(
                    candidate?.sandboxState?.machineId &&
                    params.includes(candidate.sandboxState.machineId),
                  ),
                )
                .map((candidate) => structuredClone(candidate)),
          }),
        };
      },
    }),
  }),
  update: mock((table: unknown) => ({
    set: (patch: Partial<TestSession>) => ({
      where: (condition: SQL) => ({
        returning: async (fields: Record<string, unknown>) => {
          expect(Object.keys(fields)).toEqual(["id"]);
          if (table !== sessions) throw new Error("Unexpected fixture update");
          const { sql, params } = dialect.sqlToQuery(condition);
          expect(sql).toContain("->>'machineId' =");
          expect(params).toContain(USER_ID);
          expect(sql).toMatch(/"sessions"\."id" (in|=)/);
          const phase = patch.snapshotUrl
            ? "persist"
            : patch.lifecycleState === "hibernating" &&
                !patch.lifecycleRunId?.startsWith("verified-cleanup:delete:")
              ? "claim"
              : null;
          if (phase === "claim" && injectLateClaimMember) {
            sameOwnerLateRow = {
              ...sessionFor(REPLACEMENT_MACHINE),
              id: "fixture-late-member",
            };
          }
          const members = [row, sameOwnerLateRow].filter(
            (candidate): candidate is TestSession =>
              candidate !== null &&
              params.includes(candidate.id) &&
              params.includes(candidate.sandboxState?.machineId) &&
              (!sql.includes('"lifecycle_run_id" =') ||
                params.includes(candidate.lifecycleRunId)),
          );
          if (members.length !== 0) {
            if (phase) steps.push(phase);
            if (patch.sandboxState === null) steps.push("clear");
            for (const member of members) Object.assign(member, patch);
          }
          if (phase !== null && suppressReturningFor === phase) {
            suppressReturningFor = null;
            return [];
          }
          return members.map((member) => ({ id: member.id }));
        },
      }),
    }),
  })),
};
const transaction = mock(
  async <T>(callback: (fixtureTx: typeof tx) => Promise<T>) => {
    const before = structuredClone(row);
    const beforeLate = structuredClone(sameOwnerLateRow);
    try {
      return await callback(tx);
    } catch (error) {
      row = before;
      if (beforeLate !== null) sameOwnerLateRow = beforeLate;
      throw error;
    }
  },
);
mock.module("@/lib/db/client", () => ({
  db: { transaction, update: tx.update },
}));

const realCore = await import("./verified-cleanup-core");
const isVerifiedDeleteEnabled = mock(
  (_env: Record<string, string | undefined>, machineId?: string) =>
    canaryEnabled && machineId === REPLACEMENT_MACHINE,
);
mock.module("./verified-cleanup-core", () => ({
  ...realCore,
  isVerifiedDeleteEnabled,
}));

const realSandbox = await import("@entry-agents/sandbox");
const destroy = mock(async () => {
  steps.push("destroy");
  expect(row.lifecycleRunId).toStartWith("verified-cleanup:delete:");
  expect(row.snapshotUrl).not.toBeNull();
});
const connectSandbox = mock(async (_config: unknown) => {
  steps.push("connect");
  return { destroy };
});
const inspectExistingBoxdMachine = mock(
  async (
    _id: string,
  ): Promise<{ found: false } | { found: true; id: string }> => ({
    found: false,
  }),
);
const prepareVerifiedExistingBoxdDeletion = mock(
  async (_machineId: string) => ({
    scope: Object.fromEntries(
      ["endpoint", "account", "zone", "org", "machine", "owner", "name"].map(
        (f) => [f, "a".repeat(64)],
      ),
    ) as import("@entry-agents/sandbox").VerifiedDeleteScope,
    deleteAndConfirm: destroy,
  }),
);
const confirmVerifiedExistingBoxdDeletion = mock(
  async (_marker: string, _machineId: string) => false,
);
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox,
  inspectExistingBoxdMachine,
  prepareVerifiedExistingBoxdDeletion,
  confirmVerifiedExistingBoxdDeletion,
}));
const saveVerifiedSandboxWorkspaceToR2 = mock(async (_input: unknown) => {
  steps.push("archive");
  if (foreignAppearsDuringArchive)
    foreignRow = foreignReference(REPLACEMENT_MACHINE);
  return { snapshotUrl: "r2:fixture/verified/current.tar.gz", bytes: 42 };
});
const verifyPreviousMachineArchive = mock(async () => false);
mock.module("./r2-sandbox-io", () => ({
  saveVerifiedSandboxWorkspaceToR2,
  verifyPreviousMachineArchive,
}));
mock.module("./utils", () => ({ clearSandboxResumeState: () => null }));

const { cleanupBoxdWorkspace } = await import("./verified-boxd-cleanup");

describe("verified cleanup exact-machine ownership", () => {
  beforeEach(() => {
    row = sessionFor(REPLACEMENT_MACHINE);
    canaryEnabled = true;
    changeAfterRead = false;
    changeLeaseAfterRead = false;
    foreignRow = null;
    foreignAppearsDuringArchive = false;
    expectWorkspaceLeaseRead = false;
    workspaceLeaseReads = 0;
    sameOwnerLateRow = null;
    injectLateClaimMember = false;
    suppressReturningFor = null;
    foreignChecks.length = 0;
    steps.length = 0;
    for (const spy of [
      getSessionById,
      transaction,
      tx.update,
      isVerifiedDeleteEnabled,
      destroy,
      connectSandbox,
      inspectExistingBoxdMachine,
      prepareVerifiedExistingBoxdDeletion,
      confirmVerifiedExistingBoxdDeletion,
      saveVerifiedSandboxWorkspaceToR2,
      verifyPreviousMachineArchive,
    ])
      spy.mockClear();
  });

  test("an admin lookup for the previous machine cannot clean a replacement machine even if replacement is canary-eligible", async () => {
    const before = structuredClone(row);
    const options = { expectedMachineId: REQUESTED_MACHINE };
    expect(await cleanupBoxdWorkspace(SESSION_ID, options)).toBe(false);
    expect(row).toEqual(before);
    expect(getSessionById).toHaveBeenCalledTimes(1);
    expect(isVerifiedDeleteEnabled).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  test("the exact mismatch refuses before an unavailable canary can raise an error", async () => {
    canaryEnabled = false;
    const options = { expectedMachineId: REQUESTED_MACHINE };
    expect(await cleanupBoxdWorkspace(SESSION_ID, options)).toBe(false);
    expect(isVerifiedDeleteEnabled).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  test("gate-off exact machine refuses before claim, connect or deletion", async () => {
    canaryEnabled = false;
    const before = structuredClone(row);
    await expect(
      cleanupBoxdWorkspace(SESSION_ID, {
        requireArchived: true,
        expectedMachineId: REPLACEMENT_MACHINE,
      }),
    ).rejects.toBeInstanceOf(realCore.VerifiedDeleteDisabledError);
    expect(row).toEqual(before);
    expect(transaction).not.toHaveBeenCalled();
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  test("configured host cannot enter even exact isolated verified deletion canary", async () => {
    const old = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    try {
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = REPLACEMENT_MACHINE;
      const before = structuredClone(row);
      await expect(
        cleanupBoxdWorkspace(SESSION_ID, {
          expectedMachineId: REPLACEMENT_MACHINE,
        }),
      ).rejects.toBeInstanceOf(realCore.VerifiedDeleteDisabledError);
      expect(row).toEqual(before);
      expect(transaction).not.toHaveBeenCalled();
      expect(connectSandbox).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      if (old === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
      else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = old;
    }
  });

  test("a late same-owner reference never inherits the checked cleanup claim", async () => {
    injectLateClaimMember = true;
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "Workspace cleanup claim changed; retaining state",
    );
    expect(sameOwnerLateRow).not.toBeNull();
    expect(sameOwnerLateRow!.lifecycleRunId).toBeNull();
    expect(sameOwnerLateRow!.lifecycleState).toBe("active");
    expect(sameOwnerLateRow!.snapshotUrl).toBeNull();
    expect(destroy).not.toHaveBeenCalled();
  });

  test("a partial initial claim rolls back before connecting or deleting", async () => {
    const before = structuredClone(row);
    suppressReturningFor = "claim";
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "Workspace cleanup write membership changed",
    );
    expect(row).toEqual(before);
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  test("a partial receipt write rolls back before provider deletion dispatch", async () => {
    suppressReturningFor = "persist";
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "Workspace cleanup write membership changed",
    );
    expect(row.snapshotUrl).toBeNull();
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(row.lifecycleState).toBe("failed");
    expect(destroy).not.toHaveBeenCalled();
  });

  test("a matching machine keeps the verified archive-before-destroy flow", async () => {
    const options = { expectedMachineId: REPLACEMENT_MACHINE };
    expect(await cleanupBoxdWorkspace(SESSION_ID, options)).toBe(true);
    expect(steps).toEqual([
      "claim",
      "connect",
      "archive",
      "persist",
      "destroy",
      "clear",
    ]);
    expect(connectSandbox).toHaveBeenCalledWith({
      state: {
        type: "boxd",
        machineId: REPLACEMENT_MACHINE,
        machineName: REPLACEMENT_MACHINE,
      },
      options: { lightweight: true, createIfMissing: false },
    });
    expect(row.sandboxState).toBeNull();
    expect(row.snapshotUrl).toBe("r2:fixture/verified/current.tar.gz");
  });

  test("a previously unqualified cleanup caller retains its original behavior", async () => {
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(true);
    expect(steps).toEqual([
      "claim",
      "connect",
      "archive",
      "persist",
      "destroy",
      "clear",
    ]);
    expect(row.sandboxState).toBeNull();
  });

  test("a replacement after the entry check still cannot pass the existing machine row claim", async () => {
    row = sessionFor(REQUESTED_MACHINE);
    changeAfterRead = true;
    isVerifiedDeleteEnabled.mockReturnValueOnce(true);
    const options = { expectedMachineId: REQUESTED_MACHINE };
    expect(await cleanupBoxdWorkspace(SESSION_ID, options)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });
  test("exact scoped lifecycle owner may follow the existing canary archive-before-destroy path", async () => {
    row = {
      ...sessionFor(REPLACEMENT_MACHINE),
      lifecycleRunId: "source-lease",
    };
    expect(
      await cleanupBoxdWorkspace(SESSION_ID, {
        expectedMachineId: REPLACEMENT_MACHINE,
        expectedLifecycle: {
          userId: USER_ID,
          runId: "source-lease",
          lifecycleVersion: 0,
        },
      }),
    ).toBe(true);
    expect(steps).toEqual([
      "claim",
      "connect",
      "archive",
      "persist",
      "destroy",
      "clear",
    ]);
  });
  test("different owner or lifecycle version rejects before canary/DB/provider calls", async () => {
    row = {
      ...sessionFor(REPLACEMENT_MACHINE),
      lifecycleRunId: "source-lease",
    };
    for (const expectedLifecycle of [
      { userId: "different", runId: "source-lease", lifecycleVersion: 0 },
      { userId: USER_ID, runId: "source-lease", lifecycleVersion: 1 },
    ])
      expect(
        await cleanupBoxdWorkspace(SESSION_ID, {
          expectedMachineId: REPLACEMENT_MACHINE,
          expectedLifecycle,
        }),
      ).toBe(false);
    expect(isVerifiedDeleteEnabled).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });
  test("same machine replacement of the lifecycle lease between reads cannot claim cleanup", async () => {
    row = {
      ...sessionFor(REPLACEMENT_MACHINE),
      lifecycleRunId: "source-lease",
    };
    changeLeaseAfterRead = true;
    expect(
      await cleanupBoxdWorkspace(SESSION_ID, {
        expectedMachineId: REPLACEMENT_MACHINE,
        expectedLifecycle: {
          userId: USER_ID,
          runId: "source-lease",
          lifecycleVersion: 0,
        },
      }),
    ).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(row.lifecycleRunId).toBe("replacement-lease");
    expect(steps).toEqual([]);
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });
  test("an existing other-owner reference to the canary machine prevents claiming and connecting", async () => {
    foreignRow = foreignReference(REPLACEMENT_MACHINE);
    const before = structuredClone(row);
    expect(
      await cleanupBoxdWorkspace(SESSION_ID, {
        expectedMachineId: REPLACEMENT_MACHINE,
      }),
    ).toBe(false);
    expect(row).toEqual(before);
    expect(foreignChecks).toHaveLength(1);
    expect(foreignChecks[0]?.params).toContain(REPLACEMENT_MACHINE);
    expect(foreignChecks[0]?.params).toContain(USER_ID);
    expect(tx.update).not.toHaveBeenCalled();
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  test("an other-owner reference observed after backup blocks persistence and provider destruction", async () => {
    foreignAppearsDuringArchive = true;
    await expect(
      cleanupBoxdWorkspace(SESSION_ID, {
        expectedMachineId: REPLACEMENT_MACHINE,
      }),
    ).rejects.toThrow("Workspace cleanup ownership changed; retaining state");
    expect(foreignChecks).toHaveLength(2);
    expect(destroy).not.toHaveBeenCalled();
    expect(steps).toEqual(["claim", "connect", "archive"]);
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(row.snapshotUrl).toBeNull();
    expect(row.lifecycleState).toBe("failed");
  });
  test("unknown archive outcome never persists a replacement snapshot or dispatches deletion", async () => {
    const before = structuredClone(row);
    const unknown = new Error(
      "R2 workspace backup outcome unconfirmed; machine retained",
    );
    unknown.name = "VerifiedBackupOutcomeUnknownError";
    saveVerifiedSandboxWorkspaceToR2.mockRejectedValueOnce(unknown);
    let observed: unknown;
    try {
      await cleanupBoxdWorkspace(SESSION_ID);
    } catch (error) {
      observed = error;
    }
    expect(observed).toBe(unknown);
    expect(row.sandboxState).toEqual(before.sandboxState);
    expect(row.snapshotUrl).toBe(before.snapshotUrl);
    expect(row.snapshotSizeBytes).toBe(before.snapshotSizeBytes);
    expect(row.lifecycleRunId).toBeNull();
    expect(row.lifecycleError).toContain(
      "No terminal upload failure was established",
    );
    expect(prepareVerifiedExistingBoxdDeletion).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  test("delete timeout retains durable claim; present or unavailable provider never triggers a second deletion", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    const marker = row.lifecycleRunId;
    expect(marker).toStartWith("verified-cleanup:delete:");
    expect(row.lifecycleState).toBe("hibernating");
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(row.snapshotSizeBytes).toBe(42);
    confirmVerifiedExistingBoxdDeletion.mockResolvedValueOnce(false);
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    confirmVerifiedExistingBoxdDeletion.mockRejectedValueOnce(
      new Error("provider unavailable"),
    );
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "provider unavailable",
    );
    expect(row.lifecycleRunId).toBe(marker);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(connectSandbox).toHaveBeenCalledTimes(1);
    expect(confirmVerifiedExistingBoxdDeletion).toHaveBeenCalledWith(
      marker!,
      REPLACEMENT_MACHINE,
    );
    expect(inspectExistingBoxdMachine).not.toHaveBeenCalled();
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(row.lifecycleRunId).toBe(marker);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(connectSandbox).toHaveBeenCalledTimes(1);
    expect(verifyPreviousMachineArchive).not.toHaveBeenCalled();
    expect(saveVerifiedSandboxWorkspaceToR2).toHaveBeenCalledTimes(1);
  });

  test("repeated missing-provider observations retain receipt without rehashing archive", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    const marker = row.lifecycleRunId;
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    const receipt = {
      url: row.snapshotUrl,
      bytes: row.snapshotSizeBytes,
      createdAt: row.snapshotCreatedAt,
    };
    for (let i = 0; i < 3; i++) {
      expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    }
    expect({
      url: row.snapshotUrl,
      bytes: row.snapshotSizeBytes,
      createdAt: row.snapshotCreatedAt,
    }).toEqual(receipt);
    expect(confirmVerifiedExistingBoxdDeletion).toHaveBeenCalledTimes(4);
    expect(inspectExistingBoxdMachine).not.toHaveBeenCalled();
    expect(verifyPreviousMachineArchive).not.toHaveBeenCalled();
    expect(saveVerifiedSandboxWorkspaceToR2).toHaveBeenCalledTimes(1);
    expect(row.lifecycleRunId).toBe(marker);
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test("positive scoped deletion evidence and immutable archive settle exact marker only", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    const marker = row.lifecycleRunId!;
    expect(marker).toStartWith("verified-cleanup:delete:v2:");
    confirmVerifiedExistingBoxdDeletion.mockResolvedValueOnce(true);
    verifyPreviousMachineArchive.mockResolvedValueOnce(false);
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    expect(row.lifecycleRunId).toBe(marker);
    confirmVerifiedExistingBoxdDeletion.mockResolvedValueOnce(true);
    verifyPreviousMachineArchive.mockResolvedValueOnce(true);
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(true);
    expect(row.lifecycleRunId).toBeNull();
    expect(row.sandboxState).toBeNull();
    expect(row.snapshotSizeBytes).toBe(42);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(connectSandbox).toHaveBeenCalledTimes(1);
    expect(verifyPreviousMachineArchive).toHaveBeenCalledTimes(2);
  });

  test("archive pointer changed during positive proof cannot finalize or replay DELETE", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    const marker = row.lifecycleRunId;
    confirmVerifiedExistingBoxdDeletion.mockResolvedValueOnce(true);
    verifyPreviousMachineArchive.mockImplementationOnce(async () => {
      row.snapshotUrl = "r2:changed";
      return true;
    });
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "Workspace cleanup claim changed",
    );
    expect(row.lifecycleRunId).toBe(marker);
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test("replaced archive pointer before restart cannot establish receipt proof or download", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    const marker = row.lifecycleRunId;
    row.snapshotUrl = "r2:changed-before-restart";
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    expect(row.lifecycleRunId).toBe(marker);
    expect(confirmVerifiedExistingBoxdDeletion).not.toHaveBeenCalled();
    expect(verifyPreviousMachineArchive).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test("legacy unbound marker cannot finalize or hash R2 even on exact GET 404", async () => {
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    row.lifecycleRunId = "verified-cleanup:delete:legacy-fixture";
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    expect(row.lifecycleRunId).toBe("verified-cleanup:delete:legacy-fixture");
    expect(inspectExistingBoxdMachine).toHaveBeenCalledWith(
      REPLACEMENT_MACHINE,
    );
    expect(confirmVerifiedExistingBoxdDeletion).not.toHaveBeenCalled();
    expect(verifyPreviousMachineArchive).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test("unproven provider scope prevents persistence and dispatch", async () => {
    prepareVerifiedExistingBoxdDeletion.mockRejectedValueOnce(
      new Error("scope unproven"),
    );
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "scope unproven",
    );
    expect(row.lifecycleState).toBe("failed");
    expect(row.lifecycleRunId).toBeNull();
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(destroy).not.toHaveBeenCalled();
  });

  test("lost transaction commit acknowledgement cannot dispatch or clear the persisted marker", async () => {
    transaction.mockImplementationOnce(async (callback) => callback(tx));
    transaction.mockImplementationOnce(async (callback) => {
      await callback(tx);
      throw new Error("commit acknowledgement lost");
    });
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow(
      "commit acknowledgement lost",
    );
    expect(row.lifecycleRunId).toStartWith("verified-cleanup:delete:");
    expect(row.lifecycleState).toBe("hibernating");
    expect(row.snapshotSizeBytes).toBe(42);
    expect(row.sandboxState?.machineId).toBe(REPLACEMENT_MACHINE);
    expect(destroy).not.toHaveBeenCalled();
    expect(await cleanupBoxdWorkspace(SESSION_ID)).toBe(false);
    expect(connectSandbox).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  test("stale direct workspace admission rejects the durable marker even if lifecycle state changed", async () => {
    const stale = structuredClone(row);
    destroy.mockRejectedValueOnce(new Error("timeout"));
    await expect(cleanupBoxdWorkspace(SESSION_ID)).rejects.toThrow("timeout");
    row.lifecycleState = "active";
    const { acquireWorkspaceOperation, WorkspaceOperationBusyError } =
      await import("./workspace-operation-lease");
    expectWorkspaceLeaseRead = true;
    try {
      await expect(
        acquireWorkspaceOperation(
          stale as Parameters<typeof acquireWorkspaceOperation>[0],
          "fixture-write",
        ),
      ).rejects.toBeInstanceOf(WorkspaceOperationBusyError);
    } finally {
      expectWorkspaceLeaseRead = false;
    }
    expect(workspaceLeaseReads).toBe(1);
    expect(row.activeSandboxCommand).toBeNull();
  });

  test("an unrelated other-owner machine does not block the exact canary workspace", async () => {
    foreignRow = foreignReference("fixture-unrelated-machine");
    const otherBefore = structuredClone(foreignRow);
    expect(
      await cleanupBoxdWorkspace(SESSION_ID, {
        expectedMachineId: REPLACEMENT_MACHINE,
      }),
    ).toBe(true);
    expect(foreignChecks).toHaveLength(3);
    expect(steps).toEqual([
      "claim",
      "connect",
      "archive",
      "persist",
      "destroy",
      "clear",
    ]);
    expect(foreignRow).toEqual(otherBefore);
  });
});
