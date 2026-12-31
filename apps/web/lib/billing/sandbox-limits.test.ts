import { describe, expect, test } from "bun:test";
import type { SandboxState } from "@entry-agents/sandbox";
import {
  getSandboxPlanPolicy,
  planSandboxAdmission,
  isSandboxSharedAcrossSessions,
  resolveFreeTierSandboxReuse,
  resolveSandboxVcpusForPlan,
  selectIdleSandboxesToEvict,
} from "./sandbox-limits";

function boxdState(machineId?: string): SandboxState {
  return {
    type: "boxd",
    ...(machineId ? { machineId } : {}),
  } as SandboxState;
}

describe("resolveFreeTierSandboxReuse", () => {
  test("legacy reuse cannot attach a marked VM or its alias, even if the checkout matches", () => {
    const marked = {
      type: "boxd",
      machineId: "fixture",
      personalWorkspace: null,
    } as SandboxState;
    const unmarked = boxdState("fixture");
    const sibling = {
      id: "marked",
      status: "running" as const,
      sandboxState: marked,
    };
    for (const userPlan of ["free", "sprint", "builder", "scale"]) {
      const params = {
        currentSessionId: "legacy",
        currentSandboxState: boxdState(),
        requestedProviderType: "boxd",
        currentProjectId: "same-project",
        userPlan,
        userSessions: [{ ...sibling, projectId: "same-project" }],
      };
      expect(resolveFreeTierSandboxReuse(params).mode).not.toBe(
        "attach-existing",
      );
      expect(
        resolveFreeTierSandboxReuse({
          ...params,
          userSessions: [
            ...params.userSessions,
            {
              id: "alias",
              status: "running",
              sandboxState: unmarked,
              projectId: "same-project",
            },
          ],
        }).mode,
      ).not.toBe("attach-existing");
      expect(
        resolveFreeTierSandboxReuse({
          ...params,
          currentSandboxState: unmarked,
        }).mode,
      ).toBe("detach-and-provision-fresh");
    }
    // An archived marker still reserves the physical slot until a scoped
    // deletion receipt is available. No legacy admission may evict it.
    expect(
      planSandboxAdmission({
        currentSessionId: "legacy",
        currentSandboxState: unmarked,
        requestedProviderType: "boxd",
        maxConcurrentActiveVms: 1,
        userSessions: [{ ...sibling, status: "archived" }],
        busySessionIds: new Set(),
      }),
    ).toEqual({ allowed: false, evictions: [] });

    expect(
      planSandboxAdmission({
        currentSessionId: "legacy",
        requestedProviderType: "boxd",
        maxConcurrentActiveVms: 1,
        userSessions: [{ ...sibling, status: "archived" }],
        busySessionIds: new Set(),
      }),
    ).toEqual({ allowed: false, evictions: [] });
  });

  test("free user with no existing sandbox provisions their first one", () => {
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_new",
      currentSandboxState: boxdState(),
      requestedProviderType: "boxd",
      userPlan: "free",
      isAdmin: false,
      userSessions: [
        { id: "s_new", status: "running", sandboxState: boxdState() },
      ],
    });

    expect(res.mode).toBe("provision-first");
  });

  test("free user reuses existing active sandbox on new chat", () => {
    const existing = boxdState("mach_shared_1");
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_new",
      currentSandboxState: boxdState(),
      requestedProviderType: "boxd",
      userPlan: "free",
      isAdmin: false,
      userSessions: [
        { id: "s_new", status: "running", sandboxState: boxdState() },
        { id: "s_old", status: "running", sandboxState: existing },
      ],
    });

    expect(res.mode).toBe("attach-existing");
    if (res.mode === "attach-existing") {
      expect(res.sourceSessionId).toBe("s_old");
      expect(res.targetState).toEqual(existing);
    }
  });

  test("free user reuses sandbox from an archived chat if not deleted", () => {
    const archivedBoxd = boxdState("mach_archived_1");
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_new",
      currentSandboxState: boxdState(),
      requestedProviderType: "boxd",
      userPlan: "free",
      isAdmin: false,
      userSessions: [
        { id: "s_new", status: "running", sandboxState: boxdState() },
        { id: "s_arch", status: "archived", sandboxState: archivedBoxd },
      ],
    });

    expect(res.mode).toBe("attach-existing");
    if (res.mode === "attach-existing") {
      expect(res.sourceSessionId).toBe("s_arch");
      expect(res.targetState).toEqual(archivedBoxd);
    }
  });

  test("plus and builder subscribers share their existing user sandbox across chats", () => {
    const shared = boxdState("mach_shared_1");
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_2",
      currentSandboxState: shared,
      requestedProviderType: "boxd",
      userPlan: "plus",
      isAdmin: false,
      userSessions: [
        { id: "s_1", status: "running", sandboxState: shared },
        { id: "s_2", status: "running", sandboxState: shared },
      ],
    });

    expect(res.mode).toBe("keep-existing");
  });

  test("dedicated plan user automatically detaches from shared sandbox and provisions a fresh dedicated one", () => {
    const shared = boxdState("mach_shared_1");
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_2",
      currentSandboxState: shared,
      requestedProviderType: "boxd",
      userPlan: "pro",
      isAdmin: false,
      userSessions: [
        { id: "s_1", status: "running", sandboxState: shared },
        { id: "s_2", status: "running", sandboxState: shared },
      ],
    });

    expect(res.mode).toBe("detach-and-provision-fresh");
  });

  test("paid user with non-shared sandbox keeps dedicated mode", () => {
    const dedicated = boxdState("mach_dedicated_1");
    const res = resolveFreeTierSandboxReuse({
      currentSessionId: "s_2",
      currentSandboxState: dedicated,
      requestedProviderType: "boxd",
      userPlan: "pro",
      isAdmin: false,
      userSessions: [
        { id: "s_1", status: "running", sandboxState: boxdState("mach_1") },
        { id: "s_2", status: "running", sandboxState: dedicated },
      ],
    });

    expect(res.mode).toBe("dedicated");
  });

  test("isSandboxSharedAcrossSessions detects active siblings sharing the same machineId", () => {
    const shared = boxdState("mach_shared_1");
    expect(
      isSandboxSharedAcrossSessions(
        "s_arch",
        shared,
        [
          { id: "s_arch", status: "archived", sandboxState: shared },
          { id: "s_active", status: "running", sandboxState: shared },
        ],
        { activeOnly: true },
      ),
    ).toBe(true);
  });
});

describe("resolveSandboxVcpusForPlan", () => {
  test("assigns 1 vCPU to free and starter plus subscribers", () => {
    expect(
      resolveSandboxVcpusForPlan({ planId: "free", providerType: "boxd" }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({ planId: "plus", providerType: "boxd" }),
    ).toBe(1);
  });

  test("defaults to 1 vCPU across all plans and grants 2 vCPUs only to Scale with heavy sandboxTier", () => {
    expect(
      resolveSandboxVcpusForPlan({ planId: "entry", providerType: "boxd" }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "entry",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_monthly",
        providerType: "boxd",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_monthly",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(2);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "free",
        isAdmin: true,
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(1);
  });

  test("respects Vercel Hobby 1 vCPU ceiling", () => {
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_monthly",
        isAdmin: true,
        providerType: "vercel",
        isHobbyProfile: true,
        sandboxTier: "heavy",
      }),
    ).toBe(1);
  });
});

describe("getSandboxPlanPolicy (all tier scenarios)", () => {
  test("free tier enforces 1 shared 1-vCPU VM, 120s destroy, 2 active hrs hard cap, 3 R2 workspaces (7d)", () => {
    expect(getSandboxPlanPolicy("free")).toEqual({
      sharedVm: true,
      vcpus: 1,
      maxConcurrentActiveVms: 1,
      maxConcurrentVcpus: 1,
      allowedSizes: ["1x4"],
      autoSuspendSeconds: 120,
      autoHibernateSeconds: 120,
      autoDestroySeconds: 120,
      secondaryAutoDestroySeconds: 120,
      monthlyActiveHoursLimit: 2,
      overflowAllowed: false,
      heavyVmAllowed: false,
      maxSavedSnapshots: 3,
      snapshotRetentionDays: 7,
    });
  });

  test("plus ($4 / Sprint) enforces 1 shared 1-vCPU VM, 180s destroy, 12 included hrs + overflow, 10 R2 workspaces (14d)", () => {
    expect(getSandboxPlanPolicy("plus")).toEqual({
      sharedVm: true,
      vcpus: 1,
      maxConcurrentActiveVms: 1,
      maxConcurrentVcpus: 1,
      allowedSizes: ["1x4"],
      autoSuspendSeconds: 180,
      autoHibernateSeconds: 180,
      autoDestroySeconds: 180,
      secondaryAutoDestroySeconds: 180,
      monthlyActiveHoursLimit: 12,
      overflowAllowed: true,
      heavyVmAllowed: false,
      maxSavedSnapshots: 10,
      snapshotRetentionDays: 14,
    });
  });

  test("builder ($10 / entry) gets 3 concurrent 1-vCPU VMs, tiered 180s/60s destroy, 20 included hrs + overflow, 14d snapshots", () => {
    expect(getSandboxPlanPolicy("entry")).toEqual({
      sharedVm: false,
      vcpus: 1,
      maxConcurrentActiveVms: 3,
      maxConcurrentVcpus: 3,
      allowedSizes: ["1x4"],
      autoSuspendSeconds: 180,
      autoHibernateSeconds: 180,
      autoDestroySeconds: 180,
      secondaryAutoDestroySeconds: 60,
      monthlyActiveHoursLimit: 20,
      overflowAllowed: true,
      heavyVmAllowed: false,
      maxSavedSnapshots: 25,
      snapshotRetentionDays: 14,
    });

    expect(getSandboxPlanPolicy("scale_monthly")).toEqual({
      sharedVm: false,
      vcpus: 1,
      maxConcurrentActiveVms: 6,
      maxConcurrentVcpus: 8,
      allowedSizes: ["1x4", "2x8", "4x16"],
      autoSuspendSeconds: 300,
      autoHibernateSeconds: 300,
      autoDestroySeconds: 300,
      secondaryAutoDestroySeconds: 90,
      monthlyActiveHoursLimit: 60,
      overflowAllowed: true,
      heavyVmAllowed: true,
      maxSavedSnapshots: 30,
      snapshotRetentionDays: 30,
    });

    const shared = boxdState("mach_shared_1");
    const upgradeRes = resolveFreeTierSandboxReuse({
      currentSessionId: "s_builder",
      currentSandboxState: shared,
      requestedProviderType: "boxd",
      userPlan: "entry",
      isAdmin: false,
      userSessions: [
        { id: "s_old", status: "running", sandboxState: shared },
        { id: "s_builder", status: "running", sandboxState: shared },
      ],
    });
    expect(upgradeRes.mode).toBe("detach-and-provision-fresh");
  });

  test("admin follows the exact same limits as their plan", () => {
    expect(getSandboxPlanPolicy("free", true)).toEqual(
      getSandboxPlanPolicy("free", false),
    );
    expect(getSandboxPlanPolicy("entry", true)).toEqual(
      getSandboxPlanPolicy("entry", false),
    );
  });
});

describe("selectIdleSandboxesToEvict", () => {
  test("evicts least-recently-used idle VM when Builder user with 3 completed sessions starts a 4th chat", () => {
    const evictions = selectIdleSandboxesToEvict({
      currentSessionId: "s_4",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      busySessionIds: new Set(),
      userSessions: [
        {
          id: "s_1",
          status: "running",
          sandboxState: boxdState("mach_1"),
          lastActivityAt: new Date("2026-12-01T10:00:00Z"),
        },
        {
          id: "s_2",
          status: "running",
          sandboxState: boxdState("mach_2"),
          lastActivityAt: new Date("2026-12-01T08:00:00Z"),
        },
        {
          id: "s_3",
          status: "running",
          sandboxState: boxdState("mach_3"),
          lastActivityAt: new Date("2026-12-01T09:00:00Z"),
        },
      ],
    });

    expect(evictions).toHaveLength(1);
    expect(evictions[0]?.handle).toBe("boxd:mach_2");
    expect(evictions[0]?.sessionIds).toEqual(["s_2"]);
  });

  test("never evicts busy VMs and picks the only idle VM instead", () => {
    const evictions = selectIdleSandboxesToEvict({
      currentSessionId: "s_4",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      busySessionIds: new Set(["s_1", "s_2"]),
      userSessions: [
        {
          id: "s_1",
          status: "running",
          sandboxState: boxdState("mach_1"),
          lastActivityAt: new Date("2026-12-01T07:00:00Z"),
        },
        {
          id: "s_2",
          status: "running",
          sandboxState: boxdState("mach_2"),
          lastActivityAt: new Date("2026-12-01T08:00:00Z"),
        },
        {
          id: "s_3",
          status: "running",
          sandboxState: boxdState("mach_3"),
          lastActivityAt: new Date("2026-12-01T12:00:00Z"),
        },
      ],
    });

    expect(evictions).toHaveLength(1);
    expect(evictions[0]?.handle).toBe("boxd:mach_3");
  });

  test("returns empty when all 3 VMs are busy or when spare slots remain", () => {
    const allBusy = selectIdleSandboxesToEvict({
      currentSessionId: "s_4",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      busySessionIds: new Set(["s_1", "s_2", "s_3"]),
      userSessions: [
        { id: "s_1", status: "running", sandboxState: boxdState("mach_1") },
        { id: "s_2", status: "running", sandboxState: boxdState("mach_2") },
        { id: "s_3", status: "running", sandboxState: boxdState("mach_3") },
      ],
    });
    expect(allBusy).toEqual([]);

    const hasSpareSlot = selectIdleSandboxesToEvict({
      currentSessionId: "s_3",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 3,
      busySessionIds: new Set(),
      userSessions: [
        { id: "s_1", status: "running", sandboxState: boxdState("mach_1") },
        { id: "s_2", status: "running", sandboxState: boxdState("mach_2") },
      ],
    });
    expect(hasSpareSlot).toEqual([]);
  });

  test("Scale 6 VMs / 8 active vCPUs: booting a 4x16 when 6 idle 1x4 VMs exist evicts 2 LRU idle VMs", () => {
    const evictions = selectIdleSandboxesToEvict({
      currentSessionId: "s_new_4x16",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 6,
      maxConcurrentVcpus: 8,
      requestedVcpus: 4,
      busySessionIds: new Set(["s_1"]),
      userSessions: [
        {
          id: "s_1",
          status: "running",
          sandboxState: boxdState("mach_1"),
          lastActivityAt: new Date("2026-12-01T01:00:00Z"),
        },
        {
          id: "s_2",
          status: "running",
          sandboxState: boxdState("mach_2"),
          lastActivityAt: new Date("2026-12-01T02:00:00Z"),
        },
        {
          id: "s_3",
          status: "running",
          sandboxState: boxdState("mach_3"),
          lastActivityAt: new Date("2026-12-01T03:00:00Z"),
        },
        {
          id: "s_4",
          status: "running",
          sandboxState: boxdState("mach_4"),
          lastActivityAt: new Date("2026-12-01T04:00:00Z"),
        },
        {
          id: "s_5",
          status: "running",
          sandboxState: boxdState("mach_5"),
          lastActivityAt: new Date("2026-12-01T05:00:00Z"),
        },
        {
          id: "s_6",
          status: "running",
          sandboxState: boxdState("mach_6"),
          lastActivityAt: new Date("2026-12-01T06:00:00Z"),
        },
      ],
    });

    // 6 active 1x4 VMs (6 vCPUs) + requested 4x16 (4 vCPUs) = 10 vCPUs > 8 vCPU cap
    // Need to evict 2 idle VMs (s_2 and s_3), never evicting busy s_1.
    expect(evictions).toHaveLength(2);
    expect(evictions.map((e) => e.handle)).toEqual([
      "boxd:mach_2",
      "boxd:mach_3",
    ]);
  });
});

describe("review sandbox isolation", () => {
  const state = boxdState("shared_vm");
  const other = {
    id: "ordinary",
    status: "running",
    sandboxState: state,
    repoOwner: "entry",
    repoName: "agents",
  };
  const review = {
    ...other,
    id: "review",
    kind: "pr_review",
    readOnlyGithub: true,
  };
  const base = {
    currentSessionId: "new",
    currentSandboxState: boxdState(),
    currentRepoOwner: "entry",
    currentRepoName: "agents",
    requestedProviderType: "boxd",
  };
  test("review never borrows interactive workspace on shared or paid plans", () => {
    for (const userPlan of ["free", "plus", "pro"]) {
      expect(
        resolveFreeTierSandboxReuse({
          ...base,
          userPlan,
          currentReviewIsolation: true,
          userSessions: [other],
        }),
      ).toEqual({ mode: "dedicated" });
      expect(
        resolveFreeTierSandboxReuse({
          ...base,
          userPlan,
          currentReviewIsolation: true,
          currentSandboxState: state,
          userSessions: [other],
        }),
      ).toEqual({ mode: "detach-and-provision-fresh" });
    }
  });
  test("interactive sessions never attach to a review workspace", () => {
    for (const userPlan of ["free", "plus", "pro"]) {
      expect(
        resolveFreeTierSandboxReuse({
          ...base,
          userPlan,
          userSessions: [review],
        }).mode,
      ).not.toBe("attach-existing");
      expect(
        resolveFreeTierSandboxReuse({
          ...base,
          userPlan,
          currentSandboxState: state,
          userSessions: [review],
        }),
      ).toEqual({ mode: "detach-and-provision-fresh" });
    }
  });
});
