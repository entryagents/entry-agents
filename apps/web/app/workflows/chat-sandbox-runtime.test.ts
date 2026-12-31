import { describe, expect, mock, test } from "bun:test";
import type { SkillMetadata } from "@entry-agents/agent";

mock.module("server-only", () => ({}));

const state = {
  mockSession: null as Record<string, unknown> | null,
  cachedSkills: null as SkillMetadata[] | null,
  kickedSessionId: null as string | null,
  plan: "free",
  chat: null as Record<string, unknown> | null,
  attachments: new Map<string, Record<string, unknown>>(),
  attachmentReads: [] as string[],
};

mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => state.mockSession,
  getSessionsByUserId: async () => [],
  getChatsBySessionId: async () => (state.chat ? [state.chat] : []),
  getChatById: async () => state.chat,
  getChatMessageByIdForChat: async (messageId: string, chatId: string) => {
    state.attachmentReads.push(messageId);
    return chatId === state.chat?.id
      ? state.attachments.get(messageId)
      : undefined;
  },
}));

mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => false,
}));

mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => ({ plan: state.plan }),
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
const {
  resolveChatSandboxRuntime,
  planWorkspaceImageReferences,
  materializeWorkspaceImagesForChat,
  canStagePrivateWorkspaceImage,
  restrictUnstagedWorkspaceImages,
} = await import("./chat-sandbox-runtime");

const getKickedSessionId = (): string | null => state.kickedSessionId;

describe("resolveChatSandboxRuntime instant startup", () => {
  test("marked personal VM is not a global root hint and text bootstrap never starts a workspace", async () => {
    state.kickedSessionId = null;
    state.cachedSkills = [
      {
        name: "private-fixture",
        description: "Scoped skill",
        path: "/workspace/private/SKILL.md",
        filename: "SKILL.md",
        options: {},
      },
    ];
    state.mockSession = {
      id: "session-1",
      userId: "user-1",
      title: "Test",
      status: "active",
      lifecycleState: "active",
      sandboxState: {
        type: "boxd",
        machineId: "fixture",
        machineName: "fixture",
        personalWorkspace: { scope: { kind: "chat", id: "other" } },
      },
    };
    try {
      for (const sandboxFreeOnly of [true, false]) {
        const result = await resolveChatSandboxRuntime({
          userId: "user-1",
          sessionId: "session-1",
          sandboxFreeOnly,
        });
        expect(result.sandboxState).toBeUndefined();
        expect(result.workingDirectory).toBeUndefined();
        expect(result.skills.some((s) => s.name === "private-fixture")).toBe(
          false,
        );
        expect(result.didSetupWorkspace).toBe(false);
        expect(getKickedSessionId()).toBeNull();
      }
    } finally {
      state.cachedSkills = null;
    }
  });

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

  test("returns workspace directory immediately when sandbox is already active", async () => {
    state.kickedSessionId = null;
    state.mockSession = {
      id: "session-2",
      userId: "user-1",
      title: "Active Session",
      status: "active",
      lifecycleState: "active",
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

test("explicit selected chat attachment only, exact bytes, stale generation and shared/local preflight", async () => {
  const active = {
    type: "boxd" as const,
    machineId: "machine",
    machineName: "name",
  };
  state.mockSession = {
    id: "attachment-session",
    userId: "owner",
    kind: "interactive",
    title: "Image",
    status: "running",
    lifecycleState: "active",
    lifecycleVersion: 3,
    sandboxState: active,
  };
  state.chat = {
    id: "chat-att",
    sessionId: "attachment-session",
    activeStreamId: "run",
  };
  state.plan = "builder_monthly";
  const images = [
    {
      messageId: "first",
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,YQ==",
    },
    {
      messageId: "second",
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,Yg==",
    },
  ];
  for (const image of images)
    state.attachments.set(image.messageId, {
      role: "user",
      parts: [{ type: "file", mediaType: image.mediaType, url: image.dataUrl }],
    });
  const refs = await planWorkspaceImageReferences({
    chatId: "chat-att",
    images,
  });
  expect(state.attachmentReads).toEqual([]);
  const files = new Map<string, Buffer>();
  const sandbox = {
    workingDirectory: "/workspace",
    access: async (path: string) => {
      if (!files.has(path)) throw new Error("missing");
    },
    readFile: async () => {
      throw new Error("missing");
    },
    writeFile: async (path: string, value: string) => {
      files.set(path, Buffer.from(value));
    },
    mkdir: async () => {},
    writeFileBuffer: async (path: string, value: Buffer) => {
      files.set(path, value);
    },
    stat: async (path: string) => {
      const value = files.get(path);
      if (!value) throw new Error("missing");
      return { isFile: () => true, size: value.length };
    },
    readFileBuffer: async (path: string) => {
      const value = files.get(path);
      if (!value) throw new Error("missing");
      return value;
    },
  } as unknown as import("@entry-agents/sandbox").Sandbox;
  const args = {
    userId: "owner",
    sessionId: "attachment-session",
    chatId: "chat-att",
    workflowRunId: "run",
    sandboxState: active,
    sandbox,
    references: [refs[1]!],
    checkCancelled: () => {},
  };
  try {
    expect(await canStagePrivateWorkspaceImage(args)).toBe(true);
    expect(await materializeWorkspaceImagesForChat(args)).toEqual({
      staged: true,
    });
    expect(state.attachmentReads).toEqual(["second"]);
    expect(files.get(refs[1]!.path)).toEqual(Buffer.from("b"));
    expect(files.has(refs[0]!.path)).toBe(false);
    const laterStep = restrictUnstagedWorkspaceImages(sandbox, refs, () =>
      canStagePrivateWorkspaceImage(args),
    );
    expect(await laterStep.readFileBuffer(refs[1]!.path)).toEqual(
      Buffer.from("b"),
    );
    await expect(laterStep.readFileBuffer(refs[0]!.path)).rejects.toThrow(
      "not a workspace file",
    );
    state.chat.activeStreamId = "successor";
    await expect(materializeWorkspaceImagesForChat(args)).rejects.toThrow(
      "active workspace changed",
    );
    state.chat.activeStreamId = "run";
    state.plan = "free";
    expect(await canStagePrivateWorkspaceImage(args)).toBe(false);
    await expect(laterStep.readFileBuffer(refs[1]!.path)).rejects.toThrow(
      "not a workspace file",
    );
    state.plan = "builder_monthly";
    state.mockSession.projectId = "shared";
    expect(await canStagePrivateWorkspaceImage(args)).toBe(false);
    delete state.mockSession.projectId;
    state.mockSession.sandboxState = { type: "local", rootDir: "/tmp/fixture" };
    expect(await canStagePrivateWorkspaceImage(args)).toBe(false);
  } finally {
    state.plan = "free";
    state.chat = null;
    state.attachments.clear();
    state.attachmentReads = [];
  }
});
