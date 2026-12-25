import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";
import * as realGithubUrls from "@/lib/github/urls";
import * as realGithubApp from "@/lib/github/app";
import * as realR2Workspace from "@/lib/sandbox/r2-workspace";
import * as realCreditLedger from "@/lib/billing/credit-ledger";
import * as realDbUsers from "@/lib/db/users";
import * as realSandbox from "@entry-agents/sandbox";
import * as realDbSessions from "@/lib/db/sessions";
import { DEFAULT_SANDBOX_TIMEOUT_MS } from "@/lib/sandbox/config";

mock.module("server-only", () => ({}));

mock.module("@/lib/rate-limit", () => ({
  checkRateLimit: async () => null,
  rateLimitKey: (parts: string[]) => parts.join(":"),
}));

mock.module("botid/server", () => ({
  checkBotId: async () => ({ isBot: false }),
}));

interface TestSessionRecord {
  id: string;
  userId: string;
  lifecycleVersion: number;
  cloneUrl?: string;
  repoOwner?: string;
  repoName?: string;
  branch?: string;
  sandboxState: { type: "boxd"; machineName?: string } | null;
  vercelProjectId: string | null;
  vercelProjectName: string | null;
  vercelTeamId: string | null;
  globalSkillRefs: Array<{ source: string; skillName: string }>;
}

interface TestVercelAuthInfo {
  token: string;
  expiresAt: number;
  externalId: string;
}

interface KickCall {
  sessionId: string;
  reason: string;
}

interface ConnectConfig {
  state: {
    type: "boxd";
    machineName?: string;
    source?: {
      repo?: string;
      branch?: string;
      newBranch?: string;
    };
  };
  options?: {
    githubToken?: string;
    gitUser?: {
      email?: string;
    };
    persistent?: boolean;
    resume?: boolean;
    createIfMissing?: boolean;
    timeout?: number;
    vcpus?: number;
  };
}

const kickCalls: KickCall[] = [];
const revokedTokens: string[] = [];
const updateCalls: Array<{
  sessionId: string;
  patch: Record<string, unknown>;
}> = [];
const connectConfigs: ConnectConfig[] = [];
const writeFileCalls: Array<{ path: string; content: string }> = [];
const execCalls: Array<{ command: string; cwd: string; timeoutMs: number }> =
  [];
const dotenvSyncCalls: Array<Record<string, unknown>> = [];

let sessionRecord: TestSessionRecord;
let currentVercelAuthInfo: TestVercelAuthInfo | null;
let currentDotenvContent: string;
let currentDotenvError: Error | null;

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => ({
    user: {
      id: "user-1",
      username: "nico",
      name: "Nico",
      email: "nico@example.com",
    },
  }),
}));

mock.module("@/lib/github/users", () => ({
  getGitHubUserProfile: async () => ({
    externalUserId: "12345",
    username: "nico-gh",
  }),
}));

mock.module("@/lib/github/urls", () => ({
  ...realGithubUrls,
  parseGitHubHttpsUrl: (repoUrl: string) => {
    let parsed: URL;
    try {
      parsed = new URL(repoUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
      return null;
    }
    const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+?)(\.git)?$/);
    if (!match?.[1] || !match[2]) {
      return null;
    }
    return { owner: match[1], repo: match[2] };
  },
}));

mock.module("@/lib/github/access", () => ({
  verifyRepoAccess: async () => ({
    ok: true,
    installationId: 999,
    repositoryId: 123,
    defaultBranch: "main",
  }),
  getRepoAccessErrorMessage: () => "Access denied",
}));

mock.module("@/lib/github/app", () => ({
  ...realGithubApp,
  mintInstallationToken: async () => ({
    token: "installation-token-mock",
    expiresAt: null,
    installationId: 999,
    repositoryIds: [123],
    permissions: { contents: "read" },
  }),
  revokeInstallationToken: async (token: string) => {
    revokedTokens.push(token);
  },
}));

mock.module("@/lib/vercel/token", () => ({
  getUserVercelAuthInfo: async () => currentVercelAuthInfo,
  getUserVercelToken: async () => currentVercelAuthInfo?.token ?? null,
}));

mock.module("@/lib/vercel/projects", () => ({
  buildDevelopmentDotenvFromVercelProject: async (
    input: Record<string, unknown>,
  ) => {
    dotenvSyncCalls.push(input);
    if (currentDotenvError) {
      throw currentDotenvError;
    }
    return currentDotenvContent;
  },
}));

// Exercise the real provisionSessionSandbox with a fake database and provider,
// not the retired in-route provisioning implementation.
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => {
      const query = Object.assign(Promise.resolve([]), {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        limit: async () => [
          {
            id: "user-1",
            username: "nico",
            name: "Nico",
            email: "nico@example.com",
          },
        ],
      });
      return query;
    },
  },
}));
mock.module("@/lib/db/users", () => ({
  ...realDbUsers,
  isUserAdmin: async () => true,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  ...realCreditLedger,
  getUserBillingState: async () => null,
}));
mock.module("@/lib/sandbox/r2-workspace", () => ({
  ...realR2Workspace,
  isR2WorkspaceConfigured: () => false,
  buildWorkspaceArchiveKey: () => {
    throw new Error("Unexpected R2 key");
  },
}));
mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatsBySessionId: async () => [],
  getSessionsByUserId: async () => [],
  updateSessionIfNotArchived: async (
    sessionId: string,
    patch: Record<string, unknown>,
  ) => {
    updateCalls.push({ sessionId, patch });
    return { ...sessionRecord, ...patch };
  },
  getSessionById: async () => sessionRecord,
  updateSession: async (sessionId: string, patch: Record<string, unknown>) => {
    updateCalls.push({ sessionId, patch });
    return {
      ...sessionRecord,
      ...patch,
    };
  },
}));

mock.module("@/lib/sandbox/lifecycle-kick", () => ({
  kickSandboxLifecycleWorkflow: (input: KickCall) => {
    kickCalls.push(input);
  },
}));

mock.module("@/lib/skills/global-skill-installer", () => ({
  installGlobalSkills: async (params: {
    sandbox: {
      workingDirectory: string;
      exec: (
        command: string,
        cwd: string,
        timeoutMs: number,
      ) => Promise<unknown>;
    };
    globalSkillRefs: Array<{ source: string; skillName: string }>;
  }) => {
    const homeResult = await params.sandbox.exec(
      'printf %s "$HOME"',
      params.sandbox.workingDirectory,
      5000,
    );
    const home =
      typeof homeResult === "object" &&
      homeResult !== null &&
      "stdout" in homeResult &&
      typeof homeResult.stdout === "string"
        ? homeResult.stdout
        : "/root";

    for (const ref of params.globalSkillRefs) {
      await params.sandbox.exec(
        `HOME='${home}' npx skills add '${ref.source}' --skill '${ref.skillName}' --agent amp -g -y --copy`,
        params.sandbox.workingDirectory,
        120000,
      );
    }
  },
}));

mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: async (config: ConnectConfig) => {
    connectConfigs.push(config);

    return {
      currentBranch: "main",
      workingDirectory: "/workspace",
      getState: () => ({
        type: "boxd" as const,
        machineName: config.state.machineName ?? "entry-session",
        expiresAt: Date.now() + 120_000,
      }),
      exec: async (command: string, cwd: string, timeoutMs: number) => {
        execCalls.push({ command, cwd, timeoutMs });
        if (command === 'printf %s "$HOME"') {
          return {
            success: true,
            exitCode: 0,
            stdout: "/root",
            stderr: "",
            truncated: false,
          };
        }

        return {
          success: true,
          exitCode: 0,
          stdout: "",
          stderr: "",
          truncated: false,
        };
      },
      writeFile: async (path: string, content: string) => {
        writeFileCalls.push({ path, content });
      },
      stop: async () => {},
    };
  },
}));

const routeModulePromise = import("./route");

describe("/api/sandbox lifecycle kicks", () => {
  beforeEach(() => {
    revokedTokens.length = 0;
    kickCalls.length = 0;
    updateCalls.length = 0;
    connectConfigs.length = 0;
    writeFileCalls.length = 0;
    execCalls.length = 0;
    dotenvSyncCalls.length = 0;
    currentVercelAuthInfo = {
      token: "vercel-token",
      expiresAt: 1_700_000_000,
      externalId: "user_ext_1",
    };
    currentDotenvContent = 'API_KEY="secret"\n';
    currentDotenvError = null;
    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      lifecycleVersion: 3,
      sandboxState: { type: "boxd" },
      vercelProjectId: "project-1",
      vercelProjectName: "entry-agents-web",
      vercelTeamId: "team-1",
      globalSkillRefs: [],
    };
  });

  test("uses deterministic hash as the persistent sandbox machineName", async () => {
    const { POST } = await routeModulePromise;

    currentDotenvContent = "";
    sessionRecord.vercelProjectId = null;
    sessionRecord.vercelProjectName = null;
    sessionRecord.vercelTeamId = null;

    const request = new Request("http://localhost/api/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "session-1",
        sandboxType: "boxd",
      }),
    });

    const response = await POST(request);

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(kickCalls).toEqual([
      {
        sessionId: "session-1",
        reason: "sandbox-created",
      },
    ]);
    expect(connectConfigs[0]).toMatchObject({
      state: {
        type: "boxd",
        machineName: "entry-84097828fc31a8c8d29210df",
      },
      options: {
        timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
        vcpus: 1,
        persistent: false,
        resume: true,
        createIfMissing: true,
      },
    });
    expect(dotenvSyncCalls).toHaveLength(0);
  });

  test("repo sandboxes use a setup-only installation token instead of embedding it", async () => {
    const { POST } = await routeModulePromise;

    sessionRecord.vercelProjectId = null;
    sessionRecord.vercelProjectName = null;
    sessionRecord.vercelTeamId = null;

    sessionRecord.cloneUrl = "https://github.com/acme/private-repo";
    sessionRecord.repoOwner = "acme";
    sessionRecord.repoName = "private-repo";
    sessionRecord.branch = "main";

    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-1",
          repoUrl: "https://github.com/acme/private-repo",
          branch: "main",
          sandboxType: "boxd",
        }),
      }),
    );

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(connectConfigs[0]).toMatchObject({
      state: {
        type: "boxd",
        machineName: expect.any(String),
        source: {
          repo: "https://github.com/acme/private-repo",
          branch: "main",
        },
      },
      options: {
        githubToken: "installation-token-mock",
      },
    });
    expect(connectConfigs[0]?.state.source).not.toHaveProperty("token");
    expect(revokedTokens).toEqual(["installation-token-mock"]);
  });

  test("never provisions a repo URL supplied only in the request body", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-1",
          repoUrl: "https://attacker.example/github.com/acme/private-repo",
          branch: "main",
          sandboxType: "boxd",
        }),
      }),
    );

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.state.source).toBeUndefined();
    expect(connectConfigs[0]?.options?.githubToken).toBeUndefined();
  });

  test("new boxd sandbox does not sync linked Development env vars while code is commented out", async () => {
    const { POST } = await routeModulePromise;

    const request = new Request("http://localhost/api/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "session-1",
        sandboxType: "boxd",
      }),
    });

    const response = await POST(request);

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(kickCalls).toEqual([
      {
        sessionId: "session-1",
        reason: "sandbox-created",
      },
    ]);
    expect(updateCalls.length).toBeGreaterThan(0);
    expect(connectConfigs[0]?.options?.gitUser?.email).toBe(
      "12345+nico-gh@users.noreply.github.com",
    );
    expect(dotenvSyncCalls).toHaveLength(0);
    expect(writeFileCalls).toEqual([]);

    const payload = (await response.json()) as {
      timeout: number;
      mode: string;
    };
    expect(payload.timeout).toBe(DEFAULT_SANDBOX_TIMEOUT_MS);
    expect(payload.mode).toBe("workspace");
  });

  test("commented-out env sync does not run during sandbox creation", async () => {
    const { POST } = await routeModulePromise;

    currentDotenvError = new Error("boom");

    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-1",
          sandboxType: "boxd",
        }),
      }),
    );

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(kickCalls).toEqual([
      {
        sessionId: "session-1",
        reason: "sandbox-created",
      },
    ]);
    expect(dotenvSyncCalls).toHaveLength(0);
    expect(writeFileCalls).toEqual([]);
  });

  test("new sandboxes install global skills", async () => {
    const { POST } = await routeModulePromise;

    sessionRecord.globalSkillRefs = [
      { source: "vercel/ai", skillName: "ai-sdk" },
    ];

    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-1",
          sandboxType: "boxd",
        }),
      }),
    );

    if (!response.ok) throw new Error(await response.text());
    expect(response.ok).toBe(true);
    expect(execCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'printf %s "$HOME"' }),
        expect.objectContaining({
          command:
            "HOME='/root' npx skills add 'vercel/ai' --skill 'ai-sdk' --agent amp -g -y --copy",
        }),
      ]),
    );
  });

  test("rejects unsupported sandbox types", async () => {
    const { POST } = await routeModulePromise;

    const request = new Request("http://localhost/api/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "session-1",
        sandboxType: "invalid",
      }),
    });

    const response = await POST(request);
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Invalid sandbox type");
    expect(connectConfigs).toHaveLength(0);
    expect(kickCalls).toHaveLength(0);
  });
});
