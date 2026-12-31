import { describe, expect, mock, test } from "bun:test";
import type { SkillMetadata } from "@entry-agents/agent";

mock.module("server-only", () => ({}));

const state = {
  mockSession: null as Record<string, unknown> | null,
  cachedSkills: null as SkillMetadata[] | null,
  kickedSessionId: null as string | null,
};

mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => state.mockSession,
  getSessionsByUserId: async () => [],
}));

mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => false,
}));

mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => null,
}));

mock.module("@/lib/sandbox/provisioning-kick", () => ({
  kickSandboxProvisioningWorkflow: async (sessionId: string) => {
    state.kickedSessionId = sessionId;
  },
}));

mock.module("@/lib/skills-cache", () => ({
  getCachedSkills: async () => state.cachedSkills,
  setCachedSkills: async () => {},
}));

const isManagedReviewClosed = mock(async (_scope: unknown) => false);
mock.module("@/lib/db/pr-review-closure", () => ({ isManagedReviewClosed }));
const { resolveChatSandboxRuntime } = await import("./chat-sandbox-runtime");

const getKickedSessionId = (): string | null => state.kickedSessionId;

describe("resolveChatSandboxRuntime instant startup", () => {
  test("returns immediately without provisioning when sandbox is not yet active", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "session-1",
      userId: "user-1",
      title: "Test Session",
      status: "active",
      lifecycleState: "provisioning",
      sandboxState: null,
      branch: "main",
      repoOwner: "test-owner",
      repoName: "test-repo",
    };

    const startTime = Date.now();
    const result = await resolveChatSandboxRuntime({
      userId: "user-1",
      sessionId: "session-1",
    });
    const elapsed = Date.now() - startTime;

    expect(elapsed).toBeLessThan(1000);
    expect(getKickedSessionId()).toBeNull();
    expect(result.sandboxState).toBeUndefined();
    expect(result.didSetupWorkspace).toBe(false);
    expect(result.sessionTitle).toBe("Test Session");
    expect(result.currentBranch).toBe("main");
    expect(result.workingDirectory).toBeUndefined();
    expect(result.skills.length).toBeGreaterThan(0);
    expect(result.skills.map((s) => s.name)).toContain("agent-browser");
    expect(result.skills.map((s) => s.name)).toContain("sandbox");
    expect(result.skills.map((s) => s.name)).toContain("video");
  });

  test("adds new built-in video to stale discovery without provisioning or replacing a custom skill", async () => {
    state.kickedSessionId = null;
    state.cachedSkills = [
      {
        name: "sandbox",
        description: "Custom sandbox instructions",
        path: "/workspace/custom/sandbox",
        filename: "SKILL.md",
        options: {},
      },
    ];
    try {
      const result = await resolveChatSandboxRuntime({
        userId: "user-1",
        sessionId: "session-1",
      });
      expect(result.skills.map((item) => item.name)).toContain("video");
      expect(result.skills.find((item) => item.name === "sandbox")).toEqual(
        state.cachedSkills[0],
      );
      expect(getKickedSessionId()).toBeNull();
    } finally {
      state.cachedSkills = null;
    }
  });

  test("retained retired Modal volume is not offered to the agent as a live workspace", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "session-1",
      userId: "user-1",
      title: "Retained workspace",
      status: "running",
      lifecycleState: "active",
      sandboxState: {
        type: "modal",
        volumeName: "legacy-volume",
        expiresAt: Date.now() + 600_000,
      },
      repoOwner: "test-owner",
      repoName: "test-repo",
      branch: "main",
    };
    const result = await resolveChatSandboxRuntime({
      userId: "user-1",
      sessionId: "session-1",
    });
    expect(result.sandboxState).toBeUndefined();
    expect(result.workingDirectory).toBeUndefined();
    expect(result.repoOwner).toBe("test-owner");
    expect(result.repoName).toBe("test-repo");
    expect(getKickedSessionId()).toBeNull();
    expect(state.mockSession?.sandboxState).toHaveProperty(
      "volumeName",
      "legacy-volume",
    );
  });

  test("does not wake a hibernated runtime just for a plain chat", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "session-1",
      userId: "user-1",
      title: "Plain question",
      status: "active",
      lifecycleState: "hibernated",
      sandboxState: {
        type: "boxd",
        machineId: "retained",
        machineName: "retained",
      },
    };
    const result = await resolveChatSandboxRuntime({
      userId: "user-1",
      sessionId: "session-1",
    });
    expect(getKickedSessionId()).toBeNull();
    expect(result.sandboxState).toBeUndefined();
    expect(result.workingDirectory).toBeUndefined();
  });

  test("sandbox-free review retains repo metadata without opening or provisioning a VM", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "review-session",
      userId: "user-1",
      title: "Review",
      status: "active",
      lifecycleState: "provisioning",
      sandboxState: null,
      branch: "main",
      repoOwner: "owner",
      repoName: "repo",
    };

    const result = await resolveChatSandboxRuntime({
      userId: "user-1",
      sessionId: "review-session",
      sandboxFreeOnly: true,
    });

    expect(getKickedSessionId()).toBeNull();
    expect(result).toEqual({
      didSetupWorkspace: false,
      sessionTitle: "Review",
      repoOwner: "owner",
      repoName: "repo",
      currentBranch: "main",
      skills: [],
    });
  });

  test("live runtime only returns machine eligibility for the exact non-host canary", async () => {
    const keys = [
      "ENTRY_ENABLE_VERIFIED_BOXD_DELETE",
      "ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID",
      "ENTRY_HOSTING_BOXD_MACHINE_ID",
    ] as const;
    const old = keys.map((key) => process.env[key]);
    try {
      state.mockSession = {
        id: "runtime-canary",
        userId: "user-1",
        title: "Fixture",
        status: "active",
        lifecycleState: "active",
        lifecycleVersion: 7,
        sandboxState: {
          type: "boxd",
          machineId: "entry-fixture",
          machineName: "entry-fixture",
        },
      };
      const resolve = () =>
        resolveChatSandboxRuntime({
          userId: "user-1",
          sessionId: "runtime-canary",
        });
      delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
      expect((await resolve()).sharedTerminalMachineEligible).toBeUndefined();
      process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = "isolated-canary";
      process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID =
        "entry-fixture";
      delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
      expect((await resolve()).sharedTerminalMachineEligible).toBe(true);
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "entry-fixture";
      expect((await resolve()).sharedTerminalMachineEligible).toBeUndefined();
    } finally {
      keys.forEach((key, i) => {
        if (old[i] === undefined) delete process.env[key];
        else process.env[key] = old[i];
      });
    }
  });

  test("returns workspace directory immediately when sandbox is already active", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "session-2",
      userId: "user-1",
      title: "Active Session",
      status: "active",
      lifecycleState: "active",
      lifecycleVersion: 7,
      sandboxState: {
        type: "boxd",
        machineId: "entry-active-machine",
        machineName: "entry-active-machine",
        workingDirectory: "/workspace",
      },
      branch: "feature-branch",
    };

    const startTime = Date.now();
    const result = await resolveChatSandboxRuntime({
      userId: "user-1",
      sessionId: "session-2",
    });
    const elapsed = Date.now() - startTime;

    expect(elapsed).toBeLessThan(1000);
    expect(getKickedSessionId()).toBeNull();
    expect(result.workingDirectory).toBe("/workspace");
    expect(result.sandboxLifecycleVersion).toBe(7);
    expect(result.currentBranch).toBe("feature-branch");
    expect(result.skills.length).toBeGreaterThan(0);
  });
});

describe("managed PR closure startup", () => {
  const scope = {
    userId: "u",
    sessionId: "s",
    chatId: "c",
    prReviewRunId: "review",
    workflowRunId: "run",
    originWorkflowRunId: "run",
  };
  const archived = {
    id: "s",
    userId: "u",
    title: "Fixture",
    status: "archived",
    kind: "pr_review",
    prStatus: "merged",
    sandboxState: null,
  };
  test("authoritative closed or merged review returns serializable cancellation without provisioning", async () => {
    for (const prStatus of ["closed", "merged"]) {
      state.mockSession = { ...archived, prStatus };
      isManagedReviewClosed.mockResolvedValueOnce(true);
      const result = await resolveChatSandboxRuntime({
        userId: "u",
        sessionId: "s",
        managedReview: scope,
      });
      expect(result).toEqual({
        cancelledReason: "managed_pr_closed",
        didSetupWorkspace: false,
        sessionTitle: "Fixture",
        skills: [],
      });
      const serialized = JSON.stringify(result);
      expect(JSON.parse(serialized)).toEqual(result);
      expect(isManagedReviewClosed).toHaveBeenCalledWith(scope);
    }
  });
  test("archived normal, automation, open PR, unverified review and cross-owner remain errors", async () => {
    isManagedReviewClosed.mockClear();
    for (const session of [
      { ...archived, kind: "interactive" },
      { ...archived, kind: "automation" },
      { ...archived, prStatus: "open" },
      { ...archived, userId: "wrong" },
      null,
    ]) {
      state.mockSession = session;
      await expect(
        resolveChatSandboxRuntime({
          userId: "u",
          sessionId: "s",
          managedReview: scope,
        }),
      ).rejects.toThrow();
    }
    expect(isManagedReviewClosed).not.toHaveBeenCalled();
    state.mockSession = archived;
    await expect(
      resolveChatSandboxRuntime({ userId: "u", sessionId: "s" }),
    ).rejects.toThrow("Session is archived");
    await expect(
      resolveChatSandboxRuntime({
        userId: "u",
        sessionId: "s",
        managedReview: { ...scope, userId: "wrong" },
      }),
    ).rejects.toThrow("Session is archived");
    expect(isManagedReviewClosed).not.toHaveBeenCalled();
    await expect(
      resolveChatSandboxRuntime({
        userId: "u",
        sessionId: "s",
        managedReview: scope,
      }),
    ).rejects.toThrow("Session is archived");
    expect(isManagedReviewClosed).toHaveBeenCalledTimes(1);
  });
});
