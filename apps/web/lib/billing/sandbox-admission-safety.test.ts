import { describe, expect, test } from "bun:test";
import type { SandboxState } from "@entry-agents/sandbox";
import {
  getSandboxAdmissionBusySessionIds,
  planSandboxAdmission,
  resolveFreeTierSandboxReuse,
  type SessionSandboxCandidate,
} from "./sandbox-limits";

const boxd = (id?: string): SandboxState => ({
  type: "boxd",
  ...(id ? { machineId: id } : {}),
});
const session = (
  id: string,
  machineId?: string,
  extra: Partial<SessionSandboxCandidate> = {},
): SessionSandboxCandidate => ({
  id,
  status: "running",
  sandboxState: boxd(machineId),
  ...extra,
});

describe("safe new cloud workspace admission", () => {
  test("durable stream pointer and sleeping status protect an old chat without fresh heartbeat", () => {
    const rows = [
      {
        sessionId: "old-running",
        status: "idle",
        activeStreamId: "workflow-A",
        runStatusUpdatedAt: new Date(0),
      },
      {
        sessionId: "old-sleeping",
        status: "sleeping",
        activeStreamId: null,
        runStatusUpdatedAt: new Date(0),
      },
      {
        sessionId: "idle",
        status: "completed",
        activeStreamId: null,
        runStatusUpdatedAt: new Date(0),
      },
    ];
    const busy = getSandboxAdmissionBusySessionIds(rows);
    expect([...busy]).toEqual(["old-running", "old-sleeping"]);
    const result = planSandboxAdmission({
      currentSessionId: "new",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      userSessions: [
        session("old-running", "vm-A", { lastActivityAt: new Date(0) }),
        session("old-sleeping", "vm-B"),
        session("idle", "vm-C"),
      ],
      busySessionIds: busy,
    });
    expect(result.allowed).toBe(true);
    expect(result.evictions.map((e) => e.handle)).toEqual(["boxd:vm-C"]);
  });

  test("cannot partially evict idle VMs if a new heavy VM still would exceed cap", () => {
    const result = planSandboxAdmission({
      currentSessionId: "new",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      maxConcurrentVcpus: 4,
      requestedVcpus: 4,
      userSessions: [
        session("running", "active", { vcpus: 2 }),
        session("idle", "idle", { vcpus: 1 }),
      ],
      busySessionIds: new Set(["running"]),
    });
    expect(result).toEqual({ allowed: false, evictions: [] });
  });

  test("active archived alias and pending workspace writer protect the entire machine", () => {
    const result = planSandboxAdmission({
      currentSessionId: "new",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 2,
      userSessions: [
        session("old", "shared"),
        session("archived-alias", "shared", {
          status: "archived",
          activeSandboxCommand: { commandId: "old" },
        }),
        session("other-pending", undefined, {
          sandboxProvisioningRunId: "provision",
        }),
      ],
      busySessionIds: new Set(),
    });
    expect(result).toEqual({ allowed: false, evictions: [] });
  });

  test("Sprint current IDs share only a compatible repo and branch and refuse new incompatible workspace while busy", () => {
    const existing = session("existing", "vm", {
      repoOwner: "org",
      repoName: "repo",
      branch: "feature",
    });
    for (const plan of ["sprint_weekly", "sprint_monthly", "plus"]) {
      const input = {
        currentSessionId: "new",
        currentSandboxState: null,
        currentRepoOwner: "org",
        currentRepoName: "repo",
        currentBranch: "feature",
        requestedProviderType: "boxd",
        userPlan: plan,
        userSessions: [existing],
      };
      expect(resolveFreeTierSandboxReuse(input).mode).toBe("attach-existing");
      expect(
        resolveFreeTierSandboxReuse({ ...input, currentBranch: "main" }).mode,
      ).toBe("provision-first");
      expect(
        resolveFreeTierSandboxReuse({ ...input, currentRepoName: "another" })
          .mode,
      ).toBe("provision-first");
      expect(
        planSandboxAdmission({
          currentSessionId: "new",
          requestedProviderType: "boxd",
          maxConcurrentActiveVms: 1,
          maxConcurrentVcpus: 1,
          userSessions: [existing],
          busySessionIds: new Set(["existing"]),
        }),
      ).toEqual({ allowed: false, evictions: [] });
    }
  });

  test("existing incompatible shared alias detaches rather than mutating the other checkout", () => {
    for (const plan of ["sprint_weekly", "builder_weekly"]) {
      expect(
        resolveFreeTierSandboxReuse({
          currentSessionId: "new",
          currentSandboxState: boxd("vm"),
          currentRepoOwner: "org",
          currentRepoName: "repo",
          currentBranch: "main",
          requestedProviderType: "boxd",
          userPlan: plan,
          userSessions: [
            session("existing", "vm", {
              repoOwner: "org",
              repoName: "repo",
              branch: "feature",
            }),
          ],
        }).mode,
      ).toBe("detach-and-provision-fresh");
    }
  });
});
