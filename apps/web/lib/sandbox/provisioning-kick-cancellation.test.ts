import { beforeEach, expect, mock, test } from "bun:test";

const updatedAt = new Date("2027-01-01T00:00:00Z");
const fixtureSession = {
  id: "fixture-session",
  userId: "fixture-user",
  status: "running",
  lifecycleState: null as string | null,
  lifecycleError: null as string | null,
  sandboxProvisioningRunId: null as string | null,
  sandboxState: null,
  updatedAt,
  cloneUrl: "https://example.invalid/example",
};

let session = { ...fixtureSession };
let observed: "live" | "terminal" | "unknown" = "live";
let claim = true;
let token: string | null = "fixture-token";
let reads = 0;
let observations = 0;
let tokenReads = 0;
let starts: unknown[][] = [];
let claims: unknown[][] = [];
let cancels = 0;
let onRead: () => Promise<void> = async () => {};
let onObserve: () => Promise<void> = async () => {};
let onToken: () => Promise<void> = async () => {};
let onStart: () => Promise<void> = async () => {};
let onClaim: () => Promise<void> = async () => {};

mock.module("server-only", () => ({}));
mock.module("workflow/api", () => ({
  getRun: () => ({
    cancel() {
      cancels++;
    },
  }),
}));
mock.module("@/lib/release-admission/start", () => ({
  startSandboxProvisioning: async (_: unknown, args: unknown[]) => {
    starts.push(args);
    await onStart();
    return { runId: "fixture-run" };
  },
}));
mock.module("@/app/workflows/sandbox-provisioning", () => ({
  sandboxProvisioningWorkflow: () => {},
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => {
    reads++;
    await onRead();
    return session;
  },
  claimSessionSandboxProvisioningRunId: async (...args: unknown[]) => {
    claims.push(args);
    await onClaim();
    return claim;
  },
}));
mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: async () => {
    tokenReads++;
    await onToken();
    return token;
  },
}));
mock.module("./provisioning-run-recovery", () => ({
  observeProvisioningRun: async () => {
    observations++;
    await onObserve();
    return observed;
  },
}));

const { kickSandboxProvisioningWorkflow } = await import("./provisioning-kick");

beforeEach(() => {
  session = { ...fixtureSession };
  observed = "live";
  claim = true;
  token = "fixture-token";
  reads = 0;
  observations = 0;
  tokenReads = 0;
  starts = [];
  claims = [];
  cancels = 0;
  onRead = async () => {};
  onObserve = async () => {};
  onToken = async () => {};
  onStart = async () => {};
  onClaim = async () => {};
});

function cancellable() {
  const controller = new AbortController();
  const check = () => {
    if (controller.signal.aborted) throw new Error("fixture cancelled");
  };
  return {
    abort: () => controller.abort(),
    kick: () =>
      kickSandboxProvisioningWorkflow(
        fixtureSession.id,
        undefined,
        false,
        check,
      ),
  };
}

function delayed() {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  return {
    wait: async () => {
      entered.resolve(undefined);
      await release.promise;
    },
    entered: entered.promise,
    release: () => release.resolve(undefined),
  };
}

test("pre-cancelled kick does not read session or dispatch", async () => {
  const op = cancellable();
  op.abort();
  await expect(op.kick()).rejects.toThrow("fixture cancelled");
  expect(reads).toBe(0);
  expect(starts).toEqual([]);
  expect(claims).toEqual([]);
});

test("cancellation while initial session lookup is outstanding cannot dispatch", async () => {
  const op = cancellable();
  const barrier = delayed();
  onRead = barrier.wait;
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(reads).toBe(1);
  expect(starts).toEqual([]);
  expect(claims).toEqual([]);
});

test("cancellation while checking an unchanged GitHub blocker cannot dispatch", async () => {
  session.lifecycleState = "failed";
  session.lifecycleError = "Connect GitHub to access repositories";
  const op = cancellable();
  const barrier = delayed();
  onToken = barrier.wait;
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(tokenReads).toBe(1);
  expect(starts).toEqual([]);
  expect(claims).toEqual([]);
});

test("cancelled pending observation cannot authorize an existing-run result", async () => {
  session.sandboxProvisioningRunId = "retained-run";
  const op = cancellable();
  const barrier = delayed();
  onObserve = barrier.wait;
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(observations).toBe(1);
  expect(starts).toEqual([]);
  expect(claims).toEqual([]);
  expect(cancels).toBe(0);
});

test("cancellation while terminal-run session reread is outstanding stays cancelled", async () => {
  session.sandboxProvisioningRunId = "retained-run";
  observed = "terminal";
  const op = cancellable();
  const barrier = delayed();
  onRead = async () => {
    if (reads === 2) await barrier.wait();
  };
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(reads).toBe(2);
  expect(starts).toEqual([]);
  expect(claims).toEqual([]);
  expect(cancels).toBe(0);
});

test("a dispatched start still records its claim after cancellation", async () => {
  const op = cancellable();
  const barrier = delayed();
  onStart = barrier.wait;
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(starts).toEqual([[fixtureSession.id, null, false]]);
  expect(claims).toEqual([[fixtureSession.id, "fixture-run", updatedAt]]);
  expect(cancels).toBe(0);
});

test("a dispatched claim completes reconciliation before reporting cancellation", async () => {
  const op = cancellable();
  const barrier = delayed();
  claim = false;
  onClaim = async () => {
    await barrier.wait();
    session.sandboxProvisioningRunId = "fixture-run";
  };
  const pending = op.kick();
  await barrier.entered;
  op.abort();
  barrier.release();
  await expect(pending).rejects.toThrow("fixture cancelled");
  expect(starts).toEqual([[fixtureSession.id, null, false]]);
  expect(claims).toEqual([[fixtureSession.id, "fixture-run", updatedAt]]);
  expect(reads).toBe(2);
  expect(cancels).toBe(0);
});

test("legacy callers retain the existing start and claim contract", async () => {
  expect(await kickSandboxProvisioningWorkflow(fixtureSession.id)).toEqual({
    status: "started",
    runId: "fixture-run",
  });
  expect(starts).toEqual([[fixtureSession.id, null, true]]);
  expect(claims).toEqual([[fixtureSession.id, "fixture-run", updatedAt]]);
  expect(cancels).toBe(0);
});
