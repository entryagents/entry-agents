import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";
import * as realGithubUrls from "@/lib/github/urls";
import * as realGithubApp from "@/lib/github/app";
import * as realR2Workspace from "@/lib/sandbox/r2-workspace";
import * as realR2SandboxIO from "@/lib/sandbox/r2-sandbox-io";
import * as realCreditLedger from "@/lib/billing/credit-ledger";
import * as realDbUsers from "@/lib/db/users";
import * as realSandbox from "@entry-agents/sandbox";
import * as realDbSessions from "@/lib/db/sessions";
import { DEFAULT_SANDBOX_TIMEOUT_MS } from "@/lib/sandbox/config";
import {
  assessSandboxAdmission,
  type AdmissionQueueRow,
} from "@/lib/sandbox/admission-policy";
import {
  SandboxCapacityQueuedError,
  SandboxAdmissionCancelledError,
  SandboxAdmissionRecoveryRequiredError,
} from "@/lib/sandbox/admission-errors";
import { getSandboxPlanPolicy } from "@/lib/billing/sandbox-limits";
import type { SandboxAdmissionReservation } from "@/lib/db/sandbox-admissions";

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
  sandboxState: {
    type: "boxd" | "modal" | "novita";
    machineName?: string;
    machineId?: string;
    sandboxId?: string;
  } | null;
  status?: string;
  lifecycleState?: string | null;
  sandboxProvisioningRunId?: string | null;
  updatedAt?: Date;
  snapshotUrl?: string;
  snapshotCreatedAt?: Date;
  snapshotSizeBytes?: number;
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
    machineId?: string;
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
    lightweight?: boolean;
    timeout?: number;
    vcpus?: number;
    boxdAllocationEvidence?: import("@entry-agents/sandbox").ConnectOptions["boxdAllocationEvidence"];
  };
}

const kickCalls: KickCall[] = [];
let onLifecycleKick: (() => Promise<void>) | undefined;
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
const stopCalls: string[] = [];
const restoreCalls: unknown[] = [];
const archivePreflightCalls: unknown[] = [];
let archiveAvailable = true;
let discoveredArchiveConfigured = false;
let discoveredArchivePresent = true;
let discoveredPreflightError = false;
const discoveredPreflightCalls: unknown[] = [];
const buildFixtureArchiveKey = realR2Workspace.buildWorkspaceArchiveKey;
let restoreFailure:
  | "empty"
  | "head"
  | "download"
  | "checksum"
  | "extract"
  | null = null;
let allUserSessions: TestSessionRecord[] = [];
let busyRows: Array<{
  sessionId: string;
  status: string;
  activeStreamId: string | null;
}> = [];
let archiveDuringProvisioning = false;
let changeWorkspaceDuringConnect = false;
let connectErrorOnce: Error | null = null;
let queueRows: AdmissionQueueRow[] = [];
const dispatchReceipts = new Map<
  string,
  {
    phase: "reserved" | "dispatching" | "candidate-returned";
    machineId?: string;
  }
>();
const dispatchEvents: string[] = [];
function assertFixtureOwner(r: SandboxAdmissionReservation) {
  if (
    r.token !== "owner" ||
    r.sessionId !== sessionRecord.id ||
    r.expectedLifecycleVersion !== sessionRecord.lifecycleVersion ||
    !queueRows.some((row) => row.id === r.id && row.status === "reserved")
  )
    throw new Error("invalid owner");
}
const admissionWorkerKicks: Array<{ sessionId: string; queueId: string }> = [];
let testPlan: import("@/lib/billing/plans").PlanId = "free";
let testIsAdmin = true;

let boundStatus: "running" | "completed" | "unknown" = "running";
let boundObservations = 0;
let admissionReads: Array<{ userId: string; sessionId: string }> = [];
let queueOwners = new Map<string, string>();
let onAdmissionRead: (() => void) | undefined;
const realWorkflowApi = await import("workflow/api");
mock.module("workflow/api", () => ({
  ...realWorkflowApi,
  getRun: () => ({
    get returnValue() {
      throw new Error("read-only status check must not hydrate payload");
    },
    get status() {
      boundObservations++;
      if (boundStatus === "unknown")
        throw new Error("synthetic transport unavailable");
      return boundStatus;
    },
  }),
}));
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
    select: (fields?: Record<string, unknown>) => {
      const query = Object.assign(
        Promise.resolve(fields && "activeStreamId" in fields ? busyRows : []),
        {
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
        },
      );
      return query;
    },
  },
}));
mock.module("@/lib/db/users", () => ({
  ...realDbUsers,
  isUserAdmin: async () => testIsAdmin,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  ...realCreditLedger,
  getUserBillingState: async () => ({ plan: testPlan }),
}));
mock.module("@/lib/sandbox/r2-sandbox-io", () => ({
  ...realR2SandboxIO,
  checkRecordedR2Archive: async (params: unknown) => {
    archivePreflightCalls.push(params);
    return { available: archiveAvailable };
  },
  checkDiscoveredR2Archive: async (
    params: Parameters<typeof realR2Workspace.buildWorkspaceArchiveKey>[0],
  ) => {
    if (!discoveredArchiveConfigured) return { configured: false };
    discoveredPreflightCalls.push(params);
    if (discoveredPreflightError) throw new Error("Fixture HEAD unavailable");
    return {
      configured: true,
      snapshotUrl: `r2:${buildFixtureArchiveKey(params)}`,
      available: discoveredArchivePresent,
    };
  },
  restoreSandboxWorkspaceFromR2: async (params: unknown) => {
    restoreCalls.push(params);
    if (restoreFailure === "empty") return { restored: false, bytes: 0 };
    if (restoreFailure) throw new Error(`fixture ${restoreFailure} failure`);
    return { restored: true, bytes: 100 };
  },
}));
mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatsBySessionId: async () => [],
  getSessionsByUserId: async () => allUserSessions,
  updateSessionIfNotArchived: async (
    sessionId: string,
    patch: Record<string, unknown>,
  ) => {
    updateCalls.push({ sessionId, patch });
    return archiveDuringProvisioning ? null : { ...sessionRecord, ...patch };
  },
  getSessionById: async (id: string) =>
    id === sessionRecord.id
      ? sessionRecord
      : (allUserSessions.find((s) => s.id === id) ?? null),
  updateSession: async (sessionId: string, patch: Record<string, unknown>) => {
    updateCalls.push({ sessionId, patch });
    return {
      ...sessionRecord,
      ...patch,
    };
  },
}));

// Storage integration is tested separately; this route harness exercises the
// actual provisioning and pure queue policy against mocked provider IO.
mock.module("@/lib/db/sandbox-admissions", () => ({
  sandboxAdmissionWorkspaceFingerprint: () => "fixture-fingerprint",
  sandboxWorkspacePublicationFence: (record: TestSessionRecord) => ({
    sessionId: record.id,
    userId: record.userId,
    expectedLifecycleVersion: record.lifecycleVersion,
    expectedRuntimeHandle: record.sandboxState?.machineId
      ? `boxd:${record.sandboxState.machineId}`
      : null,
    workspaceFingerprint: "fixture-fingerprint",
  }),
  publishExistingSandbox: async (
    fence: { sessionId: string; expectedLifecycleVersion: number },
    patch: Record<string, unknown>,
  ) => {
    if (archiveDuringProvisioning) {
      sessionRecord = { ...sessionRecord, status: "archived" };
      return undefined;
    }
    if (fence.expectedLifecycleVersion !== sessionRecord.lifecycleVersion)
      return undefined;
    updateCalls.push({ sessionId: fence.sessionId, patch });
    return { ...sessionRecord, ...patch };
  },
  requestSandboxAdmission: async (input: {
    userId: string;
    sessionId: string;
    requestedVcpus: number;
    machineName: string;
    expectedQueueId?: string;
  }) => {
    let row = queueRows.find((r) => r.sessionId === input.sessionId);
    if (input.expectedQueueId && row?.id !== input.expectedQueueId)
      throw new SandboxAdmissionCancelledError();
    if (!row) {
      row = {
        id: `q-${input.sessionId}`,
        sessionId: input.sessionId,
        sequence: queueRows.length + 1,
        status: "waiting",
        requestedVcpus: input.requestedVcpus,
        expiresAt: new Date(Date.now() + 60_000),
      };
      queueRows.push(row);
    }
    const plan = getSandboxPlanPolicy(testPlan);
    const decision = assessSandboxAdmission({
      now: new Date(),
      requestId: row.id,
      rows: queueRows,
      physicalSessions: allUserSessions.map((s) => ({
        id: s.id,
        handle: s.sandboxState?.machineId ?? s.sandboxState?.sandboxId ?? null,
        vcpus: 1,
        hasLegacyWriter: false,
      })),
      maxVms: plan.maxConcurrentActiveVms,
      maxVcpus: plan.maxConcurrentVcpus,
    });
    if (decision.status === "uncertain")
      throw new SandboxAdmissionRecoveryRequiredError();
    if (decision.status !== "admit")
      throw new SandboxCapacityQueuedError(
        row.id,
        "position" in decision ? (decision.position ?? 0) : 0,
      );
    row.status = "reserved";
    dispatchReceipts.set(row.id, { phase: "reserved" });
    return {
      id: row.id,
      token: "owner",
      userId: input.userId,
      sessionId: input.sessionId,
      machineName: input.machineName,
      requestedVcpus: input.requestedVcpus,
      expectedLifecycleVersion: sessionRecord.lifecycleVersion,
      expectedRuntimeHandle: null,
      workspaceFingerprint: "fixture-fingerprint",
    };
  },
  assertSandboxAdmissionOwner: async (r: SandboxAdmissionReservation) =>
    assertFixtureOwner(r),
  beginSandboxAllocationDispatch: async (r: SandboxAdmissionReservation) => {
    assertFixtureOwner(r);
    if (dispatchReceipts.get(r.id)?.phase !== "reserved")
      throw new Error("dispatch unavailable");
    dispatchReceipts.set(r.id, { phase: "dispatching" });
    dispatchEvents.push("dispatch");
  },
  recordSandboxAllocationCandidate: async (
    r: SandboxAdmissionReservation,
    candidate: { machineId: string; machineName: string },
  ) => {
    if (
      r.token !== "owner" ||
      candidate.machineName !== r.machineName ||
      dispatchReceipts.get(r.id)?.phase !== "dispatching"
    )
      throw new Error("candidate unavailable");
    dispatchReceipts.set(r.id, {
      phase: "candidate-returned",
      machineId: candidate.machineId,
    });
    dispatchEvents.push("candidate");
    assertFixtureOwner(r);
  },
  publishSandboxAdmission: async (
    r: SandboxAdmissionReservation,
    patch: Record<string, unknown>,
  ) => {
    const receipt = dispatchReceipts.get(r.id);
    const state = patch.sandboxState as { machineId?: string } | undefined;
    if (
      archiveDuringProvisioning ||
      receipt?.phase !== "candidate-returned" ||
      receipt.machineId !== state?.machineId
    )
      return undefined;
    dispatchEvents.push("publish");
    queueRows = queueRows.filter((row) => row.id !== r.id);
    dispatchReceipts.delete(r.id);
    updateCalls.push({ sessionId: r.sessionId, patch });
    return { ...sessionRecord, ...patch };
  },
  releaseUndispatchedSandboxAdmission: async (
    r: SandboxAdmissionReservation,
  ) => {
    queueRows = queueRows.filter((row) => row.id !== r.id);
  },
  markSandboxAdmissionUncertain: async (r: SandboxAdmissionReservation) => {
    const row = queueRows.find((row) => row.id === r.id);
    if (row) row.status = "uncertain";
  },
  getSandboxAdmissionBySessionId: async (input: {
    userId: string;
    sessionId: string;
  }) => {
    admissionReads.push(input);
    const valid = queueRows.filter(
      (r) =>
        (queueOwners.get(r.id) ?? "user-1") === input.userId &&
        (r.status !== "waiting" || r.expiresAt.getTime() > Date.now()),
    );
    const row = valid.find((r) => r.sessionId === input.sessionId);
    const admission = row
      ? {
          ...row,
          queueId: row.id,
          position:
            row.status === "waiting"
              ? valid.filter(
                  (r) => r.status === "waiting" && r.sequence <= row.sequence,
                ).length
              : 0,
        }
      : null;
    onAdmissionRead?.();
    return admission;
  },
  cancelSandboxAdmission: async (input: {
    sessionId: string;
    queueId: string;
  }) => {
    const row = queueRows.find(
      (r) =>
        r.id === input.queueId &&
        r.sessionId === input.sessionId &&
        r.status === "waiting",
    );
    if (!row) return false;
    queueRows = queueRows.filter((r) => r !== row);
    return true;
  },
}));
mock.module("@/lib/sandbox/provisioning-kick", () => ({
  kickSandboxProvisioningWorkflow: async (
    sessionId: string,
    queueId: string,
  ) => {
    admissionWorkerKicks.push({ sessionId, queueId });
    return { status: "started", runId: "mock-queue-worker" };
  },
}));

mock.module("@/lib/sandbox/lifecycle-kick", () => ({
  kickSandboxLifecycleWorkflow: async (input: KickCall) => {
    kickCalls.push(input);
    await onLifecycleKick?.();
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
    const hooks = config.options?.boxdAllocationEvidence;
    if (config.options?.createIfMissing) {
      if (!hooks) throw new Error("missing durable dispatch hooks");
      await hooks.beforeCreate({
        explicitEndpoint: null,
        accountDigest: null,
        clusterZone: null,
        organizationScope: "implicit-unverified",
      });
    }
    if (changeWorkspaceDuringConnect) {
      sessionRecord = {
        ...sessionRecord,
        lifecycleVersion: sessionRecord.lifecycleVersion + 1,
        sandboxState: {
          type: "boxd",
          machineId: "new-owner-vm",
          machineName: "new-owner-name",
        },
      };
    }
    if (connectErrorOnce) {
      const error = connectErrorOnce;
      connectErrorOnce = null;
      throw error;
    }
    if (hooks) {
      const machineName = config.state.machineName!;
      await hooks.afterCreate({
        machineId: `vm-${machineName}`,
        machineName,
        observedVcpus: config.options?.vcpus ?? null,
        observedMemoryBytes: null,
        organizationDigest: null,
        organizationScope: "unknown",
      });
    }

    return {
      currentBranch: "main",
      workingDirectory: "/workspace",
      getState: () => ({
        type: "boxd" as const,
        machineName: config.state.machineName ?? "entry-session",
        machineId: config.state.machineId ?? `vm-${config.state.machineName}`,
        ...(config.options?.vcpus
          ? { allocatedVcpus: config.options.vcpus }
          : {}),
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
      stop: async () => {
        stopCalls.push(config.state.machineId ?? "new");
      },
    };
  },
}));

const routeModulePromise = import("./route");

describe("/api/sandbox lifecycle kicks", () => {
  beforeEach(() => {
    boundStatus = "running";
    boundObservations = 0;
    admissionReads = [];
    queueOwners = new Map();
    onAdmissionRead = undefined;
    revokedTokens.length = 0;
    kickCalls.length = 0;
    onLifecycleKick = undefined;
    updateCalls.length = 0;
    connectConfigs.length = 0;
    writeFileCalls.length = 0;
    execCalls.length = 0;
    dotenvSyncCalls.length = 0;
    stopCalls.length = 0;
    restoreCalls.length = 0;
    archivePreflightCalls.length = 0;
    archiveAvailable = true;
    discoveredArchiveConfigured = false;
    discoveredArchivePresent = true;
    discoveredPreflightError = false;
    discoveredPreflightCalls.length = 0;
    restoreFailure = null;
    allUserSessions = [];
    busyRows = [];
    archiveDuringProvisioning = false;
    changeWorkspaceDuringConnect = false;
    connectErrorOnce = null;
    queueRows = [];
    dispatchReceipts.clear();
    dispatchEvents.length = 0;
    admissionWorkerKicks.length = 0;
    testPlan = "free";
    testIsAdmin = true;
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
      updatedAt: new Date(1000),
      sandboxState: { type: "boxd" },
      vercelProjectId: "project-1",
      vercelProjectName: "entry-agents-web",
      vercelTeamId: "team-1",
      globalSkillRefs: [],
    };
  });

  test("explicit workspace create cannot bypass a live or unverifiable provisioning claim", async () => {
    const { POST } = await routeModulePromise;
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    sessionRecord.lifecycleState = "provisioning";
    for (const status of ["running", "unknown"] as const) {
      boundStatus = status;
      const response = await POST(
        new Request("http://localhost/api/sandbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: sessionRecord.id }),
        }),
      );
      expect(response.status).toBe(409);
      expect(connectConfigs).toHaveLength(0);
      expect(queueRows).toHaveLength(0);
      expect(sessionRecord.sandboxProvisioningRunId).toBe("bound-run");
    }
    expect(boundObservations).toBe(2);
  });

  test("explicit workspace create retains terminal bound claim without allocation", async () => {
    const { POST } = await routeModulePromise;
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    sessionRecord.lifecycleState = "provisioning";
    boundStatus = "completed";
    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionRecord.id }),
      }),
    );
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_RECOVERY_REQUIRED");
    expect(boundObservations).toBe(1);
    expect(sessionRecord.sandboxProvisioningRunId).toBe("bound-run");
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toHaveLength(0);
    expect(queueRows).toHaveLength(0);
    expect(admissionWorkerKicks).toHaveLength(0);
  });

  function liveQueuedClaim() {
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    sessionRecord.lifecycleState = "provisioning";
    boundStatus = "running";
    const waiting: AdmissionQueueRow = {
      id: "owned-queue",
      sessionId: sessionRecord.id,
      sequence: 2,
      status: "waiting",
      requestedVcpus: 1,
      expiresAt: new Date(Date.now() + 60_000),
    };
    queueRows = [
      {
        ...waiting,
        id: "earlier-queue",
        sessionId: "earlier-chat",
        sequence: 1,
      },
      waiting,
    ];
    return waiting;
  }

  async function retryQueue(queueId?: string) {
    const { POST } = await routeModulePromise;
    return POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionRecord.id, queueId }),
      }),
    );
  }

  function expectNoQueueSideEffects() {
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toHaveLength(0);
    expect(admissionWorkerKicks).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  }

  test("live exact waiting queue returns truthful 202 and position without another worker or allocation", async () => {
    liveQueuedClaim();
    const before = structuredClone(queueRows);
    for (const queueId of ["owned-queue", undefined]) {
      const response = await retryQueue(queueId);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        status: "waiting",
        code: "SANDBOX_CAPACITY_WAITING",
        queueId: "owned-queue",
        position: 2,
      });
    }
    expect(admissionReads).toEqual([
      { userId: "user-1", sessionId: sessionRecord.id },
      { userId: "user-1", sessionId: sessionRecord.id },
    ]);
    expect(queueRows).toEqual(before);
    expectNoQueueSideEffects();
  });

  test("missing, expired, mismatched, reserved, uncertain or foreign admission never synthesizes a waiting response", async () => {
    for (const cause of [
      "missing",
      "expired",
      "mismatch",
      "reserved",
      "uncertain",
      "foreign",
      "other-session",
    ] as const) {
      const waiting = liveQueuedClaim();
      queueOwners.clear();
      let requested = waiting.id;
      if (cause === "missing") queueRows = [];
      if (cause === "expired") waiting.expiresAt = new Date(0);
      if (cause === "mismatch") requested = "earlier-queue";
      if (cause === "reserved" || cause === "uncertain") waiting.status = cause;
      if (cause === "foreign") queueOwners.set(waiting.id, "another-user");
      if (cause === "other-session") waiting.sessionId = "another-session";
      const before = structuredClone(queueRows);
      expect((await retryQueue(requested)).status).toBe(409);
      expect(queueRows).toEqual(before);
      expectNoQueueSideEffects();
    }
  });

  test("verified admin cannot use a different owner's Create or live queue; original owner-only mutation scope is retained", async () => {
    const waiting = liveQueuedClaim();
    sessionRecord.userId = "another-owner";
    queueOwners.set(waiting.id, sessionRecord.userId);
    // Exercise the real generic authorization helper: admin access to the
    // session exists, but direct provisioning has a stricter owner contract.
    const { requireOwnedSession } =
      await import("@/app/api/sessions/_lib/session-context");
    expect(
      (
        await requireOwnedSession({
          userId: "user-1",
          sessionId: sessionRecord.id,
        })
      ).ok,
    ).toBe(true);
    for (const queueId of [waiting.id, undefined]) {
      const response = await retryQueue(queueId);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Forbidden" });
    }
    expect(boundObservations).toBe(0);
    expect(admissionReads).toHaveLength(0);
    expectNoQueueSideEffects();
    // A non-admin caller is still rejected by the generic ownership helper.
    testIsAdmin = false;
    expect(
      (
        await requireOwnedSession({
          userId: "user-1",
          sessionId: sessionRecord.id,
        })
      ).ok,
    ).toBe(false);
    expect((await retryQueue(waiting.id)).status).toBe(403);
    expect(boundObservations).toBe(0);
    expect(admissionReads).toHaveLength(0);
    expectNoQueueSideEffects();
  });

  test("cross-owner admin cannot request fresh provisioning even without a claim", async () => {
    sessionRecord.userId = "another-owner";
    const response = await retryQueue();
    expect(response.status).toBe(403);
    expect(boundObservations).toBe(0);
    expect(admissionReads).toHaveLength(0);
    expectNoQueueSideEffects();
  });

  test("terminal and unknown bound claims retain even a matching waiting row and never inspect its queue", async () => {
    const waiting = liveQueuedClaim();
    for (const status of ["completed", "unknown"] as const) {
      boundStatus = status;
      expect((await retryQueue(waiting.id)).status).toBe(409);
    }
    expect(admissionReads).toHaveLength(0);
    expect(queueRows).toContain(waiting);
    expectNoQueueSideEffects();
  });

  test("a waiting row cannot report pending for a changed or archived workflow owner", async () => {
    const changeOwner = (change: string) => () => {
      if (change === "replacement")
        sessionRecord.sandboxProvisioningRunId = "new-owner";
      if (change === "archived") sessionRecord.status = "archived";
      if (change === "active") sessionRecord.lifecycleState = "active";
    };
    for (const change of ["replacement", "archived", "active"] as const) {
      sessionRecord.status = "running";
      const waiting = liveQueuedClaim();
      onAdmissionRead = changeOwner(change);
      expect((await retryQueue(waiting.id)).status).toBe(409);
      expectNoQueueSideEffects();
    }
  });

  test("central provisioning refuses reserved personal state without reading or changing a workspace", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    for (const lifecycleState of [
      "active",
      "hibernated",
      "provisioning",
    ] as const) {
      sessionRecord.lifecycleState = lifecycleState;
      sessionRecord.sandboxState = {
        type: "boxd",
        machineId: "fixture",
        machineName: "fixture",
        personalWorkspace: null,
      } as typeof sessionRecord.sandboxState;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toThrow("Personal workspace requires scoped recovery");
    }
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  test("central provisioning refuses retained claims outside the exact workflow owner", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    for (const lifecycleState of ["provisioning", "hibernated"] as const) {
      sessionRecord.lifecycleState = lifecycleState;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toThrow("No replacement workspace was started");
      await expect(
        provisionSessionSandbox({
          sessionId: sessionRecord.id,
          provisioningRunId: "wrong-run",
        }),
      ).rejects.toThrow("No replacement workspace was started");
    }
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.sandboxProvisioningRunId).toBe("bound-run");
  });

  test("verified active reconnect with a retained claim cannot allocate or wake a replacement", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.lifecycleState = "active";
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    sessionRecord.sandboxState = {
      type: "boxd",
      machineId: "existing-vm",
      machineName: "entry-existing-vm",
    };
    connectErrorOnce = new Error("fixture unavailable");
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("fixture unavailable");
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.state.machineId).toBe("existing-vm");
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
    expect(connectConfigs[0]?.options?.resume).toBe(false);
    expect(connectConfigs[0]?.options?.lightweight).toBe(true);
    expect(dispatchEvents).toHaveLength(0);
    expect(sessionRecord.sandboxProvisioningRunId).toBe("bound-run");
  });

  test("legitimate exact owned provisioning and active reconnect remain usable", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxProvisioningRunId = "bound-run";
    sessionRecord.lifecycleState = "provisioning";
    await provisionSessionSandbox({
      sessionId: sessionRecord.id,
      provisioningRunId: "bound-run",
    });
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(true);
    expect(dispatchEvents).toContain("dispatch");
    // A separate already active workspace with retained claim can reconnect
    // without touching the claim or launching lifecycle work.
    sessionRecord.lifecycleState = "active";
    sessionRecord.sandboxProvisioningRunId = "historical-claim";
    sessionRecord.sandboxState = {
      type: "boxd",
      machineName: "entry-existing-vm",
      machineId: "existing-vm",
    };
    const kicksBefore = kickCalls.length;
    connectConfigs.length = 0;
    dispatchEvents.length = 0;
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
    expect(dispatchEvents).toHaveLength(0);
    expect(kickCalls).toHaveLength(kicksBefore);
    expect(sessionRecord.sandboxProvisioningRunId).toBe("historical-claim");
  });

  test("unclaimed retained physical handle still allows explicit wake without allocation", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.lifecycleState = "hibernated";
    sessionRecord.sandboxState = {
      type: "boxd",
      machineId: "stopped-existing-vm",
      machineName: "entry-existing-vm",
    };
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.state.machineId).toBe("stopped-existing-vm");
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
    expect(connectConfigs[0]?.options?.resume).toBe(true);
    expect(dispatchEvents).toHaveLength(0);
  });

  test.each([true, false])(
    "a new compatible chat attaches without restarting or restoring over an active workspace (recorded = %s)",
    async (recorded) => {
      const { provisionSessionSandbox } =
        await import("@/lib/sandbox/provisioning");
      discoveredArchiveConfigured = true;
      // The reused workspace route must never perform deterministic discovery.
      sessionRecord.snapshotUrl = recorded ? "r2:old-snapshot" : undefined;
      sessionRecord.snapshotCreatedAt = recorded ? new Date() : undefined;
      const old = {
        ...sessionRecord,
        id: "old-chat",
        status: "running",
        sandboxState: {
          type: "boxd" as const,
          machineName: "old-machine",
          machineId: "physical-live",
        },
      };
      allUserSessions = [old, sessionRecord];
      busyRows = [
        {
          sessionId: "old-chat",
          status: "sleeping",
          activeStreamId: "existing-run",
        },
      ];
      await provisionSessionSandbox({ sessionId: sessionRecord.id });
      expect(connectConfigs).toHaveLength(1);
      expect(connectConfigs[0]?.state.machineId).toBe("physical-live");
      expect(connectConfigs[0]?.options?.lightweight).toBe(true);
      expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
      expect(discoveredPreflightCalls).toHaveLength(0);
      expect(restoreCalls).toHaveLength(0);
      expect(stopCalls).toHaveLength(0);
    },
  );

  test("failed reuse of an active legacy workspace never clears its source or creates a replacement", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxState = { type: "modal" };
    const old = {
      ...sessionRecord,
      id: "old-chat",
      status: "running",
      sandboxState: { type: "modal" as const, sandboxId: "legacy-live" },
    };
    allUserSessions = [old, sessionRecord];
    busyRows = [
      { sessionId: old.id, status: "running", activeStreamId: "existing-run" },
    ];
    connectErrorOnce = new Error("provider attach temporarily unavailable");
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("provider attach temporarily unavailable");
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
    expect(
      updateCalls.filter((call) => call.sessionId === old.id),
    ).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
  });

  test("retained retired provider handles cannot silently migrate to fresh Boxd", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    for (const type of ["modal", "novita"] as const) {
      const retained = { type, sandboxId: `retained-${type}` };
      expect(
        await realSandbox.requireSandboxProvider(type).buildProvisionState({
          existing: retained,
          sessionId: sessionRecord.id,
        }),
      ).toMatchObject({ type: "boxd" });
      sessionRecord.sandboxState = retained;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toThrow("Retained legacy workspace requires verified recovery");
      expect(sessionRecord.sandboxState).toEqual(retained);
    }
    expect(connectConfigs).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(restoreCalls).toHaveLength(0);
  });

  test("reconnecting a known Boxd handle does not request creation on failure", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxState = {
      type: "boxd",
      machineId: "existing-vm",
      machineName: "entry-existing-vm",
    };
    connectErrorOnce = new Error("temporary lookup failure");
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("temporary lookup failure");
    expect(connectConfigs).toHaveLength(1);
    expect(connectConfigs[0]?.state.machineId).toBe("existing-vm");
    expect(connectConfigs[0]?.options?.createIfMissing).toBe(false);
    expect(updateCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
  });

  test("known workspace reconnect cannot overwrite a newer lifecycle or machine after provider await", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxState = {
      type: "boxd",
      machineId: "old-vm",
      machineName: "old-name",
    };
    changeWorkspaceDuringConnect = true;
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("Workspace changed");
    expect(updateCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(sessionRecord.sandboxState?.machineId).toBe("new-owner-vm");
  });
  function setRecordedArchive() {
    sessionRecord.sandboxState = null;
    sessionRecord.snapshotUrl =
      "r2:workspaces/user-1/sessions/session-1/verified/previous/archive.tar.gz#sha256=" +
      "a".repeat(64);
    sessionRecord.snapshotCreatedAt = new Date();
    sessionRecord.snapshotSizeBytes = 100;
    return sessionRecord.snapshotUrl;
  }

  test("missing recorded archive never allocates or reserves a replacement", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    const snapshotUrl = setRecordedArchive();
    archiveAvailable = false;
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("Saved workspace could not be restored");
    expect(archivePreflightCalls).toEqual([
      {
        snapshotUrl,
        expectedUserId: sessionRecord.userId,
        expectedBytes: 100,
      },
    ]);
    expect(queueRows).toHaveLength(0);
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toEqual([]);
    expect(restoreCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.snapshotUrl).toBe(snapshotUrl);
  });

  test.each(["empty", "download", "checksum", "extract"] as const)(
    "recorded archive %s after creation preserves candidate receipt and refuses a duplicate",
    async (failure) => {
      const { provisionSessionSandbox } =
        await import("@/lib/sandbox/provisioning");
      const snapshotUrl = setRecordedArchive();
      restoreFailure = failure;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toThrow("Saved workspace could not be restored");
      const row = queueRows[0]!;
      expect(queueRows).toHaveLength(1);
      expect(row.status).toBe("uncertain");
      expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
      const receipt = dispatchReceipts.get(row.id);
      expect(receipt).toEqual({
        phase: "candidate-returned",
        machineId: `vm-${connectConfigs[0]?.state.machineName}`,
      });
      expect(restoreCalls).toHaveLength(1);
      expect(archivePreflightCalls).toHaveLength(1);
      expect(connectConfigs).toHaveLength(1);
      expect(updateCalls).toHaveLength(0);
      expect(kickCalls).toHaveLength(0);
      expect(stopCalls).toHaveLength(0);
      expect(sessionRecord.snapshotUrl).toBe(snapshotUrl);
      expect(sessionRecord.snapshotSizeBytes).toBe(100);
      expect(sessionRecord.sandboxState).toBeNull();
      restoreFailure = null;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toBeInstanceOf(SandboxAdmissionRecoveryRequiredError);
      expect(connectConfigs).toHaveLength(1);
      expect(restoreCalls).toHaveLength(1);
      expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
      expect(dispatchReceipts.get(row.id)).toEqual(receipt);
      expect(queueRows).toHaveLength(1);
      expect(updateCalls).toHaveLength(0);
      expect(stopCalls).toHaveLength(0);
    },
  );

  test("healthy recorded archive publishes only after successful restore", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    const snapshotUrl = setRecordedArchive();
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(archivePreflightCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(1);
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
    expect(queueRows).toHaveLength(0);
    expect(updateCalls[0]?.patch.snapshotUrl).toBe(snapshotUrl);
    expect(updateCalls[0]?.patch.sandboxState).toMatchObject({
      machineId: `vm-${connectConfigs[0]?.state.machineName}`,
    });
  });

  function discoverLegacyArchive() {
    discoveredArchiveConfigured = true;
    sessionRecord.sandboxState = null;
    sessionRecord.snapshotUrl = undefined;
    sessionRecord.snapshotSizeBytes = undefined;
    sessionRecord.snapshotCreatedAt = undefined;
    return "r2:workspaces/user-1/sessions/session-1/workspace.tar.gz";
  }

  test("discovery outage fails before candidate admission or allocation", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    discoverLegacyArchive();
    discoveredPreflightError = true;
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("Workspace backup could not be verified");
    expect(discoveredPreflightCalls).toHaveLength(1);
    expect(queueRows).toHaveLength(0);
    expect(connectConfigs).toHaveLength(0);
    expect(dispatchEvents).toHaveLength(0);
    expect(restoreCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  test.each(["head", "download", "checksum", "extract", "empty"] as const)(
    "unrecorded deterministic archive %s failure cannot publish a fresh workspace",
    async (failure) => {
      const { provisionSessionSandbox } =
        await import("@/lib/sandbox/provisioning");
      const snapshotUrl = discoverLegacyArchive();
      restoreFailure = failure;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toThrow("Workspace backup could not be verified");
      expect(restoreCalls).toEqual([
        expect.objectContaining({
          snapshotUrl,
          expectedUserId: sessionRecord.userId,
        }),
      ]);
      expect(queueRows).toHaveLength(1);
      expect(queueRows[0]?.status).toBe("uncertain");
      expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
      expect(updateCalls).toHaveLength(0);
      expect(kickCalls).toHaveLength(0);
      expect(stopCalls).toHaveLength(0);
      expect(sessionRecord.snapshotUrl).toBeUndefined();
      expect(sessionRecord.sandboxState).toBeNull();

      restoreFailure = null;
      await expect(
        provisionSessionSandbox({ sessionId: sessionRecord.id }),
      ).rejects.toBeInstanceOf(SandboxAdmissionRecoveryRequiredError);
      expect(connectConfigs).toHaveLength(1);
      expect(restoreCalls).toHaveLength(1);
      expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
    },
  );

  test("explicit workspace create reports failed backup verification without publishing", async () => {
    const { POST } = await routeModulePromise;
    discoverLegacyArchive();
    restoreFailure = "download";
    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionRecord.id }),
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error:
        "Workspace backup could not be verified. No replacement workspace was published.",
    });
    expect(queueRows[0]?.status).toBe("uncertain");
    expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
    expect(updateCalls).toHaveLength(0);
  });

  test("confirmed absence of an unrecorded backup still creates a new workspace", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    discoverLegacyArchive();
    discoveredArchivePresent = false;
    restoreFailure = "empty";
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(restoreCalls).toHaveLength(1);
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
    expect(queueRows).toHaveLength(0);
    expect(updateCalls[0]?.patch.snapshotUrl).toBeNull();
  });

  test("an initially absent archive which appears before restore is restored", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    const snapshotUrl = discoverLegacyArchive();
    discoveredArchivePresent = false;
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(restoreCalls).toHaveLength(1);
    expect(updateCalls[0]?.patch.snapshotUrl).toBe(snapshotUrl);
  });

  test("initial absence followed by restore transport failure cannot publish blank workspace", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    discoverLegacyArchive();
    discoveredArchivePresent = false;
    restoreFailure = "head";
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("Workspace backup could not be verified");
    expect(queueRows[0]?.status).toBe("uncertain");
    expect(updateCalls).toHaveLength(0);
  });

  test("healthy deterministic backup restores and publishes its exact discovered pointer", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    const snapshotUrl = discoverLegacyArchive();
    await provisionSessionSandbox({ sessionId: sessionRecord.id });
    expect(restoreCalls).toHaveLength(1);
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
    expect(queueRows).toHaveLength(0);
    expect(updateCalls[0]?.patch.snapshotUrl).toBe(snapshotUrl);
  });

  test("new provider candidate records exact receipt but cannot publish after ownership changes", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    sessionRecord.sandboxState = null;
    changeWorkspaceDuringConnect = true;
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("invalid owner");
    expect(dispatchEvents).toEqual(["dispatch", "candidate"]);
    expect(queueRows[0]?.status).toBe("uncertain");
    expect(dispatchReceipts.get(queueRows[0]!.id)?.phase).toBe(
      "candidate-returned",
    );
    expect(updateCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
  });
  test("archiving a newly attached chat while provisioning never stops its existing source VM", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    archiveDuringProvisioning = true;
    allUserSessions = [
      {
        ...sessionRecord,
        id: "old-chat",
        status: "running",
        sandboxState: {
          type: "boxd",
          machineName: "old-machine",
          machineId: "physical-live",
        },
      },
      sessionRecord,
    ];
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("archived during sandbox provisioning");
    expect(connectConfigs[0]?.state.machineId).toBe("physical-live");
    expect(stopCalls).toHaveLength(0);
  });

  test("Sprint new project with an existing live stream refuses before connecting or stopping a VM", async () => {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    testPlan = "sprint_weekly";
    sessionRecord = {
      ...sessionRecord,
      repoOwner: "owner",
      repoName: "new",
      branch: "main",
    };
    allUserSessions = [
      {
        ...sessionRecord,
        id: "old-chat",
        repoName: "old",
        status: "running",
        sandboxState: {
          type: "boxd",
          machineName: "old-machine",
          machineId: "physical-live",
        },
      },
      sessionRecord,
    ];
    busyRows = [
      {
        sessionId: "old-chat",
        status: "idle",
        activeStreamId: "durable-live-run",
      },
    ];
    await expect(
      provisionSessionSandbox({ sessionId: sessionRecord.id }),
    ).rejects.toThrow("SANDBOX_CAPACITY_WAITING");
    expect(connectConfigs).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
  });

  test("full capacity queues without attempting unsafe idle VM deletion", async () => {
    const { POST } = await routeModulePromise;
    testPlan = "sprint_weekly";
    sessionRecord = {
      ...sessionRecord,
      repoOwner: "owner",
      repoName: "new",
      branch: "main",
    };
    allUserSessions = [
      {
        ...sessionRecord,
        id: "idle-old",
        repoName: "old",
        status: "active",
        sandboxState: {
          type: "boxd" as const,
          machineId: "idle-not-canary",
          machineName: "entry-idle",
        },
      },
      sessionRecord,
    ];
    const previousFlag = process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
    delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
    try {
      const response = await POST(
        new Request("http://localhost/api/sandbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: sessionRecord.id,
            sandboxType: "boxd",
          }),
        }),
      );
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        code: "SANDBOX_CAPACITY_WAITING",
        queueId: "q-session-1",
        position: 1,
      });
      expect(connectConfigs).toHaveLength(0);
      expect(stopCalls).toHaveLength(0);
      expect(updateCalls).toHaveLength(0);
    } finally {
      if (previousFlag === undefined)
        delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
      else process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = previousFlag;
    }
  });

  test("Builder fourth workspace returns durable 202 and never touches three live VMs", async () => {
    const { POST } = await routeModulePromise;
    testPlan = "builder_monthly";
    sessionRecord = {
      ...sessionRecord,
      repoOwner: "owner",
      repoName: "new",
      branch: "main",
    };
    const active = [1, 2, 3].map<TestSessionRecord>((n) => ({
      ...sessionRecord,
      id: `live-chat-${n}`,
      repoName: `repo-${n}`,
      status: "running",
      sandboxState: {
        type: "boxd" as const,
        machineName: `machine-${n}`,
        machineId: `physical-${n}`,
      },
    }));
    allUserSessions = [...active, sessionRecord];
    busyRows = active.map((s) => ({
      sessionId: s.id,
      status: "sleeping",
      activeStreamId: `durable-${s.id}`,
    }));

    const response = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionRecord.id }),
      }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      code: "SANDBOX_CAPACITY_WAITING",
      queueId: "q-session-1",
      position: 1,
    });
    expect(connectConfigs).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(admissionWorkerKicks).toEqual([
      { sessionId: sessionRecord.id, queueId: "q-session-1" },
    ]);
    // A separately verified release removes one physical handle. Retrying
    // with the same queued request then invokes provider once.
    allUserSessions = [...active.slice(0, 2), sessionRecord];
    const retry = await POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: sessionRecord.id,
          queueId: "q-session-1",
        }),
      }),
    );
    expect(retry.status).toBe(200);
    expect(connectConfigs).toHaveLength(1);
    expect(stopCalls).toHaveLength(0);
    expect(queueRows).toHaveLength(0);
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
  });

  test("owned provisioning awaits lifecycle scheduling but does not rerun published allocation if scheduling fails", async () => {
    const { POST } = await routeModulePromise;
    let release!: () => void;
    let reached!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    onLifecycleKick = async () => {
      reached();
      await pending;
      throw new Error("synthetic lifecycle scheduling uncertain");
    };
    let done = false;
    const response = POST(
      new Request("http://localhost/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1", sandboxType: "boxd" }),
      }),
    ).then((value) => {
      done = true;
      return value;
    });
    await entered;
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
    expect(done).toBe(false);
    release();
    expect((await response).status).toBe(200);
    expect(connectConfigs).toHaveLength(1);
    expect(queueRows).toHaveLength(0);
    expect(dispatchEvents).toEqual(["dispatch", "candidate", "publish"]);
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
    const payload = await response.json();
    expect(Number.isSafeInteger(payload.lifecycleVersion)).toBe(true);
    expect(payload.lifecycleVersion).toBe(sessionRecord.lifecycleVersion + 1);
    expect(
      updateCalls.some(
        (call) => call.patch.lifecycleVersion === payload.lifecycleVersion,
      ),
    ).toBe(true);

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
